import io
import plistlib
import subprocess
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

import volume


def result(code=0, data=None, stderr=b'busy'):
    return subprocess.CompletedProcess(['hdiutil'], code,
                                       plistlib.dumps(data) if data is not None else b'', stderr)


class VolumeTest(unittest.TestCase):
    def test_attach_returns_whole_disk_for_readonly_image(self):
        info = {'system-entities': [{'dev-entry': '/dev/disk9'},
                                   {'dev-entry': '/dev/disk9s2', 'mount-point': '/tmp/volume'}]}
        with patch.object(volume.subprocess, 'run', return_value=result(data=info)) as run:
            self.assertEqual(volume.attach_image('/tmp/image.dmg', '/tmp/volume', True), '/dev/disk9')
        self.assertIn('-readonly', run.call_args.args[0])

    def test_busy_device_is_retried_without_forcing_eject_and_logs_recovery(self):
        # The inventory may list only the remaining partition after a partial
        # unmount. It still belongs to the disk being detached.
        info = {'images': [{'system-entities': [{'dev-entry': '/dev/disk9s2'}]}]}
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data=info), result()]) as run, \
                patch.object(volume.time, 'sleep'), redirect_stderr(io.StringIO()) as log:
            volume.detach_image('/dev/disk9', phase='rw-layout')
        self.assertEqual([call.args[0] for call in run.call_args_list],
                         [['hdiutil', 'detach', '/dev/disk9'], ['hdiutil', 'info', '-plist'],
                          ['hdiutil', 'detach', '/dev/disk9']])
        self.assertIn('DMG detach busy: phase=rw-layout attempt=1/20', log.getvalue())
        self.assertIn('DMG detach recovered: phase=rw-layout attempts=2', log.getvalue())

    def test_error_after_device_disappeared_counts_as_detached(self):
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data={'images': []})]):
            volume.detach_image('/dev/disk9')

    def test_non_busy_detach_failure_does_not_wait(self):
        info = {'images': [{'system-entities': [{'dev-entry': '/dev/disk9'}]}]}
        with patch.object(volume.subprocess, 'run', side_effect=[result(1), result(data=info), FileNotFoundError(), FileNotFoundError()]), \
                patch.object(volume.time, 'sleep') as sleep, redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError) as raised:
                volume.detach_image('/dev/disk9')
        self.assertEqual(raised.exception.returncode, 1)
        self.assertIn('diskutil=unavailable(os-error)', log.getvalue())
        self.assertIn('open commands=unavailable(os-error)', log.getvalue())
        sleep.assert_not_called()

    def test_busy_device_eventually_fails_with_unmounted_device_and_image_probes(self):
        info = {'images': [
            {'image-path': '/private/var/other/unrelated.dmg',
             'system-entities': [{'dev-entry': '/dev/disk90'}]},
            {'image-path': '/private/var/work/installer-rw.dmg',
             'system-entities': [{'dev-entry': '/dev/disk9'}, {'dev-entry': '/dev/disk9s2'}]},
        ]}
        diskutil = result(data={'WholeDisk': True, 'Ejectable': True})
        responses = [
            result(16, stderr=b'hdiutil: detach failed - Resource busy (/private/var/work/installer-rw.dmg)'),
            result(data=info),
            result(16, stderr=b'hdiutil: detach failed - Resource busy'),
            result(data=info),
            diskutil,
            subprocess.TimeoutExpired('lsof', 2),
        ]
        with patch.object(volume.subprocess, 'run', side_effect=responses) as run, \
                patch.object(volume.time, 'sleep'), redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError) as raised:
                volume.detach_image('/dev/disk9', attempts=2, phase='rw-layout')
        self.assertEqual(raised.exception.returncode, 16)
        self.assertEqual(run.call_args_list[-2].args[0], ['diskutil', 'info', '-plist', '/dev/disk9'])
        self.assertEqual(
            run.call_args_list[-1].args[0],
            ['lsof', '-nP', '-Fc', '--', '/dev/disk9', '/dev/disk9s2', '/dev/rdisk9', '/dev/rdisk9s2', '/private/var/work/installer-rw.dmg'],
        )
        output = log.getvalue()
        self.assertIn('phase=rw-layout', output)
        self.assertIn('diskutil=present(whole=true,ejectable=true,mounted=false)', output)
        self.assertIn('open commands=timeout', output)
        self.assertIn('stderr=hdiutil: detach failed - Resource busy', output)
        self.assertNotIn('/private/var/work', output)
        self.assertNotIn('unrelated.dmg', output)

    def test_mount_transition_is_logged_and_lsof_distinguishes_none_and_permission_errors(self):
        mounted = {'images': [{'system-entities': [{'dev-entry': '/dev/disk9'}, {'dev-entry': '/dev/disk9s2', 'mount-point': '/private/tmp/vol'}]}]}
        unmounted = {'images': [{'system-entities': [{'dev-entry': '/dev/disk9'}, {'dev-entry': '/dev/disk9s2'}]}]}
        no_owners = subprocess.CompletedProcess(['lsof'], 1, b'', b'')
        responses = [
            result(16), result(data=mounted),
            result(16), result(data=unmounted),
            result(16), result(data=unmounted),
            result(data={'WholeDisk': True, 'Ejectable': True}),
            no_owners,
        ]
        with patch.object(volume.subprocess, 'run', side_effect=responses), \
                patch.object(volume.time, 'sleep'), redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError):
                volume.detach_image('/dev/disk9', attempts=3, phase='rw-cleanup')
        output = log.getvalue()
        self.assertIn('attempt=1/3', output)
        self.assertIn('mounts=1', output)
        self.assertIn('attempt=2/3', output)
        self.assertIn('mounts=0', output)
        self.assertIn('open commands=none', output)
        denied = subprocess.CompletedProcess(['lsof'], 1, b'', b'lsof: WARNING: Permission denied')
        with patch.object(volume.subprocess, 'run', return_value=denied):
            self.assertEqual(volume.open_commands(['/dev/disk9']), 'error(exit=1,permission)')

    def test_busy_diagnostics_are_limited_to_the_target_volume(self):
        info = {'images': [{'system-entities': [
            {'dev-entry': '/dev/disk90s2', 'mount-point': '/other'},
            {'dev-entry': '/dev/disk9s2', 'mount-point': '/private/tmp/volume'},
        ]}]}
        diskutil = result(data={'WholeDisk': True, 'Ejectable': True, 'MountPoint': '/private/tmp/volume'})
        owners = subprocess.CompletedProcess(['lsof'], 0, b'p123\ncFinder\ncFinder\nn/private/data\nc/secret\n', b'')
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data=info), diskutil, owners]) as run, \
                redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError):
                volume.detach_image('/dev/disk9', attempts=1)
        self.assertEqual(run.call_args.args[0], ['lsof', '-nP', '-Fc', '--', '/private/tmp/volume'])
        self.assertGreater(run.call_args.kwargs['timeout'], 0)
        self.assertEqual(log.getvalue().count('Finder'), 1)
        self.assertIn('disk9s2', log.getvalue())
        self.assertIn('diskutil=present(whole=true,ejectable=true,mounted=true)', log.getvalue())
        self.assertNotIn('/private', log.getvalue())
        self.assertNotIn('secret', log.getvalue())
        self.assertNotIn('123', log.getvalue())

    def test_unreadable_mount_inventory_is_not_treated_as_detached(self):
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data={})]):
            with self.assertRaises(KeyError):
                volume.detach_image('/dev/disk9')


if __name__ == '__main__':
    unittest.main()
