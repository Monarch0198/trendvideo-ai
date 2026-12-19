"""Local and synthetic inputs only. No live Amvera, NFS or privileged mounts."""
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'probes/amvera-storage'))
import probe


def fixture(opts='hard,vers=4.1', target='/data'):
    src = '192.0.2.15:/private'
    opts += ',addr=192.0.2.15,clientaddr=192.0.2.10,sec=krb5,secret=redacted'
    return {
        'mountinfo': f'25 9 0:32 /private {target} rw,nosuid shared:2 - nfs4 {src} rw,{opts}',
        'mounts': f'{src} {target} nfs4 rw,{opts} 0 0',
        'mountstats': (f'device {src} mounted on {target} with fstype nfs4 statvers=1.1\n'
                       f'\topts:\trw,{opts}\n\tbytes: 10 20 30\n'
                       'device other mounted on /data2 with fstype nfs statvers=1.1\n\topts: soft,vers=3')
    }


class Storage(unittest.TestCase):
    def test_android_bundle_includes_only_reviewed_sources(self):
        source = Path(probe.__file__).parent
        bundle = source.parents[1] / 'docs' / 'amvera-storage-android.zip'
        with zipfile.ZipFile(bundle) as z:
            self.assertCountEqual(z.namelist(), ['Dockerfile', 'amvera.yaml', 'probe.py'])
            for name in z.namelist():
                self.assertEqual(z.read(name), (source / name).read_bytes())

    def test_filesystem_capacity_is_not_project_quota(self):
        fs = SimpleNamespace(f_blocks=100, f_bavail=40, f_frsize=4096, f_bsize=512)
        with patch.object(os, 'statvfs', return_value=fs), \
                patch.object(probe.pwd, 'getpwuid', return_value=SimpleNamespace(pw_name='postgres')):
            info = probe.volume_info(Path('/'), 'inspect', True)
        self.assertEqual(info['mode'], 'inspect')
        self.assertIs(info['postgresUser'], True)
        self.assertEqual(info['fsTotalBytes'], 409600)
        self.assertEqual(info['fsAvailableBytes'], 163840)
        self.assertEqual(info['projectQuota'], 'unverified')

    def test_unavailable_counters_and_uid_do_not_expose_details(self):
        with patch.object(os, 'statvfs', side_effect=OSError('private')), \
                patch.object(probe.pwd, 'getpwuid', side_effect=KeyError('private')):
            info = probe.volume_info(Path('/'), 'verify', False)
        self.assertIsNone(info['postgresUser'])
        self.assertNotIn('private', json.dumps(info))
        self.assertNotIn('fsTotalBytes', info)
        self.assertNotIn('fsAvailableBytes', info)
        self.assertEqual(info['projectQuota'], 'unverified')

    def test_exact_mount_and_redaction(self):
        report = probe.inspect(fixture('hard,vers=4.1,timeo=600,retrans=2,local_lock=none'))
        self.assertEqual(report['clientRetry'], 'hard')
        self.assertEqual(report['serverSyncExport'], 'unverified')
        self.assertEqual(report['crossNodeFencing'], 'unverified')
        self.assertEqual(report['durableAfterPowerLoss'], 'unverified')
        for view in report['views'].values():
            self.assertIn('vers=4.1', view['options'])
            self.assertIn('timeo=600', view['options'])
        for value in ('private','192.0.2','redacted','secret','krb5','soft','bytes:'):
            self.assertNotIn(value, json.dumps(report))

    def test_no_inferred_hard(self):
        for opts, expected in [('sync','unknown'),('async','unknown'),('soft','soft'),
                               ('softerr','soft'),('hard,softreval','hard'),('hard,soft','conflict')]:
            self.assertEqual(probe.inspect(fixture(opts))['clientRetry'],expected)
        self.assertEqual(probe.inspect({})['clientRetry'],'unknown')

    def test_each_proc_source_independently(self):
        for k, v in fixture().items():
            self.assertEqual(probe.inspect({k:v})['clientRetry'],'hard')

    def test_conflicting_mounts(self):
        f = fixture()
        f['mountstats'] = fixture('soft')['mountstats']
        self.assertEqual(probe.inspect(f)['clientRetry'],'conflict')
        f = fixture()
        f['mountinfo'] += '\n'+f['mountinfo']
        self.assertEqual(probe.inspect(f)['clientRetry'],'conflict')
        f = fixture()
        f['mounts'] = fixture('hard,vers=3')['mounts']
        self.assertEqual(probe.inspect(f)['clientRetry'],'conflict')

    def test_escaped_fields(self):
        target = '/data set'
        escaped = fixture(target=r'/data\040set')
        self.assertEqual(probe.inspect(escaped)['clientRetry'],'unknown')
        self.assertEqual(probe.inspect(escaped,target)['clientRetry'],'hard')

    def test_no_parent_inference(self):
        self.assertEqual(probe.inspect(fixture(target='/'))['clientRetry'],'unknown')
        self.assertEqual(probe.inspect(fixture(target='/data/other'))['clientRetry'],'unknown')

    def test_live_linux_proc(self):
        views = probe.inspect(probe.read_proc(),'/')['views']
        for view in views.values():
            self.assertIsInstance(view,dict)
        self.assertEqual(len(set(row['filesystem'] for row in views.values())),1)

    def test_real_private_scratch_and_lock(self):
        with tempfile.TemporaryDirectory() as d:
            result = probe.exercise(Path(d))
            for key in ('localDirectoryLock','owned0600','owned0700','archiveHardLinkNoReplace','fileSyncRenameRead'):
                self.assertTrue(result[key])
            self.assertEqual(os.listdir(d),[])

    def test_marker_refuses_overwrite_corruption_and_insecure_mode(self):
        with tempfile.TemporaryDirectory() as d:
            probe.persistence(d,True)
            probe.persistence(d,False)
            with self.assertRaises(FileExistsError):
                probe.persistence(d,True)
            marker = Path(d)/probe.MARKER/'confirmed'
            marker.chmod(0o644)
            with self.assertRaises(ValueError):
                probe.persistence(d,False)
            marker.chmod(0o600)
            marker.write_bytes(b'changed')
            with self.assertRaises(ValueError):
                probe.persistence(d,False)

    def test_inspection_is_read_only_and_foreign_data_blocks_exercise(self):
        with tempfile.TemporaryDirectory() as d, redirect_stdout(StringIO()) as events:
            root = Path(d)
            foreign = root/'other-file'
            foreign.write_text('private')
            with patch.object(probe, 'read_proc', return_value={'mountinfo':'25 9 0:32 / /data rw - tmpfs none rw'}):
                probe.run(root, 'inspect')
                with self.assertRaises(ValueError):
                    probe.run(root, 'exercise')
            self.assertEqual(os.listdir(d),['other-file'])
            self.assertEqual(foreign.read_text(),'private')
            self.assertNotIn('private',events.getvalue())
            self.assertNotIn('other-file',events.getvalue())

    def test_false_nfs_claim_rejected_before_io(self):
        with tempfile.TemporaryDirectory() as d, redirect_stdout(StringIO()), patch.object(probe, 'read_proc', return_value=fixture()):
            with self.assertRaises(ValueError):
                probe.run(Path(d),'seed')
            self.assertEqual(os.listdir(d),[])

    def test_end_to_end_local_modes(self):
        with tempfile.TemporaryDirectory() as d, redirect_stdout(StringIO()) as events:
            with patch.object(probe, 'read_proc', return_value={'mountinfo':'25 9 0:32 / /data rw - tmpfs none rw'}):
                for mode in ('inspect','exercise','seed','verify'):
                    probe.run(Path(d),mode)
                with self.assertRaises(ValueError):
                    probe.run(Path(d),'seed')
            for event in ('TV_MOUNT','TV_VOLUME','TV_EXERCISE','TV_SEEDED','TV_VERIFIED'):
                self.assertIn(event,events.getvalue())

    def test_marker_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d)/probe.MARKER).symlink_to(d)
            with self.assertRaises(OSError):
                probe.persistence(d,False)
            self.assertEqual(os.listdir(d),[probe.MARKER])


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()
