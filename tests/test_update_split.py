"""Split-package update safety: matching sets, preflight, recovery and rollback."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))
UPDATE_SOURCE = ROOT / 'overlay/usr/share/ucode/cortex/update.uc'

CORE = 'luci-theme-easywrt'
MODULES = {
    'wifi': ('easywrt-wifi', [CORE]),
    'multiap': ('easywrt-multiap', [CORE, 'easywrt-wifi']),
    'speedtest': ('easywrt-addon-speedtest', [CORE]),
    'adguard': ('easywrt-addon-adguard', [CORE]),
    'usteer': ('easywrt-addon-usteer', [CORE, 'easywrt-wifi']),
    'catalog': ('easywrt-pilot-catalog', [CORE]),
}
NEW_MODULES = {
    'traffic': ('easywrt-addon-traffic', [CORE]),
    'latency': ('easywrt-addon-latency', [CORE]),
    'clientid': ('easywrt-addon-clientid', [CORE]),
    'chanai': ('easywrt-addon-chanai', [CORE, 'easywrt-wifi']),
    'dns-activity': ('easywrt-addon-dns-activity', [CORE]),
    'history': ('easywrt-addon-history', [CORE]),
    'analytics': ('easywrt-addon-analytics', [CORE]),
    'cloud': ('easywrt-addon-cloud', [CORE, 'easywrt-addon-storage']),
    'storage': ('easywrt-addon-storage', [CORE]),
    'sqm': ('easywrt-addon-sqm', [CORE]),
    'parental': ('easywrt-addon-parental', [CORE]),
    'vpn': ('easywrt-addon-vpn', [CORE]),
    'multiwan': ('easywrt-addon-multiwan', [CORE]),
    'notify': ('easywrt-addon-notify', [CORE]),
    'admins': ('easywrt-addon-admins', [CORE]),
}
ALL_MODULES = {**MODULES, **NEW_MODULES}
V19 = '1.1.0-r19'
V20 = '1.1.0-r20'


def q(path):
    return "'" + str(path).replace("'", "'\\''") + "'"


def version_key(v):
    return tuple(int(x) for x in v.split('1.1.0-r')[1].split('.'))


def pkg_name(pkg, version, kind):
    return f'{pkg}-{version}.apk' if kind == 'apk' else f'{pkg}_{version}_all.ipk'


def write_pkg(path, pkg, version):
    path.parent.mkdir(parents=True, exist_ok=True)
    body = f'PKG={pkg}\nVER={version}\n' + ('x' * 1024) + '\n'
    path.write_text(body)


def entry_for(path, pkg, version, kind):
    data = path.read_bytes()
    return {'file': pkg_name(pkg, version, kind), 'sha256': hashlib.sha256(data).hexdigest(),
            'size': len(data), 'arch': 'all'}


def dir_permissions_enforced(tmp):
    probe = tmp / 'perm-probe'
    probe.mkdir(mode=0o500)
    try:
        try:
            (probe / 'file').write_text('x')
        except PermissionError:
            return True
        return False
    finally:
        probe.chmod(0o700)
        shutil.rmtree(probe, ignore_errors=True)


class SplitFixture:
    def __init__(self, tmp, installed=None, manager='ipk'):
        self.tmp = tmp
        self.manager = manager
        self.base = tmp / 'fixture'
        self.mock = tmp / 'mock-bin'
        self.mock.mkdir(parents=True)
        self.root = tmp / 'root'
        self.recovery = self.root / 'etc/easywrt/update-recovery'
        for rel in ('www/luci-static/easywrt/cascade.css',
                    'www/luci-static/resources/menu-easywrt.js',
                    'usr/share/rpcd/ucode/easywrt.uc',
                    'usr/share/rpcd/ucode/easywrt-update.uc',
                    'usr/share/ucode/cortex/update.uc'):
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('ok\n')
        self.state = tmp / 'installed.json'
        self.log = tmp / 'mutations.log'
        self.control = tmp / 'control.json'
        self.control.write_text('{}')
        if installed is None:
            installed = {CORE: V19}
            for _, (pkg, _) in MODULES.items():
                installed[pkg] = V19
        self.state.write_text(json.dumps(installed))
        self.run_dir = tmp / 'update-run'
        self.config = tmp / 'update-config'
        self.config.write_text("config update 'update'\n\toption auto '0'\n")
        self.pubkey = tmp / 'update.pub'
        self.pubkey.write_text('test-key')
        self.update_state = tmp / 'update-state.json'
        self.lock = tmp / 'addons.lock'
        self.opkg_lock = tmp / 'opkg.lock'
        self.apk_lock = tmp / 'apk.lock'
        self.module_dir = tmp / 'update-module'
        self.build_module()
        self.build_tools()
        self.build_packages()
        self.env = dict(os.environ,
            PATH=str(self.mock) + ':' + os.environ['PATH'],
            FAKE_STATE=str(self.state),
            FAKE_LOG=str(self.log),
            FAKE_CONTROL=str(self.control),
            FAKE_FIXTURE=str(self.base),
            FAKE_SIG='good',
            EASYWRT_UPDATE_PMC=str(self.mock / 'pmc'),
            EASYWRT_UPDATE_CONFIG=str(self.config),
            EASYWRT_UPDATE_PUBKEY=str(self.pubkey),
            EASYWRT_UPDATE_STATE=str(self.update_state),
            EASYWRT_UPDATE_DIR=str(self.run_dir),
            EASYWRT_UPDATE_LOCK=str(self.lock),
            EASYWRT_UPDATE_OPKG_LOCK=str(self.opkg_lock),
            EASYWRT_UPDATE_APK_LOCK=str(self.apk_lock),
            EASYWRT_UPDATE_CATALOG=str(self.tmp / 'no-catalog'),
            EASYWRT_UPDATE_HEALTH_S='1',
            EASYWRT_UPDATE_ROOT=str(self.root),
            EASYWRT_UPDATE_BASE='http://fixture/',
            EASYWRT_UPDATE_PKG_BASE='http://fixture/',
            EASYWRT_UPDATE_RELEASE_BASE='http://fixture/',
            FAKE_DF_KB='9999999')

    def build_module(self):
        src = UPDATE_SOURCE.read_text()
        missing_apk = self.tmp / 'missing-apk'
        missing_opkg = self.tmp / 'missing-opkg'
        if self.manager == 'apk':
            src = src.replace("'/usr/bin/apk'", q(self.mock / 'apk'))
            src = src.replace("'/bin/opkg'", q(missing_opkg))
        else:
            src = src.replace("'/usr/bin/apk'", q(missing_apk))
            src = src.replace("'/bin/opkg'", q(self.mock / 'opkg'))
        src = src.replace("'/usr/bin/opkg'", q(missing_opkg))
        (self.module_dir / 'cortex').mkdir(parents=True, exist_ok=True)
        (self.module_dir / 'cortex/update.uc').write_text(src)
        self.harness = self.tmp / 'update_harness.uc'
        self.harness.write_text("""'use strict';
import * as upd from 'cortex.update';
import * as fs from 'fs';
let cfg = upd.config();
let cmd = ARGV[0] ?? '';
if (cmd == 'config') print(sprintf('%J\\n', upd.config()));
else if (cmd == 'validate') {
	let raw = null;
	try { raw = json(fs.readfile('/dev/stdin') ?? ''); } catch (e) { raw = null; }
	print(sprintf('%J\\n', upd.validate_metadata(raw)));
}
else if (cmd == 'check') print(sprintf('%J\\n', upd.run_check(cfg)));
else if (cmd == 'view') print(sprintf('%J\\n', upd.view(cfg)));
else if (cmd == 'start') print(sprintf('%J\\n', upd.start_job(cfg)));
else if (cmd == 'run') {
	upd.run_job(cfg, ARGV[1] ?? '');
	print(sprintf('%J\\n', upd.view(cfg)));
}
""")

    def build_tools(self):
        def script(name, text):
            p = self.mock / name
            p.write_text(f'#!{sys.executable}\n' + text)
            p.chmod(0o755)

        script('pmc', """
import json, os, sys, time
from pathlib import Path
if os.environ.get('FAKE_PMC_FAIL') == '1':
    sys.exit(1)
if os.environ.get('FAKE_PMC_BAD') == '1':
    print('not a package list')
    sys.exit(0)
gate = os.environ.get('FAKE_PMC_GATE')
if gate and not Path(gate + '.once').exists():
    Path(gate + '.ready').write_text('ready')
    deadline = time.time() + 10
    while not Path(gate + '.go').exists() and time.time() < deadline:
        time.sleep(0.02)
    Path(gate + '.once').write_text('done')
state = json.loads(Path(os.environ['FAKE_STATE']).read_text())
print(json.dumps([{'name': k, 'version': v} for k, v in state.items()]))
""")
        manager_script = """
import json, os, sys, time
from pathlib import Path
args = sys.argv[1:]
if not args:
    sys.exit(1)
if 'status' in args:
    state = json.loads(Path(os.environ['FAKE_STATE']).read_text())
    if state.get('luci-theme-easywrt'):
        print('Package: luci-theme-easywrt')
        print('Version: ' + state['luci-theme-easywrt'])
    sys.exit(0)
if 'install' not in args and 'add' not in args:
    sys.exit(0)
args_log = os.environ.get('FAKE_ARGS_LOG')
if args_log:
    with open(args_log, 'a') as out:
        out.write(json.dumps(args) + '\\n')
state_path = Path(os.environ['FAKE_STATE'])
log_path = Path(os.environ['FAKE_LOG'])
ctl_path = Path(os.environ['FAKE_CONTROL'])
for f in [a for a in args if not a.startswith('--') and a not in ('install', 'add')]:
    lines = Path(f).read_text().splitlines()
    pkg = next(x[4:] for x in lines if x.startswith('PKG='))
    ver = next(x[4:] for x in lines if x.startswith('VER='))
    ctl = json.loads(ctl_path.read_text() or '{}')
    fail = ctl.get('fail')
    if fail and fail.get('pkg') == pkg and fail.get('ver') == ver:
        print('simulated install failure for ' + pkg)
        sys.exit(1)
    block = ctl.get('block')
    if block and block.get('pkg') == pkg and block.get('ver') == ver:
        Path(block['ready']).write_text('ready')
        deadline = time.time() + 10
        while not Path(block['go']).exists() and time.time() < deadline:
            time.sleep(0.02)
        if not block.get('ok'):
            sys.exit(1)
    state = json.loads(state_path.read_text())
    state[pkg] = ver
    state_path.write_text(json.dumps(state))
    repair = ctl.get('repair')
    if repair and repair.get('pkg') == pkg and repair.get('path'):
        Path(repair['path']).write_text(repair.get('content', 'ok\\n'))
    with log_path.open('a') as out:
        out.write(pkg + ' ' + ver + '\\n')
"""
        script('opkg', manager_script)
        if self.manager == 'apk':
            script('apk', manager_script)
        script('wget', """
import os, shutil, sys
from pathlib import Path
out = None; url = None
args = sys.argv[1:]
i = 0
while i < len(args):
    if args[i] == '-O':
        out = args[i + 1]; i += 2
    elif args[i] in ('-q',):
        i += 1
    elif args[i] == '-T':
        i += 2
    else:
        url = args[i]; i += 1
if not out or not url or '://' not in url:
    sys.exit(1)
rel = url.split('://', 1)[1].split('/', 1)[1]
src = Path(os.environ['FAKE_FIXTURE']) / rel
if not src.is_file():
    sys.exit(1)
shutil.copyfile(src, out)
""")
        script('usign', """
import os, sys
from pathlib import Path
sig = None
args = sys.argv[1:]
for i, a in enumerate(args):
    if a == '-x' and i + 1 < len(args):
        sig = args[i + 1]
if not sig or not Path(sig).is_file():
    sys.exit(1)
sys.exit(0 if Path(sig).read_text() == os.environ.get('FAKE_SIG', 'good') else 1)
""")
        script('df', """
import json, os, sys
from pathlib import Path
if os.environ.get('FAKE_DF_FAIL') == '1':
    sys.exit(1)
kb = int(os.environ.get('FAKE_DF_KB', '9999999'))
path = next((a for a in sys.argv[1:] if not a.startswith('-')), '')
if os.environ.get('FAKE_DF_STAGE_USED') == '1' and path == os.environ.get('EASYWRT_UPDATE_DIR'):
    used = 0
    for stage in Path(path).glob('stage-*'):
        for f in stage.rglob('*'):
            if f.is_file():
                used += f.stat().st_size
    kb = max(0, kb - (used + 1023) // 1024)
log = os.environ.get('FAKE_DF_LOG')
if log:
    with open(log, 'a') as out:
        out.write(json.dumps([path, kb]) + '\\n')
print('Filesystem 1024-blocks Used Available Capacity Mounted on')
print(f'fake 1000000 0 {kb} 100% /')
""")
        script('uci', "print('/luci-static/easywrt')\n")
        script('ubus', "import sys\nsys.exit(0)\n")

    def build_packages(self):
        for version in (V19, V20):
            folder = self.base / f'v{version}' / 'packages'
            folder.mkdir(parents=True, exist_ok=True)
            for kind in ('apk', 'ipk'):
                write_pkg(folder / pkg_name(CORE, version, kind), CORE, version)
                for key, (pkg, _) in ALL_MODULES.items():
                    write_pkg(folder / pkg_name(pkg, version, kind), pkg, version)

    def metadata(self, sets=True, modules=None):
        if modules is None:
            modules = MODULES
        releases = {}
        set_doc = {}
        for version in (V19, V20):
            folder = self.base / f'v{version}' / 'packages'
            rel = {}
            for kind in ('apk', 'ipk'):
                p = folder / pkg_name(CORE, version, kind)
                data = p.read_bytes()
                rel[kind] = {'file': p.name, 'sha256': hashlib.sha256(data).hexdigest(),
                             'size': len(data)}
            releases[version] = rel
            if sets:
                s = {}
                for key, (pkg, depends) in modules.items():
                    s[key] = {'package': pkg, 'version': version, 'depends': list(depends)}
                    for kind in ('apk', 'ipk'):
                        p = folder / pkg_name(pkg, version, kind)
                        s[key][kind] = entry_for(p, pkg, version, kind)
                set_doc[version] = s
        doc = {'schema': 1, 'latest': V20, 'releases': releases,
               'changelog': '## [1.1.0-r20](https://x) — 2026-12-22\n\n- Split update.\n'}
        if sets:
            doc['sets'] = set_doc
        return doc

    def publish(self, doc, signature='good'):
        (self.base / 'update.json').write_text(json.dumps(doc))
        (self.base / 'update.json.sig').write_text(signature)

    def command(self, *args):
        return [str(BUILDS[-1]), '-L', str(BUILDS[-1].parent / '*.so'),
                '-L', str(self.module_dir / '*.uc'),
                '-L', str(ROOT / 'overlay/usr/share/ucode/*.uc'),
                str(self.harness), *args]

    def run(self, cmd, *args, env=None, stdin=None, timeout=15):
        r = subprocess.run(self.command(cmd, *args), input=stdin,
                           env=env or self.env, capture_output=True, text=True,
                           timeout=timeout)
        if r.returncode != 0:
            raise AssertionError(r.stderr + r.stdout)
        return json.loads(r.stdout)

    def spawn(self, cmd, *args, env=None):
        return subprocess.Popen(self.command(cmd, *args), env=env or self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def installed(self):
        return json.loads(self.state.read_text())

    def mutations(self):
        if not self.log.exists():
            return []
        return [line.split() for line in self.log.read_text().splitlines() if line]

    def write_job(self, job_id='u-test-1'):
        self.run_dir.mkdir(parents=True, exist_ok=True)
        job = {'schema': 1, 'id': job_id, 'from': V19, 'to': V20, 't0': int(time.time()),
               'done': False, 'ok': None, 'pid': None, 'steps': [
                   {'id': 'metadata', 'text': 'metadata', 'status': 'pending'},
                   {'id': 'stage', 'text': 'stage', 'status': 'pending'},
                   {'id': 'install', 'text': 'install', 'status': 'pending'},
                   {'id': 'health', 'text': 'health', 'status': 'pending'},
               ]}
        (self.run_dir / 'job.json').write_text(json.dumps(job))
        return job_id

    def set_control(self, data):
        self.control.write_text(json.dumps(data))


@unittest.skipUnless(BUILDS, 'requires local ucode builds with fs.so')
class SplitUpdateTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = SplitFixture(self.tmp)

    def tearDown(self):
        self.folder.cleanup()

    def test_matching_set_metadata_is_strict(self):
        good = self.fx.metadata()
        out = self.fx.run('validate', stdin=json.dumps(good))
        self.assertEqual(out['latest'], V20)
        self.assertEqual(set(out['sets']), {V19, V20})
        mutations = [
            lambda d: d['sets'][V20]['wifi'].update(package='easywrt-multiap'),
            lambda d: d['sets'][V20]['wifi'].update(version=V19),
            lambda d: d['sets'][V20]['wifi']['ipk'].update(arch='aarch64'),
            lambda d: d['sets'][V20]['wifi']['ipk'].update(file='evil.ipk'),
            lambda d: d['sets'][V20]['wifi']['ipk'].update(sha256='x' * 64),
            lambda d: d['sets'][V20]['wifi']['ipk'].update(size=0),
            lambda d: d['sets'][V20]['wifi'].update(depends=['easywrt-unknown']),
            lambda d: d['sets'][V20]['wifi'].update(depends=[]),
            lambda d: d['sets'][V20]['usteer'].update(depends=[CORE]),
            lambda d: d['sets'][V20]['usteer'].pop('wifi') if False else d['sets'][V20].pop('wifi'),
            lambda d: d['sets'][V20].update(unknown=dict(d['sets'][V20]['wifi'])),
            lambda d: d['sets'].update({'1.1.0-r18': d['sets'][V20]}),
            lambda d: d.update(sets=[]),
        ]
        for mutate in mutations:
            bad = json.loads(json.dumps(good))
            mutate(bad)
            self.assertIsNone(self.fx.run('validate', stdin=json.dumps(bad)), bad.get('sets'))

    def test_core_only_metadata_blocks_installed_split_modules(self):
        self.fx.publish(self.fx.metadata(sets=False))
        checked = self.fx.run('check')
        self.assertTrue(checked['newer'])
        self.assertFalse(checked['can_install'])
        self.assertEqual(checked['why'], 'split_update')
        started = self.fx.run('start')
        self.assertFalse(started['ok'])
        self.assertEqual(started['error'], 'split_update')
        self.assertEqual(self.fx.mutations(), [])
        # Even a direct job cannot bypass the preflight guard.
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertTrue(finished['job']['done'])
        self.assertFalse(finished['job']['ok'])
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('signed matching packages', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed()[CORE], V19)

    def test_public_bundled_update_is_unchanged_without_split_modules(self):
        self.fx.state.write_text(json.dumps({CORE: V19}))
        self.fx.publish(self.fx.metadata(sets=False))
        checked = self.fx.run('check')
        self.assertTrue(checked['can_install'])
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        self.assertFalse(started['job']['recovery'])
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['ok'], finished)
        self.assertFalse(finished['job']['recovery'])
        self.assertEqual(self.fx.installed(), {CORE: V20})
        self.assertEqual(self.fx.mutations(), [[CORE, V20]])
        self.assertFalse(self.fx.lock.exists())

    def test_restore_lock_blocks_update_start_run_and_view(self):
        self.fx.state.write_text(json.dumps({CORE: V19}))
        self.fx.publish(self.fx.metadata(sets=False))
        self.assertTrue(self.fx.run('check')['newer'])
        self.fx.lock.mkdir()
        (self.fx.lock / 'owner').write_text(f'addon:{os.getpid()}:backup_restore')
        viewed = self.fx.run('view')
        self.assertEqual(viewed['why'], 'running')
        self.assertFalse(viewed['can_install'])
        started = self.fx.run('start')
        self.assertFalse(started['ok'])
        self.assertEqual(started['error'], 'running')
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertTrue(finished['job']['done'])
        self.assertFalse(finished['job']['ok'])
        self.assertEqual(finished['job']['error'], 'running')
        self.assertEqual(self.fx.mutations(), [])
        (self.fx.lock / 'owner').unlink()
        self.fx.lock.rmdir()
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['ok'], finished)

    def test_matching_set_updates_core_and_all_installed_modules(self):
        self.fx.publish(self.fx.metadata())
        checked = self.fx.run('check')
        self.assertEqual(checked['why'], None)
        self.assertTrue(checked['can_install'])
        state = json.loads(self.fx.update_state.read_text())
        self.assertEqual(set(state['sets']), {V19, V20})
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['done'], finished)
        self.assertTrue(finished['job']['ok'], finished)
        self.assertEqual(finished['current'], V20)
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V20)
        for _, (pkg, _) in MODULES.items():
            self.assertEqual(installed[pkg], V20)
        self.assertEqual(len(self.fx.mutations()), 7)
        self.assertFalse((self.fx.recovery / 'split.json').exists())
        self.assertFalse((self.fx.recovery / finished['job']['id']).exists())
        self.assertFalse(self.fx.lock.exists())

    def test_missing_dependency_blocks_before_mutation(self):
        # Runtime missing dependency: uSteer is installed without its Wi-Fi package.
        state = self.fx.installed()
        state.pop('easywrt-wifi')
        self.fx.state.write_text(json.dumps(state))
        self.fx.publish(self.fx.metadata())
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('Missing dependency: easywrt-wifi', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed()[CORE], V19)

    def test_tampered_artifact_and_metadata_block_before_mutation(self):
        doc = self.fx.metadata()
        self.fx.publish(doc)
        # Tamper a target module artifact without changing its size.
        path = self.fx.base / f'v{V20}' / 'packages' / pkg_name('easywrt-wifi', V20, 'ipk')
        raw = bytearray(path.read_bytes())
        raw[0] = ord('Y') if raw[0] != ord('Y') else ord('Z')
        path.write_bytes(bytes(raw))
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'stage')
        self.assertIn('matching wifi package', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed()[CORE], V19)
        # Tampered metadata digest fails strict validation.
        bad = self.fx.metadata()
        bad['sets'][V20]['wifi']['ipk']['sha256'] = 'f' * 64
        self.fx.publish(bad)
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'stage')
        self.assertIn('matching wifi package', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        bad = self.fx.metadata()
        bad['sets'][V20]['wifi']['ipk']['sha256'] = 'x' * 64
        self.fx.publish(bad)
        checked = self.fx.run('check')
        self.assertEqual(checked['status'], 'error')
        self.assertEqual(checked['error'], 'invalid_metadata')
        # Tampered signature is rejected.
        self.fx.publish(self.fx.metadata(), signature='bad')
        checked = self.fx.run('check')
        self.assertEqual(checked['error'], 'signature')

    def test_artifact_size_mismatch_blocks_before_mutation(self):
        self.fx.publish(self.fx.metadata())
        path = self.fx.base / f'v{V20}' / 'packages' / pkg_name('easywrt-wifi', V20, 'ipk')
        path.write_bytes(path.read_bytes() + b'extra')
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'stage')
        self.assertIn('matching wifi package', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed()[CORE], V19)

    def test_insufficient_space_blocks_before_mutation(self):
        self.fx.publish(self.fx.metadata())
        env = dict(self.fx.env, FAKE_DF_KB='1')
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id, env=env)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('Not enough free space', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed()[CORE], V19)

    def test_post_staging_tmp_space_does_not_require_plan_need_again(self):
        doc = self.fx.metadata()
        self.fx.publish(doc)
        total = sum(doc['releases'][v]['ipk']['size'] for v in (V19, V20))
        for key, _ in MODULES.items():
            for v in (V19, V20):
                total += doc['sets'][v][key]['ipk']['size']
        need = (total + 1023) // 1024
        meta = self.fx.base / 'update.json'
        meta_bytes = len(meta.read_bytes()) + len((self.fx.base / 'update.json.sig').read_bytes())
        meta_kb = (meta_bytes + 1023) // 1024
        df_log = self.tmp / 'df.log'
        env = dict(self.fx.env, FAKE_DF_KB=str(need + meta_kb + 2), FAKE_DF_STAGE_USED='1',
                   FAKE_DF_LOG=str(df_log))
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id, env=env)
        self.assertTrue(finished['job']['ok'], finished)
        self.assertEqual(self.fx.installed()[CORE], V20)
        reported = [kb for path, kb in (json.loads(line) for line in df_log.read_text().splitlines())
                    if path == str(self.fx.run_dir)]
        self.assertGreaterEqual(len(reported), 2)
        self.assertLess(reported[-1], reported[0])
        self.assertLess(reported[-1], need)

    def test_mismatched_core_and_module_versions_block(self):
        state = self.fx.installed()
        state['easywrt-wifi'] = V20
        self.fx.state.write_text(json.dumps(state))
        self.fx.publish(self.fx.metadata())
        self.assertEqual(self.fx.run('view')['why'], 'split_mismatch')
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('do not match EasyWRT ' + V19, finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])

    def test_native_package_lock_blocks_preflight(self):
        self.fx.publish(self.fx.metadata())
        self.fx.opkg_lock.write_text('')
        handle = self.fx.opkg_lock.open('r')
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            job_id = self.fx.write_job()
            finished = self.fx.run('run', job_id)
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            handle.close()
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('package manager is busy', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])

    def test_failed_module_install_rolls_back_whole_set(self):
        self.fx.publish(self.fx.metadata())
        self.fx.set_control({'fail': {'pkg': 'easywrt-wifi', 'ver': V20}})
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertTrue(finished['job']['done'])
        self.assertFalse(finished['job']['ok'])
        self.assertEqual(finished['job']['error'], 'install')
        self.assertTrue(finished['job']['rolled_back'], finished)
        self.assertEqual(finished['current'], V19)
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V19)
        for _, (pkg, _) in MODULES.items():
            self.assertEqual(installed[pkg], V19)
        self.assertFalse((self.fx.recovery / 'split.json').exists())

    def test_interrupted_split_install_recovers_prior_set(self):
        self.fx.publish(self.fx.metadata())
        self.fx.run('check')
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        job_id = started['job']['id']
        ready = self.tmp / 'block-ready'
        go = self.tmp / 'block-go'
        self.fx.set_control({'block': {'pkg': 'easywrt-wifi', 'ver': V20,
                                       'ready': str(ready), 'go': str(go)}})
        proc = self.fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists(), 'split update did not reach module install')
        proc.kill()
        go.write_text('go')
        proc.communicate(timeout=10)
        # Host tests lack /proc, so record a dead PID as Linux would.
        job_file = self.fx.run_dir / 'job.json'
        job = json.loads(job_file.read_text())
        job['pid'] = 999999
        job_file.write_text(json.dumps(job))
        self.assertTrue((self.fx.recovery / 'split.json').exists())
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V20)
        self.assertEqual(installed['easywrt-wifi'], V19)
        # The interrupted state is visible and blocks normal updates.
        view = self.fx.run('view')
        self.assertEqual(view['why'], 'interrupted')
        self.assertFalse(view['can_install'])
        # Starting again creates a recovery job that restores the prior set.
        recovered_start = self.fx.run('start')
        self.assertTrue(recovered_start['ok'], recovered_start)
        self.assertNotEqual(recovered_start['job']['id'], job_id)
        self.assertTrue(recovered_start['job']['recovery'], recovered_start)
        self.assertEqual(recovered_start['job']['from'], V19)
        self.assertEqual(recovered_start['job']['to'], V20)
        self.assertFalse(recovered_start['job']['done'])
        self.assertEqual(recovered_start['job']['steps'][0]['id'], 'recovery')
        self.assertEqual(recovered_start['job']['steps'][0]['status'], 'pending')
        finished = self.fx.run('run', recovered_start['job']['id'])
        self.assertTrue(finished['job']['done'], finished)
        self.assertTrue(finished['job']['ok'], finished)
        self.assertTrue(finished['job']['recovery'], finished)
        self.assertTrue(finished['job']['rolled_back'])
        self.assertEqual(finished['job']['steps'][0]['status'], 'ok')
        self.assertEqual(finished['current'], V19)
        terminal = self.fx.run('view')
        self.assertTrue(terminal['job']['done'])
        self.assertTrue(terminal['job']['ok'])
        self.assertTrue(terminal['job']['recovery'])
        self.assertTrue(terminal['job']['rolled_back'])
        self.assertEqual(terminal['current'], V19)
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V19)
        for _, (pkg, _) in MODULES.items():
            self.assertEqual(installed[pkg], V19)
        self.assertFalse((self.fx.recovery / 'split.json').exists())
        self.assertFalse((self.fx.recovery / job_id).exists())
        self.assertFalse((self.fx.run_dir / ('stage-' + job_id)).exists())
        self.assertFalse(self.fx.lock.exists())

    def _interrupt_split_install(self, fx=None, tmp=None):
        fx = fx or self.fx
        tmp = tmp or self.tmp
        fx.publish(fx.metadata())
        fx.run('check')
        started = fx.run('start')
        self.assertTrue(started['ok'], started)
        job_id = started['job']['id']
        ready = tmp / 'block-ready'
        go = tmp / 'block-go'
        for path in (ready, go):
            if path.exists():
                path.unlink()
        fx.set_control({'block': {'pkg': 'easywrt-wifi', 'ver': V20,
                                  'ready': str(ready), 'go': str(go)}})
        proc = fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists(), 'split update did not reach module install')
        proc.kill()
        go.write_text('go')
        proc.communicate(timeout=10)
        job_file = fx.run_dir / 'job.json'
        job = json.loads(job_file.read_text())
        job['pid'] = 999999
        job_file.write_text(json.dumps(job))
        return job_id

    def test_recovery_keeps_healthy_target_when_all_packages_already_installed(self):
        job_id = self._interrupt_split_install()
        state = self.fx.installed()
        state[CORE] = V20
        for _, (pkg, _) in MODULES.items():
            state[pkg] = V20
        self.fx.state.write_text(json.dumps(state))
        mutations = self.fx.mutations()
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        self.assertTrue(started['job']['recovery'])
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['done'], finished)
        self.assertTrue(finished['job']['ok'], finished)
        self.assertTrue(finished['job']['recovery'], finished)
        self.assertIs(finished['job']['rolled_back'], False)
        self.assertIs(finished['job']['unchanged'], True)
        self.assertEqual(finished['job']['steps'][0]['status'], 'ok')
        self.assertIn('Keep ' + V20, finished['job']['steps'][0]['text'])
        self.assertEqual(finished['current'], V20)
        self.assertEqual(self.fx.mutations(), mutations)
        self.assertEqual(self.fx.installed(), state)
        self.assertFalse((self.fx.recovery / 'split.json').exists())
        self.assertFalse((self.fx.recovery / job_id).exists())
        terminal = self.fx.run('view')
        self.assertTrue(terminal['job']['done'])
        self.assertTrue(terminal['job']['ok'])
        self.assertTrue(terminal['job']['recovery'])
        self.assertIs(terminal['job']['rolled_back'], False)
        self.assertIs(terminal['job']['unchanged'], True)
        self.assertEqual(terminal['current'], V20)
        self.assertEqual(terminal['job']['steps'][0]['text'], finished['job']['steps'][0]['text'])
        self.assertFalse(self.fx.lock.exists())

    def test_recovery_already_at_previous_version_does_not_claim_rollback(self):
        job_id = self._interrupt_split_install()
        state = {CORE: V19}
        for _, (pkg, _) in MODULES.items():
            state[pkg] = V19
        self.fx.state.write_text(json.dumps(state))
        mutations = self.fx.mutations()
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        self.assertTrue(started['job']['recovery'])
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['done'], finished)
        self.assertTrue(finished['job']['ok'], finished)
        self.assertTrue(finished['job']['recovery'], finished)
        self.assertIs(finished['job']['rolled_back'], False)
        self.assertIs(finished['job']['unchanged'], True)
        self.assertEqual(finished['job']['steps'][0]['status'], 'ok')
        self.assertIn('Keep ' + V19, finished['job']['steps'][0]['text'])
        self.assertEqual(finished['current'], V19)
        self.assertEqual(self.fx.mutations(), mutations)
        self.assertEqual(self.fx.installed(), state)
        self.assertFalse((self.fx.recovery / 'split.json').exists())
        self.assertFalse((self.fx.recovery / job_id).exists())
        self.assertFalse(self.fx.lock.exists())

    def test_recovery_force_reinstalls_unhealthy_matching_previous_set(self):
        for manager in ('ipk', 'apk'):
            with self.subTest(manager=manager):
                if manager == 'ipk':
                    fx, work = self.fx, self.tmp
                else:
                    work = self.tmp / 'apk-case'
                    work.mkdir()
                    fx = SplitFixture(work, manager=manager)
                job_id = self._interrupt_split_install(fx, work)
                state = {CORE: V19}
                for _, (pkg, _) in MODULES.items():
                    state[pkg] = V19
                fx.state.write_text(json.dumps(state))
                health = fx.root / 'www/luci-static/easywrt/cascade.css'
                health.write_text('')
                fx.set_control({'repair': {'pkg': CORE, 'path': str(health), 'content': 'ok\n'}})
                mutations = fx.mutations()
                args_log = work / 'install-args.log'
                env = dict(fx.env, FAKE_ARGS_LOG=str(args_log))
                started = fx.run('start', env=env)
                self.assertTrue(started['ok'], started)
                self.assertTrue(started['job']['recovery'])
                finished = fx.run('run', started['job']['id'], env=env)
                self.assertTrue(finished['job']['done'], finished)
                self.assertTrue(finished['job']['ok'], finished)
                self.assertTrue(finished['job']['recovery'], finished)
                self.assertTrue(finished['job']['rolled_back'], finished)
                self.assertIsNone(finished['job']['unchanged'])
                self.assertEqual(finished['current'], V19)
                self.assertEqual(len(fx.mutations()), len(mutations) + len(MODULES) + 1)
                for _, (pkg, _) in MODULES.items():
                    self.assertEqual(fx.installed()[pkg], V19)
                calls = [json.loads(line) for line in args_log.read_text().splitlines()]
                self.assertEqual(len(calls), len(MODULES) + 1)
                for call in calls:
                    self.assertIn('--force-reinstall', call)
                    self.assertNotIn('--force-downgrade', call)
                    if manager == 'apk':
                        self.assertIn('add', call)
                self.assertFalse((fx.recovery / 'split.json').exists())
                self.assertFalse((fx.recovery / job_id).exists())
                self.assertFalse(fx.lock.exists())

    def test_stale_worker_pid_publication_fails_after_lock_takeover(self):
        job_id = self.fx.write_job('u-old-worker')
        self.fx.lock.mkdir(mode=0o700)
        (self.fx.lock / 'owner').write_text('job:u-old-worker')
        guard_path = Path(str(self.fx.lock) + '.guard')
        guard = guard_path.open('a')
        fcntl.flock(guard.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        proc = self.fx.spawn('run', job_id)
        try:
            time.sleep(0.5)
            self.assertIsNone(proc.poll(), 'worker did not wait for the lock guard')
            (self.fx.lock / 'owner').write_text('job:u-replacement')
        finally:
            fcntl.flock(guard.fileno(), fcntl.LOCK_UN)
            guard.close()
        out, err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0, err + out)
        job = json.loads((self.fx.run_dir / 'job.json').read_text())
        self.assertEqual(job['id'], job_id)
        self.assertIsNone(job['pid'])
        self.assertFalse(job['done'])
        self.assertEqual((self.fx.lock / 'owner').read_text().strip(), 'job:u-replacement')
        self.assertTrue(self.fx.lock.exists())
        self.assertEqual(self.fx.mutations(), [])

    def test_reboot_recovers_persisted_journal_and_rollback_artifacts(self):
        self.fx.publish(self.fx.metadata())
        self.fx.run('check')
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        job_id = started['job']['id']
        ready = self.tmp / 'block-ready'
        go = self.tmp / 'block-go'
        self.fx.set_control({'block': {'pkg': 'easywrt-wifi', 'ver': V20,
                                       'ready': str(ready), 'go': str(go)}})
        proc = self.fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists(), 'split update did not reach module install')
        proc.kill()
        go.write_text('go')
        proc.communicate(timeout=10)
        journal = self.fx.recovery / 'split.json'
        artifacts = self.fx.recovery / job_id
        self.assertTrue(journal.exists())
        self.assertTrue((artifacts / 'current.ipk').exists())
        self.assertTrue((artifacts / 'old-wifi.ipk').exists())
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V20)
        self.assertEqual(installed['easywrt-wifi'], V19)
        # Simulate reboot clearing /tmp and /var/lock while /etc persists.
        shutil.rmtree(self.fx.run_dir)
        if self.fx.lock.exists():
            for child in self.fx.lock.iterdir():
                child.unlink()
            self.fx.lock.rmdir()
        self.assertTrue(journal.exists())
        self.assertTrue((artifacts / 'old-wifi.ipk').exists())
        view = self.fx.run('view')
        self.assertEqual(view['why'], 'interrupted')
        self.assertFalse(view['can_install'])
        recovered_start = self.fx.run('start')
        self.assertTrue(recovered_start['ok'], recovered_start)
        self.assertTrue(recovered_start['job']['done'] is False)
        self.assertTrue(recovered_start['job']['recovery'], recovered_start)
        finished = self.fx.run('run', recovered_start['job']['id'])
        self.assertTrue(finished['job']['done'], finished)
        self.assertTrue(finished['job']['ok'], finished)
        self.assertTrue(finished['job']['recovery'], finished)
        self.assertTrue(finished['job']['rolled_back'])
        self.assertEqual(finished['current'], V19)
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V19)
        for _, (pkg, _) in MODULES.items():
            self.assertEqual(installed[pkg], V19)
        self.assertFalse(journal.exists())
        self.assertFalse(artifacts.exists())
        self.assertFalse(self.fx.lock.exists())

    def test_tampered_persisted_artifact_is_rejected_until_restored(self):
        self.fx.publish(self.fx.metadata())
        self.fx.run('check')
        started = self.fx.run('start')
        job_id = started['job']['id']
        ready = self.tmp / 'block-ready'
        go = self.tmp / 'block-go'
        self.fx.set_control({'block': {'pkg': 'easywrt-wifi', 'ver': V20,
                                       'ready': str(ready), 'go': str(go)}})
        proc = self.fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists(), 'split update did not reach module install')
        proc.kill()
        go.write_text('go')
        proc.communicate(timeout=10)
        job_file = self.fx.run_dir / 'job.json'
        job = json.loads(job_file.read_text())
        job['pid'] = 999999
        job_file.write_text(json.dumps(job))
        journal = self.fx.recovery / 'split.json'
        artifact = self.fx.recovery / job_id / 'old-wifi.ipk'
        saved = artifact.read_bytes()
        tampered = bytearray(saved)
        tampered[0] = ord('Y') if tampered[0] != ord('Y') else ord('Z')
        artifact.write_bytes(bytes(tampered))
        broken_start = self.fx.run('start')
        self.assertTrue(broken_start['ok'], broken_start)
        self.assertTrue(broken_start['job']['recovery'], broken_start)
        broken = self.fx.run('run', broken_start['job']['id'])
        self.assertFalse(broken['job']['ok'])
        self.assertTrue(broken['job']['done'])
        self.assertTrue(broken['job']['recovery'], broken)
        self.assertEqual(broken['job']['error'], 'recovery')
        self.assertEqual(broken['job']['steps'][0]['status'], 'failed')
        self.assertIn('do not match', broken['job']['reason'])
        self.assertTrue(journal.exists())
        self.assertTrue(artifact.exists())
        self.assertEqual(self.fx.installed()[CORE], V20)
        artifact.write_bytes(saved)
        retry_start = self.fx.run('start')
        self.assertTrue(retry_start['ok'], retry_start)
        retry = self.fx.run('run', retry_start['job']['id'])
        self.assertTrue(retry['job']['ok'], retry)
        self.assertTrue(retry['job']['recovery'], retry)
        self.assertTrue(retry['job']['rolled_back'])
        self.assertFalse(journal.exists())
        self.assertFalse(artifact.exists())
        self.assertEqual(self.fx.installed()[CORE], V19)

    def test_recovery_cleanup_failure_is_reported_and_retryable(self):
        if not dir_permissions_enforced(self.tmp):
            self.skipTest('runner bypasses directory permissions')
        self.fx.publish(self.fx.metadata())
        self.fx.run('check')
        started = self.fx.run('start')
        job_id = started['job']['id']
        ready = self.tmp / 'cleanup-ready'
        go = self.tmp / 'cleanup-go'
        self.fx.set_control({'block': {'pkg': 'easywrt-wifi', 'ver': V20,
                                       'ready': str(ready), 'go': str(go)}})
        proc = self.fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists())
        self.fx.recovery.chmod(0o500)
        try:
            go.write_text('go')
            proc.communicate(timeout=10)
            job = json.loads((self.fx.run_dir / 'job.json').read_text())
            self.assertTrue(job['done'])
            self.assertFalse(job['ok'])
            self.assertEqual(job['error'], 'recovery_cleanup')
            self.assertTrue((self.fx.recovery / 'split.json').exists())
            self.assertEqual(self.fx.installed()[CORE], V19)
        finally:
            if self.fx.recovery.exists():
                self.fx.recovery.chmod(0o700)
        retry_start = self.fx.run('start')
        self.assertTrue(retry_start['ok'], retry_start)
        self.assertTrue(retry_start['job']['recovery'])
        retry = self.fx.run('run', retry_start['job']['id'])
        self.assertTrue(retry['job']['ok'], retry)
        self.assertFalse((self.fx.recovery / 'split.json').exists())

    def test_successful_set_cleanup_failure_reports_cleanup_pending_and_retries_without_mutation(self):
        if not dir_permissions_enforced(self.tmp):
            self.skipTest('runner bypasses directory permissions')
        self.fx.publish(self.fx.metadata())
        self.fx.run('check')
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        job_id = started['job']['id']
        ready = self.tmp / 'cleanup-ready'
        go = self.tmp / 'cleanup-go'
        self.fx.set_control({'block': {'pkg': 'easywrt-pilot-catalog', 'ver': V20,
                                       'ready': str(ready), 'go': str(go), 'ok': True}})
        proc = self.fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists())
        self.fx.recovery.chmod(0o500)
        try:
            go.write_text('go')
            proc.communicate(timeout=10)
            job = json.loads((self.fx.run_dir / 'job.json').read_text())
            self.assertTrue(job['done'])
            self.assertFalse(job['ok'])
            self.assertEqual(job['error'], 'cleanup_failed')
            self.assertEqual(job['to'], V20)
            installed = self.fx.installed()
            self.assertEqual(installed[CORE], V20)
            for _, (pkg, _) in MODULES.items():
                self.assertEqual(installed[pkg], V20)
            self.assertEqual(len(self.fx.mutations()), 7)
            self.assertTrue((self.fx.recovery / 'split.json').exists())
            view = self.fx.run('view')
            self.assertEqual(view['current'], V20)
            self.assertEqual(view['why'], 'cleanup_pending')
            self.assertFalse(view['can_install'])
            self.assertEqual(view['job']['error'], 'cleanup_failed')
        finally:
            if self.fx.recovery.exists():
                self.fx.recovery.chmod(0o700)
        mutations = self.fx.mutations()
        retry_start = self.fx.run('start')
        self.assertTrue(retry_start['ok'], retry_start)
        self.assertTrue(retry_start['job']['recovery'])
        self.assertTrue(retry_start['job']['cleanup'])
        self.assertEqual(retry_start['job']['steps'][0]['text'], 'Finish update cleanup')
        retry = self.fx.run('run', retry_start['job']['id'])
        self.assertTrue(retry['job']['ok'], retry)
        self.assertTrue(retry['job']['recovery'])
        self.assertIs(retry['job']['rolled_back'], False)
        self.assertIs(retry['job']['unchanged'], True)
        self.assertEqual(retry['job']['steps'][0]['status'], 'ok')
        self.assertIn('Keep ' + V20, retry['job']['steps'][0]['text'])
        self.assertEqual(retry['current'], V20)
        self.assertEqual(self.fx.mutations(), mutations)
        self.assertEqual(self.fx.installed()[CORE], V20)
        self.assertFalse((self.fx.recovery / 'split.json').exists())
        self.assertFalse((self.fx.recovery / job_id).exists())
        self.assertFalse(self.fx.lock.exists())
        terminal = self.fx.run('view')
        self.assertEqual(terminal['current'], V20)
        self.assertTrue(terminal['job']['ok'])
        self.assertTrue(terminal['job']['recovery'])
        self.assertIs(terminal['job']['rolled_back'], False)
        self.assertIs(terminal['job']['unchanged'], True)

    def test_partial_cleanup_artifacts_on_healthy_target_are_retryable(self):
        for missing in ('one', 'all-files', 'dir'):
            with self.subTest(missing=missing):
                if self.fx.installed()[CORE] != V19:
                    state = {CORE: V19}
                    for _, (pkg, _) in MODULES.items():
                        state[pkg] = V19
                    self.fx.state.write_text(json.dumps(state))
                job_id = self._interrupt_split_install()
                state = self.fx.installed()
                state[CORE] = V20
                for _, (pkg, _) in MODULES.items():
                    state[pkg] = V20
                self.fx.state.write_text(json.dumps(state))
                stage = self.fx.recovery / job_id
                if missing == 'one':
                    (stage / 'old-wifi.ipk').unlink()
                elif missing == 'all-files':
                    for child in stage.iterdir():
                        child.unlink()
                else:
                    for child in stage.iterdir():
                        child.unlink()
                    stage.rmdir()
                mutations = self.fx.mutations()
                started = self.fx.run('start')
                self.assertTrue(started['ok'], started)
                self.assertTrue(started['job']['recovery'])
                finished = self.fx.run('run', started['job']['id'])
                self.assertTrue(finished['job']['ok'], finished)
                self.assertTrue(finished['job']['recovery'])
                self.assertIs(finished['job']['rolled_back'], False)
                self.assertIs(finished['job']['unchanged'], True)
                self.assertEqual(finished['current'], V20)
                self.assertEqual(self.fx.mutations(), mutations)
                self.assertEqual(self.fx.installed()[CORE], V20)
                self.assertFalse((self.fx.recovery / 'split.json').exists())
                self.assertFalse(stage.exists())
                self.assertFalse(self.fx.lock.exists())

    def test_partial_cleanup_artifacts_after_restore_finish_already_from(self):
        self.fx.publish(self.fx.metadata())
        self.fx.run('check')
        started = self.fx.run('start')
        job_id = started['job']['id']
        ready = self.tmp / 'block-ready'
        go = self.tmp / 'block-go'
        self.fx.set_control({'block': {'pkg': 'easywrt-wifi', 'ver': V20,
                                       'ready': str(ready), 'go': str(go)}})
        proc = self.fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists())
        proc.kill()
        go.write_text('go')
        proc.communicate(timeout=10)
        job_file = self.fx.run_dir / 'job.json'
        job = json.loads(job_file.read_text())
        job['pid'] = 999999
        job_file.write_text(json.dumps(job))
        state = {CORE: V19}
        for _, (pkg, _) in MODULES.items():
            state[pkg] = V19
        self.fx.state.write_text(json.dumps(state))
        stage = self.fx.recovery / job_id
        (stage / 'current.ipk').unlink()
        mutations = self.fx.mutations()
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['ok'], finished)
        self.assertTrue(finished['job']['recovery'])
        self.assertIs(finished['job']['rolled_back'], False)
        self.assertIs(finished['job']['unchanged'], True)
        self.assertIn('Keep ' + V19, finished['job']['steps'][0]['text'])
        self.assertEqual(finished['current'], V19)
        self.assertEqual(self.fx.mutations(), mutations)
        self.assertFalse((self.fx.recovery / 'split.json').exists())
        self.assertFalse(stage.exists())

    def test_unexpected_recovery_file_still_blocks_cleanup_until_removed(self):
        job_id = self._interrupt_split_install()
        state = self.fx.installed()
        state[CORE] = V20
        for _, (pkg, _) in MODULES.items():
            state[pkg] = V20
        self.fx.state.write_text(json.dumps(state))
        stage = self.fx.recovery / job_id
        extra = stage / 'unexpected.txt'
        extra.write_text('keep out')
        mutations = self.fx.mutations()
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        failed = self.fx.run('run', started['job']['id'])
        self.assertFalse(failed['job']['ok'])
        self.assertEqual(failed['job']['error'], 'recovery')
        self.assertIn('unexpected files', failed['job']['reason'])
        self.assertTrue((self.fx.recovery / 'split.json').exists())
        self.assertTrue(extra.exists())
        self.assertEqual(self.fx.mutations(), mutations)
        extra.unlink()
        retry_start = self.fx.run('start')
        self.assertTrue(retry_start['ok'], retry_start)
        retry = self.fx.run('run', retry_start['job']['id'])
        self.assertTrue(retry['job']['ok'], retry)
        self.assertIs(retry['job']['rolled_back'], False)
        self.assertIs(retry['job']['unchanged'], True)
        self.assertEqual(self.fx.mutations(), mutations)
        self.assertFalse((self.fx.recovery / 'split.json').exists())

    def test_recovery_path_rejects_symlinks_and_open_permissions(self):
        self.fx.publish(self.fx.metadata())
        parent = self.fx.recovery.parent
        parent.mkdir(parents=True, exist_ok=True)
        target = self.tmp / 'other-recovery'
        target.mkdir(mode=0o700)
        self.fx.recovery.symlink_to(target, target_is_directory=True)
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('symbolic links', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.fx.recovery.unlink()
        self.fx.recovery.mkdir()
        self.fx.recovery.chmod(0o755)
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('permissions', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])


    def test_inventory_unavailable_blocks_split_and_core_only_updates(self):
        self.fx.publish(self.fx.metadata(sets=False))
        env = dict(self.fx.env, FAKE_PMC_FAIL='1')
        checked = self.fx.run('check', env=env)
        self.assertFalse(checked['can_install'])
        self.assertEqual(checked['why'], 'inventory')
        started = self.fx.run('start', env=env)
        self.assertFalse(started['ok'])
        self.assertEqual(started['error'], 'inventory')
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id, env=env)
        self.assertFalse(finished['job']['ok'])
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('could not be read', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed()[CORE], V19)
        self.assertEqual(self.fx.installed()['easywrt-wifi'], V19)

        # Same guard when the package manager answers with an invalid list.
        env = dict(self.fx.env, FAKE_PMC_BAD='1')
        self.assertEqual(self.fx.run('view', env=env)['why'], 'inventory')
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id, env=env)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertEqual(self.fx.mutations(), [])

        # Core-only installations also require a readable inventory.
        self.fx.state.write_text(json.dumps({CORE: V19}))
        self.fx.publish(self.fx.metadata(sets=False))
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id, env=env)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed(), {CORE: V19})

    def test_stale_worker_does_not_overwrite_replacement_job_or_lock(self):
        self.fx.publish(self.fx.metadata())
        job_id = self.fx.write_job('u-old-worker')
        job_file = self.fx.run_dir / 'job.json'
        old_job = job_file.read_text()
        job_file.unlink()
        os.mkfifo(job_file)
        self.fx.lock.mkdir(mode=0o700)
        (self.fx.lock / 'owner').write_text('job:u-replacement')
        guard_path = Path(str(self.fx.lock) + '.guard')
        guard = guard_path.open('a')
        fcntl.flock(guard.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        proc = self.fx.spawn('run', job_id)
        writer = None
        try:
            deadline = time.time() + 15
            while True:
                try:
                    writer = os.open(job_file, os.O_WRONLY | os.O_NONBLOCK)
                    break
                except OSError:
                    if time.time() > deadline:
                        raise
                    time.sleep(0.01)
            os.write(writer, old_job.encode())
            replacement = {
                'schema': 1, 'id': 'u-replacement', 'from': V19, 'to': V20,
                't0': int(time.time()), 'done': False, 'ok': None, 'pid': None, 'steps': [],
            }
            job_file.unlink()
            job_file.write_text(json.dumps(replacement))
            os.close(writer)
            writer = None
        finally:
            if writer is not None:
                os.close(writer)
            fcntl.flock(guard.fileno(), fcntl.LOCK_UN)
            guard.close()
        out, err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0, err + out)
        current = json.loads((self.fx.run_dir / 'job.json').read_text())
        self.assertEqual(current['id'], 'u-replacement')
        self.assertFalse(current['done'])
        self.assertEqual((self.fx.lock / 'owner').read_text().strip(), 'job:u-replacement')
        self.assertTrue(self.fx.lock.exists())
        self.assertEqual(self.fx.mutations(), [])

    def test_recovery_keeps_journal_until_verified_restoration(self):
        self.fx.publish(self.fx.metadata())
        self.fx.run('check')
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        job_id = started['job']['id']
        ready = self.tmp / 'block-ready'
        go = self.tmp / 'block-go'
        self.fx.set_control({'block': {'pkg': 'easywrt-wifi', 'ver': V20,
                                       'ready': str(ready), 'go': str(go)}})
        proc = self.fx.spawn('run', job_id)
        deadline = time.time() + 15
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists(), 'split update did not reach module install')
        proc.kill()
        go.write_text('go')
        proc.communicate(timeout=10)
        job_file = self.fx.run_dir / 'job.json'
        job = json.loads(job_file.read_text())
        job['pid'] = 999999
        job_file.write_text(json.dumps(job))
        journal = self.fx.recovery / 'split.json'
        self.assertTrue(journal.exists())
        stage = self.fx.recovery / job_id
        staged_old = stage / 'old-wifi.ipk'
        saved = staged_old.read_bytes()
        staged_old.unlink()
        broken_start = self.fx.run('start')
        self.assertTrue(broken_start['ok'], broken_start)
        broken = self.fx.run('run', broken_start['job']['id'])
        self.assertFalse(broken['job']['ok'])
        self.assertEqual(broken['job']['error'], 'recovery')
        self.assertTrue(journal.exists())
        self.assertEqual(self.fx.run('view')['why'], 'interrupted')
        self.assertEqual(self.fx.installed()[CORE], V20)
        staged_old.write_bytes(saved)
        retry_start = self.fx.run('start')
        self.assertTrue(retry_start['ok'], retry_start)
        retry = self.fx.run('run', retry_start['job']['id'])
        self.assertTrue(retry['job']['ok'], retry)
        self.assertTrue(retry['job']['recovery'], retry)
        self.assertTrue(retry['job']['rolled_back'])
        self.assertFalse(journal.exists())
        self.assertFalse(stage.exists())
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V19)
        for _, (pkg, _) in MODULES.items():
            self.assertEqual(installed[pkg], V19)


    def test_new_module_sets_validate_and_enforce_dependencies(self):
        good = self.fx.metadata(modules=ALL_MODULES)
        out = self.fx.run('validate', stdin=json.dumps(good))
        self.assertEqual(set(out['sets']), {V19, V20})
        self.assertEqual(set(out['sets'][V20]), set(ALL_MODULES))
        for dep in ('storage', 'wifi'):
            bad = json.loads(json.dumps(good))
            bad['sets'][V20].pop(dep)
            self.assertIsNone(self.fx.run('validate', stdin=json.dumps(bad)),
                              f'removing {dep} should invalidate its dependents')
        # Older release sets without the new modules stay valid.
        old = self.fx.metadata(modules=MODULES)
        out = self.fx.run('validate', stdin=json.dumps(old))
        self.assertEqual(set(out['sets'][V20]), set(MODULES))

    def test_missing_parental_set_blocks_before_install(self):
        installed = {CORE: V19, 'easywrt-wifi': V19, 'easywrt-addon-parental': V19}
        self.fx.state.write_text(json.dumps(installed))
        doc = self.fx.metadata(modules=ALL_MODULES)
        doc['sets'][V20].pop('parental')
        self.fx.publish(doc)
        checked = self.fx.run('check')
        self.assertFalse(checked['can_install'], checked)
        self.assertEqual(checked['why'], 'split_preflight')
        started = self.fx.run('start')
        self.assertFalse(started['ok'])
        self.assertEqual(started['error'], 'split_preflight')
        self.assertEqual(self.fx.mutations(), [])

    def test_older_installed_set_updates_when_target_adds_new_modules(self):
        doc = self.fx.metadata(modules=ALL_MODULES)
        for key in NEW_MODULES:
            doc['sets'][V19].pop(key)
        self.fx.publish(doc)
        checked = self.fx.run('check')
        self.assertTrue(checked['can_install'], checked)
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['ok'], finished)
        installed = self.fx.installed()
        self.assertEqual(installed[CORE], V20)
        for _, (pkg, _) in MODULES.items():
            self.assertEqual(installed[pkg], V20)
        for _, (pkg, _) in NEW_MODULES.items():
            self.assertNotIn(pkg, installed)
        self.assertEqual(len(self.fx.mutations()), len(MODULES) + 1)

    def test_new_module_update_rolls_back_whole_set_on_failure(self):
        installed = {CORE: V19, 'easywrt-wifi': V19, 'easywrt-addon-storage': V19,
                     'easywrt-addon-cloud': V19, 'easywrt-addon-traffic': V19,
                     'easywrt-addon-chanai': V19}
        self.fx.state.write_text(json.dumps(installed))
        self.fx.publish(self.fx.metadata(modules=ALL_MODULES))
        checked = self.fx.run('check')
        self.assertEqual(checked['why'], None)
        self.assertTrue(checked['can_install'])
        self.fx.set_control({'fail': {'pkg': 'easywrt-addon-storage', 'ver': V20}})
        started = self.fx.run('start')
        self.assertTrue(started['ok'], started)
        finished = self.fx.run('run', started['job']['id'])
        self.assertTrue(finished['job']['done'], finished)
        self.assertFalse(finished['job']['ok'])
        self.assertEqual(finished['job']['error'], 'install')
        self.assertTrue(finished['job']['rolled_back'], finished)
        self.assertEqual(self.fx.installed(), installed)
        self.assertFalse((self.fx.recovery / 'split.json').exists())
        self.assertFalse(self.fx.lock.exists())

    def test_target_dependency_is_checked_after_source_traversal(self):
        installed = {CORE: V19, 'easywrt-wifi': V19}
        self.fx.state.write_text(json.dumps(installed))
        doc = self.fx.metadata(modules=ALL_MODULES)
        doc['sets'][V20]['wifi']['depends'] = [CORE, 'easywrt-addon-traffic']
        self.fx.publish(doc)
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('Missing dependency: easywrt-addon-traffic', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed(), installed)

    def test_installed_new_module_blocks_target_set_without_it(self):
        installed = {CORE: V19, 'easywrt-wifi': V19, 'easywrt-addon-traffic': V19}
        self.fx.state.write_text(json.dumps(installed))
        self.fx.publish(self.fx.metadata(modules=MODULES))
        job_id = self.fx.write_job()
        finished = self.fx.run('run', job_id)
        self.assertEqual(finished['job']['error'], 'preflight')
        self.assertIn('easywrt-addon-traffic', finished['job']['reason'])
        self.assertEqual(self.fx.mutations(), [])
        self.assertEqual(self.fx.installed(), installed)


class ReleaseSplitMetadataTest(unittest.TestCase):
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

    def test_r24_transition_feed_only_names_packages_the_old_updater_knows(self):
        import runpy
        release = runpy.run_path(str(ROOT / 'packaging/release-update.py'))
        old, new = '1.1.0-r24', '1.1.0-r26'
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            changelog = base / 'CHANGELOG.md'
            changelog.write_text(f'## {new}\n')
            for version in (old, new):
                for pkg in [CORE, *(pkg for pkg, _ in ALL_MODULES.values())]:
                    if version == old and pkg in ('easywrt-addon-analytics', 'easywrt-addon-vpn', 'easywrt-addon-multiwan', 'easywrt-addon-notify', 'easywrt-addon-parental', 'easywrt-addon-admins'):
                        continue
                    for kind in ('apk', 'ipk'):
                        write_pkg(base / pkg_name(pkg, version, kind), pkg, version)
            args = (new, base / pkg_name(CORE, new, 'apk'), base / pkg_name(CORE, new, 'ipk'), changelog)
            previous = base / 'update.json'
            previous.write_text(json.dumps({'schema': 1, 'releases': {'1.1.0-r19': {}}}))
            feed = release['build_metadata'](*args, existing=previous, rollbacks=[old], packages_dir=base,
                                             sets=[(old, base), (new, base)])
            self.assertEqual(set(feed['releases']), {old, new})
            for version in (old, new):
                self.assertEqual(set(feed['sets'][version]), set(ALL_MODULES) - {'analytics', 'vpn', 'multiwan', 'notify', 'parental', 'admins'})
            full = release['build_metadata'](*args, sets=[(new, base)])
            self.assertIn('analytics', full['sets'][new])
            for key in release['R28_MODULES']:
                self.assertNotIn(key, full['sets'][new])

    def test_feed_names_r28_modules_only_when_every_listed_updater_knows_it(self):
        import runpy
        release = runpy.run_path(str(ROOT / 'packaging/release-update.py'))
        old, first, later = '1.1.0-r27', '1.1.0-r28', '1.1.0-r29'
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            changelog = base / 'CHANGELOG.md'
            changelog.write_text(f'## {later}\n')
            for version in (old, first, later):
                for pkg in [CORE, *(pkg for pkg, _ in ALL_MODULES.values())]:
                    # Match the published r27/r28 archives: no parental controls or admins.
                    if version in (old, first) and pkg in ('easywrt-addon-parental', 'easywrt-addon-admins'):
                        continue
                    if version == old and pkg in ('easywrt-addon-vpn', 'easywrt-addon-multiwan', 'easywrt-addon-notify'):
                        continue
                    for kind in ('apk', 'ipk'):
                        write_pkg(base / pkg_name(pkg, version, kind), pkg, version)
            args = (later, base / pkg_name(CORE, later, 'apk'), base / pkg_name(CORE, later, 'ipk'), changelog)
            for previous, r28_listed, r29_listed in ((old, False, False), (first, True, False)):
                feed = release['build_metadata'](*args, rollbacks=[previous], packages_dir=base,
                                                 sets=[(previous, base), (later, base)])
                for version in (previous, later):
                    for key in release['R28_MODULES']:
                        self.assertEqual(key in feed['sets'][version], r28_listed, (previous, version))
                    for key in release['R29_MODULES']:
                        self.assertEqual(key in feed['sets'][version], r29_listed, (previous, version))
            # Published r28 rollback sets stay valid without Admins or Parental Controls.
            r28_set = release['split_set'](first, base)
            self.assertNotIn('admins', r28_set)
            self.assertNotIn('parental', r28_set)
            self.assertTrue(set(release['R28_MODULES']).issubset(r28_set))
            # Once pre-r29 entries age past the 8-release window, new modules are restored.
            existing = base / 'existing.json'
            old_releases = {f'1.1.0-r{n}': {} for n in range(27, 36)}
            old_sets = {v: {} for v in old_releases}
            for v in list(old_releases)[1:]:
                if version_key(v) < version_key(release['R29_SINCE']):
                    continue
                for kind in ('apk', 'ipk'):
                    for key in release['R28_MODULES'] + release['R29_MODULES']:
                        pkg = ALL_MODULES[key][0]
                        write_pkg(base / pkg_name(pkg, v, kind), pkg, v)
            existing.write_text(json.dumps({'schema': 1, 'releases': old_releases, 'sets': old_sets}))
            r36 = '1.1.0-r36'
            changelog.write_text(f'## {r36}\n')
            for pkg in [CORE, *(pkg for pkg, _ in ALL_MODULES.values())]:
                for kind in ('apk', 'ipk'):
                    write_pkg(base / pkg_name(pkg, r36, kind), pkg, r36)
            pruned = release['build_metadata'](
                r36, base / pkg_name(CORE, r36, 'apk'), base / pkg_name(CORE, r36, 'ipk'),
                changelog, existing=existing, sets=[(r36, base)])
            self.assertNotIn('1.1.0-r27', pruned['sets'])
            for v, entry in pruned['sets'].items():
                for key in release['R28_MODULES']:
                    self.assertEqual(entry[key]['version'], v)
                if version_key(v) >= version_key(release['R29_SINCE']):
                    for key in release['R29_MODULES']:
                        self.assertEqual(entry[key]['version'], v)
                else:
                    for key in release['R29_MODULES']:
                        self.assertNotIn(key, entry)

    def test_published_r28_fixture_omits_new_r29_modules(self):
        import runpy
        release = runpy.run_path(str(ROOT / 'packaging/release-update.py'))
        old, new = '1.1.0-r27', '1.1.0-r28'
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            changelog = base / 'CHANGELOG.md'
            changelog.write_text(f'## {new}\n')
            for version in (old, new):
                for pkg in [CORE, *(pkg for pkg, _ in ALL_MODULES.values())]:
                    if pkg in ('easywrt-addon-parental', 'easywrt-addon-admins'):
                        continue
                    if version == old and pkg in ('easywrt-addon-vpn', 'easywrt-addon-multiwan', 'easywrt-addon-notify'):
                        continue
                    for kind in ('apk', 'ipk'):
                        write_pkg(base / pkg_name(pkg, version, kind), pkg, version)
            args = (new, base / pkg_name(CORE, new, 'apk'), base / pkg_name(CORE, new, 'ipk'), changelog)
            feed = release['build_metadata'](*args, rollbacks=[old], packages_dir=base,
                                             sets=[(old, base), (new, base)])
            for version in (old, new):
                self.assertEqual(set(feed['sets'][version]),
                                 set(ALL_MODULES) - {'parental', 'admins', 'vpn', 'multiwan', 'notify'})
            full = release['build_metadata'](*args, sets=[(new, base)])
            self.assertEqual(set(full['sets'][new]), set(ALL_MODULES) - {'parental', 'admins'})

    def test_release_tool_adds_and_preserves_split_sets(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            usign = self.fake_usign(base)
            key = base / 'update.key'
            pub = base / 'update.pub'
            key.write_text('k')
            pub.write_text('p')
            changelog = base / 'CHANGELOG.md'
            changelog.write_text('## [1.1.0-r20](https://x) — 2026-12-22\n\n- Next.\n\n'
                                 '## [1.1.0-r19](https://x) — 2026-12-22\n\n- Base.\n')
            pkgdir = base / 'packages'
            pkgdir.mkdir()
            for version in (V19, V20):
                folder = base / f'split-{version}'
                folder.mkdir()
                for kind in ('apk', 'ipk'):
                    for key_id, (pkg, _) in ALL_MODULES.items():
                        if version == V19 and key_id in ('analytics', 'vpn', 'multiwan', 'notify', 'parental', 'admins'):
                            continue
                        write_pkg(folder / pkg_name(pkg, version, kind), pkg, version)
                write_pkg(pkgdir / pkg_name(CORE, version, 'apk'), CORE, version)
                write_pkg(pkgdir / pkg_name(CORE, version, 'ipk'), CORE, version)
            core20_apk = pkgdir / pkg_name(CORE, V20, 'apk')
            core20_ipk = pkgdir / pkg_name(CORE, V20, 'ipk')
            cmd = ['python3', str(ROOT / 'packaging/release-update.py'),
                   '--version', V20, '--apk', str(core20_apk), '--ipk', str(core20_ipk),
                   '--rollback-version', V19, '--packages-dir', str(pkgdir),
                   '--changelog', str(changelog), '--key', str(key),
                   '--public-key', str(pub), '--usign', str(usign),
                   '--set', f'{V19}={base / ("split-" + V19)}',
                   '--set', f'{V20}={base / ("split-" + V20)}']
            subprocess.run(cmd, check=True, capture_output=True, text=True)
            doc = json.loads((pkgdir / 'update.json').read_text())
            self.assertEqual(set(doc['sets']), {V19, V20})
            self.assertNotIn('analytics', doc['sets'][V19])
            wifi = doc['sets'][V20]['wifi']
            self.assertEqual(wifi['package'], 'easywrt-wifi')
            self.assertEqual(wifi['version'], V20)
            self.assertEqual(wifi['ipk']['arch'], 'all')
            self.assertEqual(wifi['ipk']['file'], pkg_name('easywrt-wifi', V20, 'ipk'))
            self.assertEqual(wifi['ipk']['sha256'],
                             hashlib.sha256((base / f'split-{V20}' /
                                             pkg_name('easywrt-wifi', V20, 'ipk')).read_bytes()).hexdigest())
            self.assertEqual(set(doc['sets'][V20]), set(ALL_MODULES) - {'vpn', 'multiwan', 'notify', 'parental', 'admins'})
            self.assertEqual(doc['sets'][V20]['chanai']['depends'], [CORE, 'easywrt-wifi'])
            self.assertEqual(doc['sets'][V20]['cloud']['depends'], [CORE, 'easywrt-addon-storage'])
            # A later release without new split artifacts preserves prior sets.
            changelog.write_text('## [1.1.0-r21](https://x) — 2026-12-23\n\n- Later.\n\n' + changelog.read_text())
            core21_apk = base / pkg_name(CORE, '1.1.0-r21', 'apk')
            core21_ipk = base / pkg_name(CORE, '1.1.0-r21', 'ipk')
            write_pkg(core21_apk, CORE, '1.1.0-r21')
            write_pkg(core21_ipk, CORE, '1.1.0-r21')
            subprocess.run(['python3', str(ROOT / 'packaging/release-update.py'),
                            '--version', '1.1.0-r21', '--apk', str(core21_apk),
                            '--ipk', str(core21_ipk), '--packages-dir', str(pkgdir),
                            '--changelog', str(changelog), '--key', str(key),
                            '--public-key', str(pub), '--usign', str(usign)],
                           check=True, capture_output=True, text=True)
            doc = json.loads((pkgdir / 'update.json').read_text())
            self.assertEqual(doc['latest'], '1.1.0-r21')
            self.assertEqual(set(doc['sets']), {V19, V20})
            # Missing split artifact fails before writing signed metadata.
            bad_dir = base / 'bad-split'
            bad_dir.mkdir()
            result = subprocess.run(
                ['python3', str(ROOT / 'packaging/release-update.py'),
                 '--version', '1.1.0-r21', '--apk', str(core21_apk),
                 '--ipk', str(core21_ipk), '--packages-dir', str(pkgdir),
                 '--changelog', str(changelog), '--key', str(key),
                 '--public-key', str(pub), '--usign', str(usign),
                 '--set', f'1.1.0-r21={bad_dir}'],
                capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
