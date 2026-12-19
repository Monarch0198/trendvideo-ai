"""Local PG17 exercise only, no Docker daemon or network required."""
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile
from cryptography.exceptions import InvalidTag

REPO = Path(__file__).resolve().parents[1]
LAB = REPO / 'probes/amvera-pg-lab'
sys.path[:0] = [str(LAB), str(LAB.parent / 'amvera-storage')]
import bundle
import check
import lab
import offline_restore


def profile():
    raw = json.loads((REPO/'docs/amvera-storage-2026-12-19.json').read_text())['mount']
    return dict(clientRetry='hard', views={k:dict(filesystem='nfs4', options=raw['options'].copy())
                                            for k in raw['sourcesAgree']})


class Guards(unittest.TestCase):
    def test_exact_profile_and_all_sources(self):
        check.validate(profile())
        for key in check.probe.SOURCES:
            for flag in ('hard','local_lock=none','vers=4.2','rw','proto=tcp'):
                case = profile()
                case['views'][key]['options'].remove(flag)
                with self.assertRaises(ValueError):
                    check.validate(case)
            for flag in ('soft','softreval','softerr','ro','nolock','local_lock=all','proto=udp','minorversion=1'):
                case = profile()
                case['views'][key]['options'].append(flag)
                with self.assertRaises(ValueError):
                    check.validate(case)
            case = profile()
            case['views'][key] = 'unavailable'
            with self.assertRaises(ValueError):
                check.validate(case)

    def test_busy_root_and_reacquire(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            def locked():
                with self.assertRaises(BlockingIOError):
                    check.root_lock(root, self.fail)
            check.root_lock(root, locked)
            check.root_lock(root, locked)
            self.assertEqual(list(root.iterdir()), [])

    def test_foreign_data_and_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root/'other').symlink_to(root)
            with self.assertRaises(OSError):
                check.root_lock(root/'other', self.fail)
            with self.assertRaises(ValueError):
                check.root_lock(root, self.fail)

    def test_requires_explicit_confirmation(self):
        for value in ('', 'yes', 'true', 'EMPTY-SYNTHETIC-17 '):
            with patch.dict(os.environ, {'TV_LAB_CONFIRM': value}, clear=True):
                with self.assertRaises(ValueError):
                    check.confirmation()
        with patch.dict(os.environ, {'TV_LAB_CONFIRM':'EMPTY-SYNTHETIC-17'}, clear=True):
            self.assertIsNone(check.confirmation())

    def test_production_and_local_endpoints_rejected(self):
        with patch.object(sys, 'argv', [str(check.HERE / 'check.py')]), \
                patch.object(os, 'geteuid', return_value=999), \
                patch.object(check.pwd, 'getpwuid', return_value=type('P', (), {'pw_name':'postgres'})), \
                patch.object(check.probe, 'read_proc', side_effect=AssertionError):
            for env in ({}, {'AMVERA':'1','TV_DB_BOOTSTRAP':'new'},
                        {'AMVERA':'1','TV_PG_HOST':'elsewhere'},
                        {'AMVERA':'1','MIXMEDIA_TEST':'mock'}):
                with patch.dict(os.environ, env, clear=True), self.assertRaises(ValueError):
                    check.preflight()
        self.assertEqual(set(lab.ENV), {'LC_ALL', 'PATH', 'TZ'})

    def test_watchdog(self):
        out = io.StringIO()
        with patch.object(check.threading.Event, 'wait', return_value=False), redirect_stdout(out):
            check.watch(check.threading.Event(), 0)
        self.assertIn('TV_STALL', out.getvalue())

    def test_keys_and_tamper(self):
        for bad in ('','0'*64,'x'*64,'0123456789ab'):
            with self.assertRaises(ValueError):
                lab.validate_key(bad)
        key = secrets.token_bytes(32)
        blob = lab.seal(b'synthetic backup', key)
        self.assertEqual(lab.unseal(blob,key), b'synthetic backup')
        with self.assertRaises(InvalidTag):
            lab.unseal(blob, secrets.token_bytes(32))
        with self.assertRaises(InvalidTag):
            lab.unseal(blob[:-1] + bytes([blob[-1]^1]), key)

    def test_exact_archives_no_inputs_or_live_code(self):
        for pg, name in [(False,'amvera-root-lock'), (True,'amvera-pg17-lab')]:
            with ZipFile(REPO/f'docs/{name}.zip') as z:
                files = bundle.files(pg)
                self.assertCountEqual(z.namelist(), files)
                for k, v in files.items():
                    self.assertEqual(z.read(k),v)
                self.assertIn(b'USER postgres',files['Dockerfile'])
                self.assertNotIn(b'EXPOSE',files['Dockerfile'])
                self.assertIn(b'singleton: true',files['amvera.yaml'])
                self.assertNotIn(b'Port:',files['amvera.yaml'])
                self.assertEqual('lab.py' in files,pg)
                if pg:
                    self.assertEqual(len(json.loads(files['schema.json'])),8)

    def test_unapproved_entrypoint_fails_closed_and_waits(self):
        for name in ('amvera-root-lock', 'amvera-pg17-lab'):
            with tempfile.TemporaryDirectory() as d:
                with ZipFile(REPO/f'docs/{name}.zip') as z:
                    z.extractall(d)
                with subprocess.Popen([sys.executable,'-I','-B',str(Path(d)/'check.py')],
                                      env={'PATH':os.environ['PATH']}, stdout=subprocess.PIPE) as p:
                    try:
                        self.assertIn(b'TV_BEGIN', p.stdout.readline())
                        self.assertIn(b'TV_BLOCKED', p.stdout.readline())
                        self.assertIsNone(p.poll())
                        p.terminate()
                        self.assertEqual(p.wait(timeout=3),0)
                    finally:
                        if p.poll() is None:
                            p.kill()


class Integration(unittest.TestCase):
    def test_pg17_export_destroy_source_restore(self):
        with tempfile.TemporaryDirectory() as local:
            key = secrets.token_hex(32)
            outside = Path(local) / 'independent.pgbak'
            with tempfile.TemporaryDirectory() as d:
                root = Path(d)
                with ZipFile(REPO/'docs/amvera-pg17-lab.zip') as z:
                    schema = Path(z.extract('schema.json', local))
                out = io.StringIO()
                with redirect_stdout(out):
                    check.root_lock(root, lambda: lab.run(root, schema, key))
                events = out.getvalue()
                self.assertNotIn(key,events)
                print(events, flush=True)
                rows = {line.split(' ',1)[0]:json.loads(line.split(' ',1)[1]) for line in events.splitlines()}
                self.assertEqual(rows['TV_REDO']['confirmed'],128)
                self.assertTrue(rows['TV_RESERVE']['observedWait'])
                self.assertTrue(rows['TV_RESTORE']['checksums'])
                digest = rows['TV_RESTORE']['sha256']
                state = rows['TV_RESTORE']['stateSha256']
                export = root/'tv-synthetic.pgbak'
                self.assertEqual(export.stat().st_mode & 0o777, 0o600)
                outside.write_bytes(export.read_bytes())
                with self.assertRaises(ValueError):
                    check.root_lock(root,self.fail)
            self.assertFalse(root.exists())
            with self.assertRaises(ValueError):
                offline_restore.verify_copy(outside,'0'*64,state,key)
            with self.assertRaises(InvalidTag):
                offline_restore.verify_copy(outside,digest,state,secrets.token_hex(32))
            offline_restore.verify_copy(outside,digest,state,key)


if __name__ == '__main__':
    os.umask(0o077)
    signal.alarm(300)
    unittest.main()
