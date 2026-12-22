"""Updater version/metadata/state logic and release metadata signing tool."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))
HARNESS = ROOT / 'tests/update.uc'
SHA = 'a' * 64


def pkg(version, kind):
    name = f'luci-theme-easywrt-{version}.apk' if kind == 'apk' else f'luci-theme-easywrt_{version}_all.ipk'
    return {'file': name, 'sha256': SHA, 'size': 10}


def metadata(latest='1.1.0-r19', versions=('1.1.0-r18', '1.1.0-r19')):
    return {
        'schema': 1,
        'latest': latest,
        'releases': {v: {'apk': pkg(v, 'apk'), 'ipk': pkg(v, 'ipk')} for v in versions},
        'changelog': f'## [{latest}](https://example.test) — 2026-12-22\n\n### Updates\n\n- Adds signed updates.\n',
    }


@unittest.skipUnless(BUILDS, 'requires local ucode builds with fs.so')
class UpdateLogicTest(unittest.TestCase):
    def ucode(self, binary, *args, stdin=None, env=None):
        cmd = [str(binary), '-L', str(binary.parent / '*.so'),
               '-L', str(ROOT / 'overlay/usr/share/ucode/*.uc'), str(HARNESS), *args]
        result = subprocess.run(cmd, input=stdin, capture_output=True, text=True, env=env, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_versions_compare_including_revisions(self):
        for binary in BUILDS:
            with self.subTest(binary=binary):
                out = self.ucode(binary, 'version', '1.1.0-r18', '1.1.0-r19')
                self.assertEqual(out['a'], [1, 1, 0, 18])
                self.assertEqual(out['cmp'], -1)
                self.assertFalse(out['newer'])
                self.assertTrue(self.ucode(binary, 'version', '1.1.0-r10', '1.1.0-r9')['newer'])
                self.assertTrue(self.ucode(binary, 'version', '1.2.0-r1', '1.1.0-r99')['newer'])
                self.assertEqual(self.ucode(binary, 'version', '1.1.0-r19', '1.1.0-r19')['cmp'], 0)
                for bad in ('1.1.0', '1.1-r2', 'dev', '', '1.1.0-r2x'):
                    self.assertIsNone(self.ucode(binary, 'version', bad, '1.1.0-r19')['a'])

    def test_signed_metadata_schema_is_strict(self):
        for binary in BUILDS:
            with self.subTest(binary=binary):
                good = self.ucode(binary, 'validate', stdin=json.dumps(metadata()))
                self.assertEqual(good['latest'], '1.1.0-r19')
                self.assertEqual(set(good['releases']), {'1.1.0-r18', '1.1.0-r19'})
                for mutate in [
                    lambda d: d.update(schema=2),
                    lambda d: d.update(latest='1.1.0-r20'),
                    lambda d: d.update(latest='bad'),
                    lambda d: d['releases']['1.1.0-r19']['apk'].update(sha256='x' * 64),
                    lambda d: d['releases']['1.1.0-r19']['apk'].update(file='luci-theme-easywrt-1.1.0-r18.apk'),
                    lambda d: d['releases']['1.1.0-r19']['ipk'].update(size=0),
                    lambda d: d['releases']['1.1.0-r19'].pop('ipk'),
                    lambda d: d.update(changelog='x' * 200000),
                ]:
                    bad = metadata()
                    mutate(bad)
                    self.assertIsNone(self.ucode(binary, 'validate', stdin=json.dumps(bad)))

    def test_notes_only_show_newer_releases_and_strip_markdown_links(self):
        changelog = ('## [1.1.0-r19](https://x) — 2026-12-22\n\n### Updates\n\n'
                     '- Adds [signed updates](https://x).\n- Second item.\n\n'
                     '## [1.1.0-r18](https://x) — 2026-12-21\n\n- Old.\n')
        for binary in BUILDS:
            with self.subTest(binary=binary):
                out = self.ucode(binary, 'notes', '1.1.0-r18', '1.1.0-r19', '0', stdin=changelog)
                self.assertEqual([r['version'] for r in out['notes']], ['1.1.0-r19'])
                self.assertEqual(out['notes'][0]['title'], '2026-12-22')
                self.assertEqual(out['notes'][0]['sections'][0]['items'],
                                 ['Adds signed updates.', 'Second item.'])
                same = self.ucode(binary, 'notes', '1.1.0-r19', '1.1.0-r19', '1', stdin=changelog)
                self.assertEqual([r['version'] for r in same['notes']], ['1.1.0-r19'])
                none = self.ucode(binary, 'notes', '1.1.0-r19', '1.1.0-r19', '0', stdin=changelog)
                self.assertEqual(none['notes'], [])

    def test_config_and_view_handle_missing_key_and_rollback_package(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                pmc = base / 'pmc'
                pmc.write_text('#!/bin/sh\nprintf \'[{"name":"luci-theme-easywrt","version":"1.1.0-r18"}]\\n\'\n')
                pmc.chmod(0o700)
                cfgfile = base / 'config'
                cfgfile.write_text("config update 'update'\n\toption auto '0'\n\toption base 'http://fixture/'\n")
                pub = base / 'update.pub'
                state = base / 'state.json'
                env = dict(os.environ, PATH=str(base) + ':' + os.environ['PATH'],
                           EASYWRT_UPDATE_PMC=str(pmc), EASYWRT_UPDATE_CONFIG=str(cfgfile),
                           EASYWRT_UPDATE_PUBKEY=str(pub), EASYWRT_UPDATE_STATE=str(state),
                           EASYWRT_UPDATE_DIR=str(base / 'run'))
                cfg = self.ucode(binary, 'config', env=env)
                self.assertFalse(cfg['auto'])
                self.assertEqual(cfg['base'], 'http://fixture/')
                state.write_text(json.dumps({
                    'schema': 1, 'status': 'ok', 'checked': 100, 'tried': 100,
                    'latest': '1.1.0-r19', 'available': ['1.1.0-r18', '1.1.0-r19'],
                    'changelog': metadata()['changelog'],
                }))
                view = self.ucode(binary, 'view', env=env)
                self.assertTrue(view['newer'])
                self.assertFalse(view['key_configured'])
                self.assertEqual(view['why'], 'no_key')
                self.assertFalse(view['can_install'])
                pub.write_text('test-key')
                view = self.ucode(binary, 'view', env=env)
                self.assertTrue(view['can_install'])
                self.assertEqual(view['why'], None)
                state.write_text(json.dumps({
                    'schema': 1, 'status': 'ok', 'checked': 100, 'tried': 100,
                    'latest': '1.1.0-r19', 'available': ['1.1.0-r19'],
                    'changelog': metadata()['changelog'],
                }))
                self.assertEqual(self.ucode(binary, 'view', env=env)['why'], 'no_current')
                (base / 'run').mkdir(mode=0o700)
                (base / 'run' / 'job.json').write_text(json.dumps({
                    'id': 'u1', 'from': '1.1.0-r18', 'to': '1.1.0-r19', 't0': 1,
                    'done': False, 'pid': 999999, 'steps': [],
                }))
                job = self.ucode(binary, 'view', env=env)['job']
                self.assertTrue(job['done'])
                self.assertEqual(job['error'], 'stopped')

    def test_check_verifies_signature_and_keeps_last_good_state_on_error(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                fixture = base / 'fixture'
                fixture.mkdir()
                (fixture / 'update.json').write_text(json.dumps(metadata()))
                (fixture / 'update.json.sig').write_text('good')
                mock = base / 'bin'
                mock.mkdir()
                wget = mock / 'wget'
                wget.write_text('''#!/bin/sh
out=; url=
while [ $# -gt 0 ]; do
  case "$1" in -q) shift;; -T) shift 2;; -O) out=$2; shift 2;; *) url=$1; shift;; esac
done
cp "$FIXTURE/${url##*/}" "$out"
''')
                wget.chmod(0o700)
                usign = mock / 'usign'
                usign.write_text('''#!/bin/sh
sig=
while [ $# -gt 0 ]; do case "$1" in -x) sig=$2; shift 2;; *) shift;; esac; done
[ "$(cat "$sig")" = good ]
''')
                usign.chmod(0o700)
                pmc = base / 'pmc'
                pmc.write_text('#!/bin/sh\nprintf \'[{"name":"luci-theme-easywrt","version":"1.1.0-r18"}]\\n\'\n')
                pmc.chmod(0o700)
                pub = base / 'update.pub'
                pub.write_text('key')
                state = base / 'state.json'
                env = dict(os.environ, PATH=str(mock) + ':' + os.environ['PATH'], FIXTURE=str(fixture),
                           EASYWRT_UPDATE_PMC=str(pmc), EASYWRT_UPDATE_CONFIG=str(base / 'none'),
                           EASYWRT_UPDATE_PUBKEY=str(pub), EASYWRT_UPDATE_STATE=str(state),
                           EASYWRT_UPDATE_DIR=str(base / 'run'), EASYWRT_UPDATE_BASE='http://fixture/')
                view = self.ucode(binary, 'check', env=env)
                self.assertEqual(view['status'], 'ok')
                self.assertTrue(view['newer'])
                first = json.loads(state.read_text())
                self.assertEqual(first['latest'], '1.1.0-r19')
                self.assertEqual(first['available'], ['1.1.0-r18', '1.1.0-r19'])
                (fixture / 'update.json.sig').write_text('bad')
                view = self.ucode(binary, 'check', env=env)
                self.assertEqual(view['status'], 'error')
                self.assertEqual(view['error'], 'signature')
                self.assertEqual(view['latest'], '1.1.0-r19')
                second = json.loads(state.read_text())
                self.assertEqual(second['checked'], first['checked'])
                self.assertGreaterEqual(second['tried'], first['tried'])


class ReleaseToolTest(unittest.TestCase):
    def fake_usign(self, folder):
        script = folder / 'usign'
        script.write_text('''#!/bin/sh
mode=$1; shift
meta=; key=; sig=; pub=
while [ $# -gt 0 ]; do
  case "$1" in -m) meta=$2; shift 2;; -s) key=$2; shift 2;; -x) sig=$2; shift 2;; -p) pub=$2; shift 2;; *) shift;; esac
done
if [ "$mode" = -S ]; then
  [ -s "$key" ] || exit 1
  printf 'signature' > "$sig"
else
  [ -s "$pub" ] && [ -s "$sig" ] && [ "$(cat "$sig")" = signature ]
fi
''')
        script.chmod(0o700)
        return script

    def test_release_tool_builds_merges_and_signs_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            usign = self.fake_usign(base)
            key = base / 'update.key'
            pub = base / 'update.pub'
            key.write_text('test-private')
            pub.write_text('test-public')
            changelog = base / 'CHANGELOG.md'
            changelog.write_text('## [1.1.0-r20](https://x) — 2026-12-22\n\n- Next.\n\n## [1.1.0-r19](https://x) — 2026-12-22\n\n- Adds updater.\n')
            pkgdir = base / 'packages'
            pkgdir.mkdir()
            old_apk = pkgdir / 'luci-theme-easywrt-1.1.0-r18.apk'
            old_ipk = pkgdir / 'luci-theme-easywrt_1.1.0-r18_all.ipk'
            old_apk.write_bytes(b'old apk')
            old_ipk.write_bytes(b'old ipk')
            new_apk = base / 'new.apk'
            new_ipk = base / 'new.ipk'
            new_apk.write_bytes(b'new apk bytes')
            new_ipk.write_bytes(b'new ipk bytes')
            cmd = ['python3', str(ROOT / 'packaging/release-update.py'),
                   '--version', '1.1.0-r19', '--apk', str(new_apk), '--ipk', str(new_ipk),
                   '--rollback-version', '1.1.0-r18', '--packages-dir', str(pkgdir),
                   '--changelog', str(changelog), '--key', str(key), '--public-key', str(pub),
                   '--usign', str(usign)]
            subprocess.run(cmd, check=True, capture_output=True, text=True)
            doc = json.loads((pkgdir / 'update.json').read_text())
            self.assertEqual(doc['schema'], 1)
            self.assertEqual(doc['latest'], '1.1.0-r19')
            self.assertEqual(set(doc['releases']), {'1.1.0-r18', '1.1.0-r19'})
            self.assertEqual(doc['releases']['1.1.0-r19']['apk']['sha256'],
                             hashlib.sha256(b'new apk bytes').hexdigest())
            self.assertEqual(doc['releases']['1.1.0-r19']['apk']['file'],
                             'luci-theme-easywrt-1.1.0-r19.apk')
            self.assertEqual(doc['releases']['1.1.0-r19']['apk']['size'], len(b'new apk bytes'))
            self.assertEqual(doc['releases']['1.1.0-r18']['ipk']['sha256'],
                             hashlib.sha256(b'old ipk').hexdigest())
            self.assertEqual((pkgdir / 'update.json.sig').read_text(), 'signature')
            self.assertIn('Adds updater', doc['changelog'])
            # a later release preserves the previous entries
            newer_apk = base / 'r20.apk'
            newer_ipk = base / 'r20.ipk'
            newer_apk.write_bytes(b'r20 apk')
            newer_ipk.write_bytes(b'r20 ipk')
            subprocess.run(['python3', str(ROOT / 'packaging/release-update.py'),
                            '--version', '1.1.0-r20', '--apk', str(newer_apk), '--ipk', str(newer_ipk),
                            '--packages-dir', str(pkgdir), '--changelog', str(changelog),
                            '--key', str(key), '--public-key', str(pub), '--usign', str(usign)],
                           check=True, capture_output=True, text=True)
            doc = json.loads((pkgdir / 'update.json').read_text())
            self.assertEqual(doc['latest'], '1.1.0-r20')
            self.assertEqual(set(doc['releases']), {'1.1.0-r18', '1.1.0-r19', '1.1.0-r20'})

    def test_release_tool_requires_existing_keys_and_valid_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            usign = self.fake_usign(base)
            changelog = base / 'CHANGELOG.md'
            changelog.write_text('## 1.1.0-r19\n- x\n')
            apk = base / 'a.apk'
            ipk = base / 'b.ipk'
            apk.write_bytes(b'a')
            ipk.write_bytes(b'b')
            pkgdir = base / 'packages'
            pkgdir.mkdir()
            base_cmd = ['python3', str(ROOT / 'packaging/release-update.py'),
                        '--version', '1.1.0-r19', '--apk', str(apk), '--ipk', str(ipk),
                        '--packages-dir', str(pkgdir), '--changelog', str(changelog),
                        '--key', str(base / 'missing.key'), '--public-key', str(base / 'missing.pub'),
                        '--usign', str(usign)]
            result = subprocess.run(base_cmd, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((pkgdir / 'update.json.sig').exists())
            bad = list(base_cmd)
            bad[bad.index('--version') + 1] = '1.1.0'
            result = subprocess.run(bad, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((pkgdir / 'update.json').exists())


if __name__ == '__main__':
    unittest.main()
