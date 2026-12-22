import io
import plistlib
import subprocess
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

import volume


def result(code=0, data=None, stderr=b'hdiutil: detach failed - Resource busy'):
    return subprocess.CompletedProcess(['hdiutil'], code,
                                       plistlib.dumps(data) if data is not None else b'', stderr)


class VolumeTest(unittest.TestCase):
    def test_attach_returns_whole_disk_for_readonly_image(self):
        info = {'system-entities': [{'dev-entry': '/dev/disk9'},
                                   {'dev-entry': '/dev/disk9s2', 'mount-point': '/tmp/volume'}]}
        with patch.object(volume.subprocess, 'run', return_value=result(data=info)) as run:
            self.assertEqual(volume.attach_image('/tmp/image.dmg', '/tmp/volume', True), '/dev/disk9')
        self.assertIn('-readonly', run.call_args.args[0])

    def test_first_attempt_success_performs_no_extra_diagnostics(self):
        with patch.object(volume.subprocess, 'run', return_value=result(0, stderr=b'')) as run, \
                redirect_stderr(io.StringIO()) as log:
            volume.detach_image('/dev/disk9', phase='rw-layout')
        self.assertEqual([call.args[0] for call in run.call_args_list], [['hdiutil', 'detach', '/dev/disk9']])
        self.assertEqual(log.getvalue(), '')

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
        self.assertIn('stderr_class=resource-busy', log.getvalue())
        self.assertIn('DMG detach recovered: phase=rw-layout attempts=2', log.getvalue())

    def test_error_after_device_disappeared_counts_as_detached_and_logs_recovery(self):
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data={'images': []})]), \
                redirect_stderr(io.StringIO()) as log:
            volume.detach_image('/dev/disk9', phase='rw-layout')
        self.assertIn('DMG detach recovered(disappeared): phase=rw-layout attempts=1', log.getvalue())
        self.assertIn('exit=16', log.getvalue())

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

    def test_corrupt_diskutil_xml_and_spaced_paths_never_mask_exit_16_or_leak_names(self):
        info = {'images': [
            {'image-path': '/Volumes/Team Archive/Other.dmg',
             'system-entities': [{'dev-entry': '/dev/disk90'}]},
            {'image-path': '/Volumes/Team Archive/Private Example.dmg',
             'system-entities': [{'dev-entry': '/dev/disk9'}, {'dev-entry': '/dev/disk9s2'}]},
        ]}
        corrupt_xml = subprocess.CompletedProcess(['diskutil'], 0, b'<?xml version="1.0"?><plist><dict><key>WholeDisk', b'')
        leaky_stderr = b'hdiutil: unexpected error on "/Volumes/Team Archive/Private Example.dmg" volume PrivateVol (/dev/disk9notes/system)'
        responses = [
            result(16, stderr=leaky_stderr),
            result(data=info),
            result(16, stderr=leaky_stderr),
            result(data=info),
            corrupt_xml,
            subprocess.TimeoutExpired('lsof', 2),
        ]
        with patch.object(volume.subprocess, 'run', side_effect=responses) as run, \
                patch.object(volume.time, 'sleep'), redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError) as raised:
                volume.detach_image('/dev/disk9', attempts=2, phase='rw-layout',
                                    image_path='/Volumes/Team Archive/Private Example.dmg')
        self.assertEqual(raised.exception.returncode, 16)
        self.assertEqual(run.call_args_list[-2].args[0], ['diskutil', 'info', '-plist', '/dev/disk9'])
        self.assertEqual(
            run.call_args_list[-1].args[0],
            ['lsof', '-nP', '-Fc', '--', '/dev/disk9', '/dev/disk9s2', '/dev/rdisk9', '/dev/rdisk9s2', '/Volumes/Team Archive/Private Example.dmg'],
        )
        output = log.getvalue()
        self.assertIn('phase=rw-layout', output)
        self.assertIn('diskutil=invalid-plist', output)
        self.assertIn('open commands=timeout', output)
        self.assertIn('stderr_class=other(len=', output)
        for secret in ('Team Archive', 'Private Example', 'PrivateVol', 'disk9notes', 'Other.dmg'):
            self.assertNotIn(secret, output)

    def test_reassigned_device_for_different_image_is_not_probed_or_treated_as_detached(self):
        info = {'images': [
            {'image-path': '/private/var/other/second-image.dmg',
             'system-entities': [{'dev-entry': '/dev/disk9'}, {'dev-entry': '/dev/disk9s1'}]},
        ]}
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data=info)]) as run, \
                redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError) as raised:
                volume.detach_image('/dev/disk9', attempts=2, phase='rw-layout',
                                    image_path='/private/var/work/installer-rw.dmg')
        self.assertEqual(raised.exception.returncode, 16)
        self.assertEqual(len(run.call_args_list), 2)
        self.assertIn('reason=device-reassigned', log.getvalue())
        self.assertNotIn('second-image.dmg', log.getvalue())

    def test_mount_transition_and_lsof_and_diskutil_states_are_distinguished(self):
        mounted = {'images': [{'image-path': '/private/var/work/installer-rw.dmg',
                               'system-entities': [{'dev-entry': '/dev/disk9'}, {'dev-entry': '/dev/disk9s2', 'mount-point': '/private/tmp/vol'}]}]}
        unmounted = {'images': [{'image-path': '/private/var/work/installer-rw.dmg',
                                 'system-entities': [{'dev-entry': '/dev/disk9'}, {'dev-entry': '/dev/disk9s2'}]}]}
        no_owners = subprocess.CompletedProcess(['lsof'], 1, b'', b'')
        responses = [
            result(16), result(data=mounted),
            result(16), result(data=unmounted),
            result(16), result(data=unmounted),
            result(data={'WholeDisk': True}),
            no_owners,
        ]
        with patch.object(volume.subprocess, 'run', side_effect=responses), \
                patch.object(volume.time, 'sleep'), redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError):
                volume.detach_image('/dev/disk9', attempts=3, phase='rw-cleanup',
                                    image_path='/private/var/work/installer-rw.dmg')
        output = log.getvalue()
        self.assertIn('attempt=1/3', output)
        self.assertIn('mounts=1', output)
        self.assertIn('attempt=2/3', output)
        self.assertIn('mounts=0', output)
        self.assertIn('diskutil=present(whole=true,ejectable=unknown,whole_mount=none)', output)
        self.assertIn('open commands=none', output)

        denied = subprocess.CompletedProcess(['lsof'], 1, b'', b'lsof: WARNING: Permission denied')
        with patch.object(volume.subprocess, 'run', return_value=denied):
            self.assertEqual(volume.open_commands(['/dev/disk9']), 'error(exit=1,permission)')
        partial = subprocess.CompletedProcess(['lsof'], 1, b'p1\ncFinder\n', b'lsof: WARNING: Permission denied')
        with patch.object(volume.subprocess, 'run', return_value=partial):
            self.assertEqual(volume.open_commands(['/dev/disk9']), 'Finder(+permission)')
        unparsed = subprocess.CompletedProcess(['lsof'], 1, b'p1\nc\xe4\xb8\xad\xe6\x96\x87\n', b'')
        with patch.object(volume.subprocess, 'run', return_value=unparsed):
            self.assertEqual(volume.open_commands(['/dev/disk9']), 'unparsed')

    def test_busy_diagnostics_probe_mount_devices_and_image_for_target_volume_only(self):
        info = {'images': [{'image-path': '/private/tmp/target.dmg', 'system-entities': [
            {'dev-entry': '/dev/disk90s2', 'mount-point': '/other'},
            {'dev-entry': '/dev/disk9suffix', 'mount-point': '/bad'},
            {'dev-entry': '/dev/disk9s2', 'mount-point': '/private/tmp/volume'},
        ]}]}
        diskutil = result(data={'WholeDisk': True, 'Ejectable': True})
        owners = subprocess.CompletedProcess(['lsof'], 0, b'p123\ncFinder\ncFinder\nn/private/data\nc/secret\n', b'')
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data=info), diskutil, owners]) as run, \
                redirect_stderr(io.StringIO()) as log:
            with self.assertRaises(subprocess.CalledProcessError):
                volume.detach_image('/dev/disk9', attempts=1)
        self.assertEqual(
            run.call_args.args[0],
            ['lsof', '-nP', '-Fc', '--', '/private/tmp/volume', '/dev/disk9s2', '/dev/rdisk9s2', '/private/tmp/target.dmg'],
        )
        self.assertGreater(run.call_args.kwargs['timeout'], 0)
        self.assertEqual(log.getvalue().count('Finder'), 1)
        self.assertIn('disk9s2', log.getvalue())
        self.assertIn('diskutil=present(whole=true,ejectable=true,whole_mount=none)', log.getvalue())
        self.assertNotIn('/private', log.getvalue())
        self.assertNotIn('disk9suffix', log.getvalue())
        self.assertNotIn('secret', log.getvalue())
        self.assertNotIn('123', log.getvalue())

    def test_unreadable_mount_inventory_is_not_treated_as_detached(self):
        with patch.object(volume.subprocess, 'run', side_effect=[result(16), result(data={})]):
            with self.assertRaises(KeyError):
                volume.detach_image('/dev/disk9')


if __name__ == '__main__':
    unittest.main()
