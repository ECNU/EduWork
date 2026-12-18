"""Attach and normally detach build-owned disk images, tolerating busy volumes."""

import argparse
import plistlib
import re
import subprocess
import sys
import time
import xml.parsers.expat
from pathlib import Path


def attached_images():
    info = subprocess.run(['hdiutil', 'info', '-plist'], check=True, capture_output=True, timeout=10)
    images = plistlib.loads(info.stdout)['images']
    if not isinstance(images, list):
        raise RuntimeError('Invalid disk image inventory')
    return images


def check_workspace_detached(workspace):
    root = workspace.resolve()
    try:
        images = attached_images()
    except (OSError, KeyError, plistlib.InvalidFileException, xml.parsers.expat.ExpatError, subprocess.SubprocessError) as error:
        raise RuntimeError('Cannot confirm disk image state; refusing to retry') from error
    for image in images:
        path = image.get('image-path')
        if not isinstance(path, str) or not Path(path).is_absolute():
            raise RuntimeError('Cannot identify attached image; refusing to retry')
        mounts = [entity['mount-point'] for entity in image.get('system-entities', []) if entity.get('mount-point')]
        if any(Path(location).resolve().is_relative_to(root) for location in [path, *mounts]):
            raise RuntimeError('Build image is still attached; refusing to retry')


_STDERR_CLASSES = (
    ('resource-busy', re.compile(r'resource busy|could not unmount|busy', re.IGNORECASE)),
    ('permission-denied', re.compile(r'permission denied', re.IGNORECASE)),
    ('operation-not-permitted', re.compile(r'operation not permitted', re.IGNORECASE)),
    ('no-such-file', re.compile(r'no such file or directory|couldn\'t find', re.IGNORECASE)),
    ('not-mounted', re.compile(r'not currently mounted|not mounted', re.IGNORECASE)),
    ('invalid-argument', re.compile(r'invalid argument', re.IGNORECASE)),
    ('io-error', re.compile(r'input/output error', re.IGNORECASE)),
)


def classify_detach_stderr(raw):
    text = raw.decode(errors='replace') if isinstance(raw, bytes) else str(raw or '')
    normalized = re.sub(r'\s+', ' ', text).strip()
    if not normalized:
        return 'empty'
    for label, pattern in _STDERR_CLASSES:
        if pattern.search(normalized):
            return label
    return f'other(len={len(normalized)})'


def _canonical_path(value):
    try:
        return str(Path(value).resolve())
    except OSError:
        return str(Path(value))


def _matching_inventory(images, device, expected_image=None):
    pattern = re.compile(rf'^{re.escape(device)}(?:s\d+)*$')
    expected = _canonical_path(expected_image) if expected_image else None
    entities = []
    image_paths = []
    identity_mismatch = False
    for image in images:
        matched = [entity for entity in image['system-entities'] if pattern.fullmatch(entity.get('dev-entry', ''))]
        if not matched:
            continue
        path = image.get('image-path')
        if expected is not None:
            if not isinstance(path, str) or not path.startswith('/') or _canonical_path(path) != expected:
                identity_mismatch = True
                continue
        entities.extend(matched)
        if isinstance(path, str) and path.startswith('/') and path not in image_paths:
            image_paths.append(path)
    return entities, image_paths, identity_mismatch


def open_commands(targets):
    unique_targets = list(dict.fromkeys(target for target in targets if target))
    if not unique_targets:
        return 'no-targets'
    try:
        result = subprocess.run(['lsof', '-nP', '-Fc', '--', *unique_targets], capture_output=True, timeout=2)
    except subprocess.TimeoutExpired:
        return 'timeout'
    except OSError:
        return 'unavailable(os-error)'
    lines = result.stdout.decode(errors='replace').splitlines()
    command_lines = [line for line in lines if line.startswith('c')]
    names = {line[1:] for line in command_lines if re.fullmatch(r'c[A-Za-z0-9_. +\-]{1,64}', line)}
    stderr_text = (result.stderr or b'').decode(errors='replace').strip()
    has_permission_error = bool(re.search(r'permission denied|operation not permitted', stderr_text, re.IGNORECASE))
    if names:
        summary = ','.join(sorted(names)[:8])
        if has_permission_error:
            return f'{summary}(+permission)'
        if result.returncode != 0:
            return f'{summary}(+exit={result.returncode})'
        return summary
    if command_lines:
        return 'unparsed'
    if result.returncode == 1 and not stderr_text:
        return 'none'
    if result.returncode == 0:
        return 'none'
    if has_permission_error:
        return f'error(exit={result.returncode},permission)'
    return f'error(exit={result.returncode})'


def _bool_state(mapping, key):
    if key not in mapping:
        return 'unknown'
    return 'true' if mapping[key] else 'false'


def diskutil_status(device):
    try:
        result = subprocess.run(['diskutil', 'info', '-plist', device], capture_output=True, timeout=2)
    except subprocess.TimeoutExpired:
        return 'timeout'
    except OSError:
        return 'unavailable(os-error)'
    if result.returncode != 0:
        return f'error(exit={result.returncode})'
    try:
        info = plistlib.loads(result.stdout)
    except (plistlib.InvalidFileException, xml.parsers.expat.ExpatError, ValueError, TypeError):
        return 'invalid-plist'
    if not isinstance(info, dict):
        return 'invalid-plist'
    whole = _bool_state(info, 'WholeDisk')
    ejectable = _bool_state(info, 'Ejectable')
    mount_point = 'set' if info.get('MountPoint') else 'none'
    return f'present(whole={whole},ejectable={ejectable},whole_mount={mount_point})'


def attach_image(image, mount, readonly=False):
    args = ['hdiutil', 'attach', '-plist', '-nobrowse', '-mountpoint', str(mount)]
    if readonly:
        args.append('-readonly')
    result = subprocess.run([*args, str(image)], check=True, capture_output=True)
    entities = plistlib.loads(result.stdout).get('system-entities', [])
    for entity in entities:
        device = entity.get('dev-entry', '')
        if re.fullmatch(r'/dev/disk\d+', device):
            return device
    raise RuntimeError('Mounted image has no whole-disk device; preserve workspace')


def detach_image(device, attempts=20, phase='detach', image_path=None):
    if not re.fullmatch(r'/dev/disk\d+', device):
        raise ValueError('Expected the device returned by hdiutil attach')
    started = time.monotonic()
    prev_mounts = None
    for attempt in range(attempts):
        result = subprocess.run(['hdiutil', 'detach', device], capture_output=True)
        if result.returncode == 0:
            if attempt > 0:
                print(f'DMG detach recovered: phase={phase} attempts={attempt + 1} '
                      f'elapsed={time.monotonic() - started:.1f}s', file=sys.stderr)
            return
        # A busy detach may unmount its volume before returning an error. The
        # mount path then disappears; retry the stable device, not that path.
        remaining, image_paths, identity_mismatch = _matching_inventory(attached_images(), device, expected_image=image_path)
        if not remaining:
            if identity_mismatch:
                print(f'DMG detach stopped: phase={phase} attempts={attempt + 1} '
                      f'elapsed={time.monotonic() - started:.1f}s reason=device-reassigned', file=sys.stderr)
                break
            print(f'DMG detach recovered(disappeared): phase={phase} attempts={attempt + 1} '
                  f'elapsed={time.monotonic() - started:.1f}s exit={result.returncode}', file=sys.stderr)
            return
        devices = [entity['dev-entry'] for entity in remaining]
        mounts = [entity['mount-point'] for entity in remaining if entity.get('mount-point')]
        stderr_class = classify_detach_stderr(result.stderr)
        terminal = result.returncode != 16 or attempt + 1 == attempts
        if not terminal and (attempt == 0 or (prev_mounts is not None and len(mounts) != prev_mounts)):
            print(f'DMG detach busy: phase={phase} attempt={attempt + 1}/{attempts} '
                  f'elapsed={time.monotonic() - started:.1f}s exit={result.returncode} '
                  f'devices={",".join(devices)} mounts={len(mounts)} '
                  f'stderr_class={stderr_class}', file=sys.stderr)
        prev_mounts = len(mounts)
        if terminal:
            try:
                raw_devices = [entry.replace('/dev/disk', '/dev/rdisk', 1) for entry in devices if entry.startswith('/dev/disk')]
                probe_targets = [*mounts, *devices, *raw_devices, *image_paths]
                disk_state = diskutil_status(device)
                owners = open_commands(probe_targets)
            except Exception as error:
                disk_state = f'diag-error({type(error).__name__})'
                owners = 'diag-error'
            print(f'DMG detach failed: phase={phase} exit={result.returncode} attempts={attempt + 1} '
                  f'elapsed={time.monotonic() - started:.1f}s devices={",".join(devices)} mounts={len(mounts)} '
                  f'diskutil={disk_state} open commands={owners} '
                  f'stderr_class={stderr_class}', file=sys.stderr)
            break
        time.sleep(0.5)
    raise subprocess.CalledProcessError(result.returncode, result.args,
                                       result.stdout, result.stderr)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    attach = commands.add_parser('attach')
    attach.add_argument('image')
    attach.add_argument('mount')
    attach.add_argument('--readonly', action='store_true')
    detach = commands.add_parser('detach')
    detach.add_argument('device')
    detach.add_argument('--phase', default='detach')
    detach.add_argument('--image-path', default=None)
    args = parser.parse_args()
    if args.command == 'attach':
        print(attach_image(args.image, args.mount, args.readonly))
    else:
        detach_image(args.device, phase=args.phase, image_path=args.image_path)
