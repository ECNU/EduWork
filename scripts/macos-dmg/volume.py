"""Attach and normally detach build-owned disk images, tolerating busy volumes."""

import argparse
import plistlib
import re
import subprocess
import sys
import time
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
    except (OSError, KeyError, plistlib.InvalidFileException, subprocess.SubprocessError) as error:
        raise RuntimeError('Cannot confirm disk image state; refusing to retry') from error
    for image in images:
        path = image.get('image-path')
        if not isinstance(path, str) or not Path(path).is_absolute():
            raise RuntimeError('Cannot identify attached image; refusing to retry')
        mounts = [entity['mount-point'] for entity in image.get('system-entities', []) if entity.get('mount-point')]
        if any(Path(location).resolve().is_relative_to(root) for location in [path, *mounts]):
            raise RuntimeError('Build image is still attached; refusing to retry')


def _redact_text(raw, limit=180):
    if isinstance(raw, bytes):
        text = raw.decode(errors='replace')
    else:
        text = str(raw or '')
    text = re.sub(r'\s+', ' ', text).strip()
    if not text:
        return 'none'
    # Keep device nodes (/dev/diskN, /dev/rdiskN) while redacting host paths.
    text = re.sub(r'(?<!\w)/(?!dev/r?disk\d+)[^\s"\':,)]+', '<path>', text)
    if len(text) > limit:
        text = text[:limit - 3].rstrip() + '...'
    return text


def _matching_inventory(images, device):
    entities = []
    image_paths = []
    for image in images:
        matched = [entity for entity in image['system-entities']
                   if entity.get('dev-entry') == device or entity.get('dev-entry', '').startswith(device + 's')]
        if not matched:
            continue
        entities.extend(matched)
        path = image.get('image-path')
        if isinstance(path, str) and path.startswith('/') and path not in image_paths:
            image_paths.append(path)
    return entities, image_paths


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
    names = {line[1:] for line in result.stdout.decode(errors='replace').splitlines()
             if re.fullmatch(r'c[A-Za-z0-9_. +\-]{1,64}', line)}
    if names:
        return ','.join(sorted(names)[:8])
    stderr_text = (result.stderr or b'').decode(errors='replace').strip()
    if result.returncode == 1 and not stderr_text:
        return 'none'
    if result.returncode == 0:
        return 'unparsed'
    if re.search(r'permission denied|operation not permitted', stderr_text, re.IGNORECASE):
        return f'error(exit={result.returncode},permission)'
    return f'error(exit={result.returncode})'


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
    except (plistlib.InvalidFileException, ValueError):
        return 'invalid-plist'
    if not isinstance(info, dict):
        return 'invalid-plist'
    whole = str(bool(info.get('WholeDisk'))).lower()
    ejectable = str(bool(info.get('Ejectable'))).lower()
    mounted = str(bool(info.get('MountPoint'))).lower()
    return f'present(whole={whole},ejectable={ejectable},mounted={mounted})'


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


def detach_image(device, attempts=20, phase='detach'):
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
        remaining, image_paths = _matching_inventory(attached_images(), device)
        if not remaining:
            if attempt > 0:
                print(f'DMG detach recovered(disappeared): phase={phase} attempts={attempt + 1} '
                      f'elapsed={time.monotonic() - started:.1f}s', file=sys.stderr)
            return
        devices = [entity['dev-entry'] for entity in remaining]
        mounts = [entity['mount-point'] for entity in remaining if entity.get('mount-point')]
        terminal = result.returncode != 16 or attempt + 1 == attempts
        if not terminal and (attempt == 0 or (prev_mounts is not None and len(mounts) != prev_mounts)):
            print(f'DMG detach busy: phase={phase} attempt={attempt + 1}/{attempts} '
                  f'elapsed={time.monotonic() - started:.1f}s exit={result.returncode} '
                  f'devices={",".join(devices)} mounts={len(mounts)} '
                  f'stderr={_redact_text(result.stderr)}', file=sys.stderr)
        prev_mounts = len(mounts)
        if terminal:
            if mounts:
                probe_targets = mounts
            else:
                raw_devices = [entry.replace('/dev/disk', '/dev/rdisk', 1) for entry in devices if entry.startswith('/dev/disk')]
                probe_targets = [*devices, *raw_devices, *image_paths]
            print(f'DMG detach failed: phase={phase} exit={result.returncode} attempts={attempt + 1} '
                  f'elapsed={time.monotonic() - started:.1f}s devices={",".join(devices)} mounts={len(mounts)} '
                  f'diskutil={diskutil_status(device)} open commands={open_commands(probe_targets)} '
                  f'stderr={_redact_text(result.stderr)}', file=sys.stderr)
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
    args = parser.parse_args()
    if args.command == 'attach':
        print(attach_image(args.image, args.mount, args.readonly))
    else:
        detach_image(args.device, phase=args.phase)
