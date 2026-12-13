import io
import plistlib
import subprocess
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

import volume


def result(code=0, data=None):
    return subprocess.CompletedProcess(['hdiutil'], code,
                                       plistlib.dumps(data) if data is not None else b'', b'busy')


class VolumeTest(unittest.TestCase):
    def test_attach_returns_whole_disk_for_readonly_image(self):
        info = {'system-entities': [{'dev-entry': '/dev/disk9'},
                                   {'dev-entry': '/dev/disk9s2', 'mount-point': '/tmp/volume'}]}
        with patch.object(volume.subprocess, 'run', return_value=result(data=info)) as run:
            self.assertEqual(volume.attach_image('/tmp/image.dmg', '/tmp/volume', True), '/dev/disk9')
        self.assertIn('-readonly', run.call_args.args[0])

    def test_busy_device_is_retried_without_forcing_eject(self):
        # The inventory may list only the remaining partition after a partial
        # unmount. It still belongs to the disk being detached.
        info = {'images': [{'system-entities': [{'dev-entry': '/dev/disk9s2'}]}]}
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data=info), result()]) as run, \
                patch.object(volume.time, 'sleep'):
            volume.detach_image('/dev/disk9')
        self.assertEqual([call.args[0] for call in run.call_args_list],
                         [['hdiutil', 'detach', '/dev/disk9'], ['hdiutil', 'info', '-plist'],
                          ['hdiutil', 'detach', '/dev/disk9']])

    def test_error_after_device_disappeared_counts_as_detached(self):
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data={'images': []})]):
            volume.detach_image('/dev/disk9')

    def test_non_busy_detach_failure_does_not_wait(self):
        info = {'images': [{'system-entities': [{'dev-entry': '/dev/disk9'}]}]}
        with patch.object(volume.subprocess, 'run', side_effect=[result(1), result(data=info), FileNotFoundError()]), \
                patch.object(volume.time, 'sleep') as sleep, redirect_stderr(io.StringIO()):
            with self.assertRaises(subprocess.CalledProcessError) as raised:
                volume.detach_image('/dev/disk9')
        self.assertEqual(raised.exception.returncode, 1)
        sleep.assert_not_called()

    def test_busy_device_eventually_fails_so_caller_preserves_workspace(self):
        info = {'images': [{'system-entities': [{'dev-entry': '/dev/disk9'}]}]}
        responses = [result(16), result(data=info)] * 2 + [subprocess.TimeoutExpired('lsof', 2)]
        with patch.object(volume.subprocess, 'run', side_effect=responses), \
                patch.object(volume.time, 'sleep'), redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError) as raised:
                volume.detach_image('/dev/disk9', attempts=2)
        self.assertEqual(raised.exception.returncode, 16)
        self.assertIn('unavailable', log.getvalue())

    def test_busy_diagnostics_are_limited_to_the_target_volume(self):
        info = {'images': [{'system-entities': [
            {'dev-entry': '/dev/disk90s2', 'mount-point': '/other'},
            {'dev-entry': '/dev/disk9s2', 'mount-point': '/private/tmp/volume'},
        ]}]}
        owners = subprocess.CompletedProcess(['lsof'], 0, b'p123\ncFinder\ncFinder\nn/private/data\nc/secret\n')
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data=info), owners]) as run, \
                redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError):
                volume.detach_image('/dev/disk9', attempts=1)
        self.assertEqual(run.call_args.args[0], ['lsof', '-nP', '-Fc', '--', '/private/tmp/volume'])
        self.assertGreater(run.call_args.kwargs['timeout'], 0)
        self.assertEqual(log.getvalue().count('Finder'), 1)
        self.assertIn('disk9s2', log.getvalue())
        self.assertNotIn('/private', log.getvalue())
        self.assertNotIn('secret', log.getvalue())
        self.assertNotIn('123', log.getvalue())

    def test_unreadable_mount_inventory_is_not_treated_as_detached(self):
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data={})]):
            with self.assertRaises(KeyError):
                volume.detach_image('/dev/disk9')


if __name__ == '__main__':
    unittest.main()
