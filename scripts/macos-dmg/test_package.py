import errno
import io
import plistlib
import subprocess
import tempfile
import unittest
from contextlib import ExitStack, redirect_stderr
from pathlib import Path
from unittest.mock import call, patch

import package as dmg
import volume


class OutputCleanupTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.app = self.root / 'Example.app'
        (self.app / 'Contents').mkdir(parents=True)
        (self.app / 'Contents/Info.plist').write_bytes(
            plistlib.dumps({'CFBundleName': 'Example'}))
        self.output = self.root / 'Example.dmg'
        for context in [patch.object(dmg.sys, 'platform', 'darwin'),
                        patch.object(dmg, 'write_layout'),
                        patch.object(dmg, 'attach_image', return_value='/dev/disk9'),
                        patch.object(dmg, 'detach_image'),
                        patch.object(dmg, 'run', side_effect=self.command)]:
            context.start()
            self.addCleanup(context.stop)

    def command(self, *args, **options):
        if args[:2] == ('hdiutil', 'convert'):
            Path(args[-1]).write_bytes(b'complete-image')

    def test_failed_copy_removes_own_output_and_allows_retry(self):
        failure = OSError(errno.ENOSPC, 'simulated disk full')

        def fail_copy(src, dst):
            dst.write(src.read(4))
            raise failure

        with patch.object(dmg.shutil, 'copyfileobj', side_effect=fail_copy):
            with self.assertRaises(OSError) as raised:
                dmg.package(self.app, self.output)
        self.assertIs(raised.exception, failure)
        self.assertFalse(self.output.exists())
        dmg.package(self.app, self.output)
        self.assertEqual(self.output.read_bytes(), b'complete-image')

    def test_existing_output_is_preserved(self):
        self.output.write_bytes(b'previous-build')
        with self.assertRaises(ValueError):
            dmg.package(self.app, self.output)
        self.assertEqual(self.output.read_bytes(), b'previous-build')

    def test_concurrent_output_is_preserved(self):
        def command(*args, **options):
            self.command(*args, **options)
            if args[:2] == ('hdiutil', 'verify'):
                self.output.write_bytes(b'concurrent-build')

        with patch.object(dmg, 'run', side_effect=command):
            with self.assertRaises(FileExistsError):
                dmg.package(self.app, self.output)
        self.assertEqual(self.output.read_bytes(), b'concurrent-build')

    def simulate_create(self, failures, images):
        contexts = ExitStack()
        self.addCleanup(contexts.close)
        self.creates = []
        self.log = io.StringIO()
        contexts.enter_context(redirect_stderr(self.log))
        self.sleep = contexts.enter_context(patch('time.sleep'))

        def command(*args, **options):
            if args[:2] != ('hdiutil', 'create'):
                return self.command(*args, **options)
            image = Path(args[-1])
            self.creates.append(image)
            if failures:
                image.write_bytes(b'incomplete')
                options['stdout'].write(failures.pop(0))
                raise subprocess.CalledProcessError(1, ['hdiutil', 'create'])

        def inventory(args, **options):
            self.assertEqual(args, ['hdiutil', 'info', '-plist'])
            return subprocess.CompletedProcess(args, 0, plistlib.dumps(images(self.creates[-1])))

        dmg.run.side_effect = command
        self.info = contexts.enter_context(patch.object(volume.subprocess, 'run', side_effect=inventory))
        contexts.enter_context(patch.object(dmg.tempfile, 'tempdir', str(self.root)))

    def test_busy_create_retries_only_the_image_and_verifies_the_result(self):
        self.simulate_create([b'hdiutil: create failed - Resource busy\n'] * 3,
                             lambda image: {'images': [{'image-path': str(self.root / 'other.dmg')}]})
        dmg.package(self.app, self.output)
        self.assertEqual(len(self.creates), 4)
        self.assertEqual(self.sleep.call_args_list, [call(2), call(4), call(8)])
        self.assertEqual(self.info.call_count, 3)
        self.assertEqual([item.args[1] for item in dmg.run.call_args_list if item.args[0] == 'hdiutil'],
                         ['create'] * 4 + ['convert', 'verify'])
        self.assertEqual(self.output.read_bytes(), b'complete-image')
        self.assertFalse(self.creates[0].parent.exists())

    def test_other_create_failures_are_not_retried(self):
        self.simulate_create([b'hdiutil: create failed - No space left on device\n'], None)
        with self.assertRaises(subprocess.CalledProcessError):
            dmg.package(self.app, self.output)
        self.info.assert_not_called()
        self.sleep.assert_not_called()
        self.assertIn('No space left on device', self.log.getvalue())
        self.assertFalse(self.output.exists())

    def test_busy_create_preserves_workspace_on_exhaustion(self):
        self.simulate_create([b'hdiutil: create failed - Resource busy\n'] * 4,
                             lambda image: {'images': []})
        with self.assertRaises(subprocess.CalledProcessError):
            dmg.package(self.app, self.output)
        self.assertEqual(len(self.creates), 4)
        self.assertEqual(self.sleep.call_args_list, [call(2), call(4), call(8)])
        self.assertTrue(self.creates[-1].exists())
        dmg.attach_image.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_busy_create_stops_if_image_is_attached_or_inventory_is_invalid(self):
        for inventory in (lambda image: {'images': [{'image-path': str(image.resolve())}]},
                          lambda image: {'images': [{'image-path': str(self.root / 'other.dmg'),
                                                    'system-entities': [{'mount-point': str(image.parent / 'stage')}]}]},
                          lambda image: {'images': [{}]}, lambda image: {'images': {}}, lambda image: {}):
            with self.subTest(inventory=inventory):
                self.simulate_create([b'hdiutil: create failed - Resource busy\n'], inventory)
                with self.assertRaises((RuntimeError, subprocess.CalledProcessError)):
                    dmg.package(self.app, self.output)
                self.sleep.assert_not_called()
                self.assertTrue(self.creates[0].exists())
                dmg.attach_image.assert_not_called()
                dmg.detach_image.assert_not_called()
                self.assertFalse(self.output.exists())


if __name__ == '__main__':
    unittest.main()
