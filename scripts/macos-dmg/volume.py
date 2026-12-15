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


def open_commands(targets):
    try:
        result = subprocess.run(['lsof', '-nP', '-Fc', '--', *targets], capture_output=True, timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        return 'unavailable'
    names = {line[1:] for line in result.stdout.decode(errors='replace').splitlines()
             if re.fullmatch(r'c[A-Za-z0-9_. +\-]{1,64}', line)}
    return ','.join(sorted(names)[:8]) or 'unavailable'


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


def detach_image(device, attempts=20):
    if not re.fullmatch(r'/dev/disk\d+', device):
        raise ValueError('Expected the device returned by hdiutil attach')
    for attempt in range(attempts):
        result = subprocess.run(['hdiutil', 'detach', device], capture_output=True)
        if result.returncode == 0:
            return
        # A busy detach may unmount its volume before returning an error. The
        # mount path then disappears; retry the stable device, not that path.
        remaining = [entity for image in attached_images() for entity in image['system-entities']
                     if entity.get('dev-entry') == device or entity.get('dev-entry', '').startswith(device + 's')]
        if not remaining:
            return
        if result.returncode != 16 or attempt + 1 == attempts:
            devices = [entity['dev-entry'] for entity in remaining]
            mounts = [entity['mount-point'] for entity in remaining if entity.get('mount-point')]
            print(f'DMG detach failed: exit={result.returncode} attempts={attempt + 1} '
                  f'devices={",".join(devices)} mounts={len(mounts)} '
                  f'open commands={open_commands(mounts or devices)}', file=sys.stderr)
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
    args = parser.parse_args()
    if args.command == 'attach':
        print(attach_image(args.image, args.mount, args.readonly))
    else:
        detach_image(args.device)
