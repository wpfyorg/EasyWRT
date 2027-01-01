"""Host tests for the Smart Queues ownership, review, apply and recovery RPC."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from tests.test_usteer_lifecycle import FAKE_CURSOR

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
SQM = OVERLAY / 'usr/share/ucode/cortex/sqm.uc'
OWNERSHIP = OVERLAY / 'usr/share/ucode/cortex/service_ownership.uc'
RPCD = OVERLAY / 'usr/share/rpcd/ucode/easywrt-sqm.uc'
ACL = OVERLAY / 'usr/share/rpcd/acl.d/easywrt-sqm.json'

BINS = [p / 'ucode' for p in [*sorted((ROOT / '.work').glob('ctest*')), ROOT / '.work/ucode-src/build']
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]
BIN = BINS[-1] if BINS else None


def rewrite(src, mapping):
    ordered = sorted(mapping.items(), key=lambda kv: -len(kv[0]))
    for i, (old, _) in enumerate(ordered):
        src = src.replace(old, f'__EWPATH_{i}__')
    for i, (_, new) in enumerate(ordered):
        src = src.replace(f'__EWPATH_{i}__', new)
    return src


class Fixture:
    def __init__(self, tmp):
        self.root = Path(tmp)
        self.etc = self.root / 'etc'
        self.config = self.etc / 'config'
        self.initd = self.etc / 'init.d'
        self.rcd = self.etc / 'rc.d'
        self.mod = self.root / 'mod'
        for d in (self.config, self.initd, self.rcd, self.mod / 'cortex', self.etc / 'easywrt', self.root / 'var/run'):
            d.mkdir(parents=True, exist_ok=True)
        self.sqm_config = self.config / 'sqm'
        self.network_config = self.config / 'network'
        self.firewall_config = self.config / 'firewall'
        self.sqm_init = self.initd / 'sqm'
        self.autorate_init = self.initd / 'cake-autorate'
        self.autorate_root_dir = self.root / 'root/cake-autorate'
        self.autorate_etc_dir = self.etc / 'cake-autorate'
        self.autorate_lib_dir = self.root / 'usr/lib/cake-autorate'
        self.autorate_run_dir = self.root / 'var/run/cake-autorate'
        self.our_init = self.initd / 'easywrt-cake-autorate'
        self.our_init_running = self.root / 'var/run/our-init-running'
        self.our_conf_dir = self.etc / 'easywrt-cake-autorate'
        self.our_run_dir = self.root / 'var/run/easywrt-cake-autorate'
        self.autorate_config = self.config / 'easywrt-autorate'
        self.job_dir = self.root / 'tmp/easywrt-sqm-jobs'
        self.job_helper = self.root / 'usr/libexec/easywrt-autorate-rpc'
        self.opkg_lock = self.root / 'var/lock/opkg.lock'
        self.apk_lock = self.root / 'lib/apk/db/lock'
        self.job_dir.mkdir(parents=True, exist_ok=True)
        self.job_dir.chmod(0o700)
        self.job_helper.parent.mkdir(parents=True, exist_ok=True)
        self.opkg_lock.parent.mkdir(parents=True, exist_ok=True)
        self.apk_lock.parent.mkdir(parents=True, exist_ok=True)
        self.tc_state = self.root / 'tc-state'
        self.tc_log = self.root / 'tc.log'
        self.init_log = self.root / 'init.log'
        self.fail_tc = self.root / 'fail-tc'
        self.tc = self.root / 'bin/tc'
        self.ubus = self.root / 'bin/ubus'
        self.tc.parent.mkdir(parents=True, exist_ok=True)
        self.write_scripts()
        self.write_job_scripts()
        self.write_network()
        self.write_modules()
        self.harness = self.root / 'harness.uc'
        self.harness.write_text("""'use strict';
import * as sqm from 'cortex.sqm';
import * as job from 'cortex.sqm_job';
const op = ARGV[0];
const args = [];
for (let i = 1; i < length(ARGV); i++) push(args, json(ARGV[i]));
let r;
if (op == 'status') r = sqm.status();
else if (op == 'review') r = sqm.review(args[0], args[1]);
else if (op == 'apply') r = sqm.apply(args[0], args[1]);
else if (op == 'disable') r = sqm.disable(args[0]);
else if (op == 'recover') r = sqm.recover(args[0]);
else if (op == 'launch') r = job.launch_job(args[0], args[1]);
else if (op == 'job') r = job.job_status();
else { print('{"error":"op"}\\n'); exit(1); }
print(sprintf('%J\\n', r));
""")
        self.autorate_harness = self.root / 'harness-autorate.uc'
        self.autorate_harness.write_text("""'use strict';
import * as ar from 'cortex.sqm_autorate';
import * as job from 'cortex.sqm_job';
const op = ARGV[0];
const args = [];
for (let i = 1; i < length(ARGV); i++) push(args, json(ARGV[i]));
let r;
if (op == 'status') r = ar.status();
else if (op == 'review') r = ar.review(args[0], args[1]);
else if (op == 'apply') r = ar.apply(args[0], args[1]);
else if (op == 'disable') r = ar.disable(args[0]);
else if (op == 'recover') r = ar.recover(args[0]);
else if (op == 'launch') r = job.launch_job(args[0], args[1]);
else if (op == 'job') r = job.job_status();
else { print('{"error":"op"}\\n'); exit(1); }
print(sprintf('%J\\n', r));
""")
        self.exe = BIN

    def write_scripts(self):
        self.sqm_init.write_text(f"""#!{sys.executable}
import sys
from pathlib import Path
root = Path({str(self.root)!r})
action = sys.argv[1] if len(sys.argv) > 1 else ''
with open({str(self.init_log)!r}, 'a') as f:
    f.write(action + '\\n')
if action == 'enable':
    Path({str(self.rcd)!r}, 'S95sqm').write_text('')
elif action == 'disable':
    p = Path({str(self.rcd)!r}, 'S95sqm')
    if p.exists(): p.unlink()
elif action == 'restart':
    cfg = Path({str(self.sqm_config)!r})
    text = cfg.read_text() if cfg.exists() else ''
    iface = ''
    enabled = ''
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("option interface '"):
            iface = line.split("'")[1]
        if line.startswith("option enabled '"):
            enabled = line.split("'")[1]
    state = root / 'tc-state'
    if enabled == '1' and iface:
        state.write_text('on ' + iface + ' ifb4' + iface)
    else:
        state.write_text('off')
sys.exit(0)
""")
        self.sqm_init.chmod(0o755)
        self.tc.write_text(f"""#!{sys.executable}
import sys
from pathlib import Path
args = sys.argv[1:]
root = Path({str(self.root)!r})
with open({str(self.tc_log)!r}, 'a') as f:
    f.write(' '.join(args) + '\\n')
state = (root / 'tc-state').read_text().strip().split() if (root / 'tc-state').exists() else []
if (root / 'fail-tc').exists():
    state = []
if 'qdisc' in args:
    dev = args[-1]
    if state and state[0] == 'on' and dev == state[1]:
        print('qdisc cake 8001: root refcnt 2 bandwidth 18Mbit besteffort')
        print('qdisc ingress ffff: parent ffff:fff1 ----------------')
        print('Sent 1234 bytes 10 pkt (dropped 0, overlimits 0 requeues 0)')
    elif state and state[0] == 'on' and dev == state[2]:
        print('qdisc cake 8002: root refcnt 2 bandwidth 90Mbit besteffort')
        print('Sent 100 bytes 1 pkt')
    else:
        print('qdisc noqueue 0: root refcnt 2')
elif 'filter' in args:
    dev = args[args.index('dev') + 1] if 'dev' in args else ''
    if state and state[0] == 'on' and dev == state[1]:
        print('filter protocol all pref 49152 u32 chain 0')
        print('\\taction order 1: mirred (Egress Redirect to device ' + state[2] + ') stolen')
""")
        self.tc.chmod(0o755)

    def write_job_scripts(self):
        exe = str(BIN or 'ucode')
        helper = str(OVERLAY / 'usr/libexec/easywrt-autorate-rpc')
        helper_copy = self.root / 'usr/libexec/easywrt-autorate-rpc.uc'
        helper_copy.write_text(Path(helper).read_text().replace(
            "const BOOT_MARK = '/tmp/easywrt-sqm-boot-settled';",
            f"const BOOT_MARK = {str(self.root / 'boot-settled')!r};"))
        helper = str(helper_copy)
        mod = str(self.mod / '*.uc')
        so = str((BIN.parent / '*.so') if BIN else self.root / '*.so')
        self.job_helper.write_text(f"""#!{sys.executable}
import os, subprocess, sys
sys.exit(subprocess.call([{exe!r}, '-L', {so!r}, '-L', {mod!r}, {helper!r}] + sys.argv[1:]))
""")
        self.job_helper.chmod(0o755)
        self.job_lock_free = self.job_dir.parent / 'job-lock-free'
        self.ubus.write_text(f"""#!{sys.executable}
import fcntl, json, os, subprocess, sys
args = sys.argv[1:]
if len(args) >= 3 and args[0] == 'call' and args[1] == 'service':
    payload = json.loads(args[3]) if len(args) > 3 else {{}}
    if args[2] == 'delete':
        sys.exit(0)
    if args[2] == 'set':
        free = '0'
        if os.path.isdir({str(self.job_dir)!r}):
            fd = os.open({str(self.job_dir)!r}, os.O_RDONLY)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                free = '1'
            except OSError:
                pass
            finally:
                os.close(fd)
        with open({str(self.job_lock_free)!r}, 'w') as f:
            f.write(free)
        for inst in (payload.get('instances') or {{}}).values():
            cmd = inst.get('command') or []
            if cmd:
                subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 start_new_session=True)
        sys.exit(0)
sys.exit(1)
""")
        self.ubus.chmod(0o755)

    def write_our_init(self):
        self.our_init.write_text(f"""#!{sys.executable}
import sys
from pathlib import Path
root = Path({str(self.root)!r})
action = sys.argv[1] if len(sys.argv) > 1 else ''
with open({str(self.init_log)!r}, 'a') as f:
    f.write('easywrt-cake-autorate ' + action + '\\n')
running = Path({str(self.our_init_running)!r})
if action == 'enable':
    Path({str(self.rcd)!r}, 'S97easywrt-cake-autorate').write_text('')
elif action == 'disable':
    p = Path({str(self.rcd)!r}, 'S97easywrt-cake-autorate')
    if p.exists(): p.unlink()
elif action == 'restart':
    running.write_text('1')
    run_dir = Path({str(self.our_run_dir)!r})
    run_dir.mkdir(parents=True, exist_ok=True)
    for f in Path({str(self.our_conf_dir)!r}).glob('config.ew_*.sh'):
        (run_dir / (f.stem[len('config.'):] + '.state')).write_text('running')
elif action == 'stop':
    if running.exists(): running.unlink()
    run_dir = Path({str(self.our_run_dir)!r})
    if run_dir.exists():
        for f in run_dir.glob('*.state'): f.unlink()
elif action == 'running':
    sys.exit(0 if running.exists() else 1)
sys.exit(0)
""")
        self.our_init.chmod(0o755)

    def write_network(self, extra=''):
        self.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n\toption device 'eth0'\n\n"
            "config interface 'wan2'\n\toption proto 'pppoe'\n\toption device 'eth1'\n"
            + extra)
        self.firewall_config.write_text(
            "config defaults\n\toption flow_offloading '0'\n\toption flow_offloading_hw '0'\n"
            "config zone\n\toption name 'wan'\n\tlist network 'wan'\n\tlist network 'wan2'\n\tlist network 'wan3'\n")

    def ownership_paths(self):
        return {
            '/etc/easywrt/service-ownership.json': str(self.etc / 'easywrt/service-ownership.json'),
            '/etc/easywrt/backups': str(self.etc / 'easywrt/backups'),
            '/etc/easywrt/transactions': str(self.etc / 'easywrt/transactions'),
            '/etc/config/': str(self.config) + '/',
            '/etc/adguardhome/': str(self.etc / 'adguardhome') + '/',
            '/etc/easywrt-protection': str(self.etc / 'easywrt-protection'),
            '/etc/init.d/adguardhome': str(self.etc / 'init.d/adguardhome'),
            '/usr/bin/AdGuardHome': str(self.root / 'usr/bin/AdGuardHome'),
            '/etc/init.d/usteer': str(self.etc / 'init.d/usteer'),
            '/usr/sbin/usteer': str(self.root / 'usr/sbin/usteer'),
        }

    def write_modules(self):
        own = rewrite(OWNERSHIP.read_text(), self.ownership_paths())
        (self.mod / 'cortex/service_ownership.uc').write_text(own)
        (self.mod / 'cortex/common.uc').write_text((OVERLAY / 'usr/share/ucode/cortex/common.uc').read_text())
        tx_dir = str(self.etc / 'easywrt/transactions')
        cursor_src = FAKE_CURSOR.replace(
            'function cursor(dir) {',
            'function cursor(dir, savedir) {\n'
            f'\tif (dir == {json.dumps(tx_dir)}) {{\n'
            "\t\tlet st = savedir ? require('fs').lstat(savedir) : null;\n"
            "\t\tif (!savedir || substr(savedir, 0, length(dir) + 1) != dir + '/' || !st ||\n"
            "\t\t    st.type != 'directory' || (st.mode & 0o077)) die('private savedir required');\n"
            '\t}\n')
        mapping = {
            "import { cursor } from 'uci';": cursor_src,
            "const CONFIG_DIR = '/etc/config';": f"const CONFIG_DIR = {str(self.config)!r};",
            "const RPCD_UCI_DIR = '/var/run/rpcd';": f"const RPCD_UCI_DIR = {str(self.root / 'var/run/rpcd')!r};",
            "const SQM_CONFIG = '/etc/config/sqm';": f"const SQM_CONFIG = {str(self.sqm_config)!r};",
            "const NETWORK_CONFIG = '/etc/config/network';": f"const NETWORK_CONFIG = {str(self.network_config)!r};",
            "const FIREWALL_CONFIG = '/etc/config/firewall';": f"const FIREWALL_CONFIG = {str(self.firewall_config)!r};",
            "const SQM_INIT = '/etc/init.d/sqm';": f"const SQM_INIT = {str(self.sqm_init)!r};",
            "const INIT = '/etc/init.d/easywrt-cake-autorate';": f"const INIT = {str(self.our_init)!r};",
            "const RC_DIR = '/etc/rc.d';": f"const RC_DIR = {str(self.rcd)!r};",
            "const AUTORATE_INIT = '/etc/init.d/cake-autorate';": f"const AUTORATE_INIT = {str(self.autorate_init)!r};",
            "const AUTORATE_DIRS = [ '/root/cake-autorate', '/etc/cake-autorate', '/usr/lib/cake-autorate' ];": f"const AUTORATE_DIRS = [ {str(self.autorate_root_dir)!r}, {str(self.autorate_etc_dir)!r}, {str(self.autorate_lib_dir)!r} ];",
            "const AUTORATE_RUN_DIR = '/var/run/cake-autorate';": f"const AUTORATE_RUN_DIR = {str(self.autorate_run_dir)!r};",
            "const TC_PATHS = [ '/sbin/tc', '/usr/sbin/tc', '/usr/bin/tc', '/bin/tc' ];": f"const TC_PATHS = [ {str(self.tc)!r} ];",
            "const BASH_PATHS = [ '/bin/bash', '/usr/bin/bash' ];": f"const BASH_PATHS = [ {str(self.root / 'bin/bash')!r} ];",
            "const FPING_PATHS = [ '/usr/bin/fping', '/sbin/fping', '/bin/fping', '/usr/sbin/fping' ];": f"const FPING_PATHS = [ {str(self.root / 'usr/bin/fping')!r} ];",
            "const SQM_QOS_PATH = '/usr/lib/sqm/piece_of_cake.qos';": f"const SQM_QOS_PATH = {str(self.root / 'usr/lib/sqm/piece_of_cake.qos')!r};",
            "const MODULE_DIRS = '/lib/modules';": f"const MODULE_DIRS = {str(self.root / 'lib/modules')!r};",
            "const JOB_DIR = '/tmp/easywrt-sqm-jobs';": f"const JOB_DIR = {str(self.job_dir)!r};",
            "const JOB_HELPER = '/usr/libexec/easywrt-autorate-rpc';": f"const JOB_HELPER = {str(self.job_helper)!r};",
            "const JOB_UID = 0;": f"const JOB_UID = {os.getuid()};",
        }
        src = rewrite(SQM.read_text(), mapping)
        (self.mod / 'cortex/sqm.uc').write_text(src)
        scan_mapping = {
            "const EXTERNAL_INIT = '/etc/init.d/cake-autorate';": f"const EXTERNAL_INIT = {str(self.autorate_init)!r};",
            "const EXTERNAL_DIRS = [ '/root/cake-autorate', '/etc/cake-autorate', '/usr/lib/cake-autorate' ];": f"const EXTERNAL_DIRS = [ {str(self.autorate_root_dir)!r}, {str(self.autorate_etc_dir)!r}, {str(self.autorate_lib_dir)!r} ];",
            "const EXTERNAL_RUN_DIR = '/var/run/cake-autorate';": f"const EXTERNAL_RUN_DIR = {str(self.autorate_run_dir)!r};",
            "const MANAGED_INIT = '/etc/init.d/easywrt-cake-autorate';": f"const MANAGED_INIT = {str(self.our_init)!r};",
            "const MANAGED_CONF_DIR = '/etc/easywrt-cake-autorate';": f"const MANAGED_CONF_DIR = {str(self.our_conf_dir)!r};",
            "const MANAGED_RUN_DIR = '/var/run/easywrt-cake-autorate';": f"const MANAGED_RUN_DIR = {str(self.our_run_dir)!r};",
            "const RC_DIR = '/etc/rc.d';": f"const RC_DIR = {str(self.rcd)!r};",
        }
        scan = rewrite((OVERLAY / 'usr/share/ucode/cortex/autorate_scan.uc').read_text(), scan_mapping)
        (self.mod / 'cortex/autorate_scan.uc').write_text(scan)
        ar_mapping = dict(mapping)
        ar_mapping.update({
            "const CONFIG_PATH = '/etc/config/easywrt-autorate';": f"const CONFIG_PATH = {str(self.autorate_config)!r};",
            "const INIT = '/etc/init.d/easywrt-cake-autorate';": f"const INIT = {str(self.our_init)!r};",
            "const CONF_DIR = '/etc/easywrt-cake-autorate';": f"const CONF_DIR = {str(self.our_conf_dir)!r};",
            "const RUN_DIR = '/var/run/easywrt-cake-autorate';": f"const RUN_DIR = {str(self.our_run_dir)!r};",
            "const OPKG_LOCK = '/var/lock/opkg.lock';": f"const OPKG_LOCK = {str(self.opkg_lock)!r};",
            "const APK_LOCK = '/lib/apk/db/lock';": f"const APK_LOCK = {str(self.apk_lock)!r};",
        })
        ar_src = rewrite((OVERLAY / 'usr/share/ucode/cortex/sqm_autorate.uc').read_text(), ar_mapping)
        (self.mod / 'cortex/sqm_autorate.uc').write_text(ar_src)
        job_src = rewrite((OVERLAY / 'usr/share/ucode/cortex/sqm_job.uc').read_text(), ar_mapping)
        (self.mod / 'cortex/sqm_job.uc').write_text(job_src)

    def write_autorate_init(self, running=True, enabled=True):
        code = 0 if running else 1
        self.autorate_init.write_text(f"#!{sys.executable}\nimport sys\nsys.exit({code} if (len(sys.argv) > 1 and sys.argv[1] == 'running') else 0)\n")
        self.autorate_init.chmod(0o755)
        rc = self.rcd / 'S99cake-autorate'
        if enabled:
            rc.write_text('')
        elif rc.exists():
            rc.unlink()

    def write_autorate_config(self, instance='primary', content='', where='root'):
        d = { 'root': self.autorate_root_dir, 'etc': self.autorate_etc_dir, 'lib': self.autorate_lib_dir }[where]
        d.mkdir(parents=True, exist_ok=True)
        p = d / f'config.{instance}.sh'
        p.write_text(content)
        return p

    def make_autorate_run_dir(self, instance='primary'):
        d = self.autorate_run_dir / instance
        d.mkdir(parents=True, exist_ok=True)
        return d

    def write_queue(self, sid='ew_wan', iface='eth0', enabled='1', download='90000', upload='18000', extra=''):
        self.sqm_config.write_text(
            f"config queue '{sid}'\n\toption interface '{iface}'\n\toption enabled '{enabled}'\n"
            f"\toption download '{download}'\n\toption upload '{upload}'\n"
            f"\toption qdisc 'cake'\n\toption script 'piece_of_cake.qos'\n{extra}\n")

    def ownership(self):
        p = self.etc / 'easywrt/service-ownership.json'
        return json.loads(p.read_text()) if p.exists() else None

    def env(self):
        env = os.environ.copy()
        env['PATH'] = str(self.root / 'bin') + os.pathsep + env.get('PATH', '')
        return env

    def start(self, op, *args):
        cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'),
               '-L', str(self.mod / '*.uc'), str(self.harness), op]
        cmd += [json.dumps(a) for a in args]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env=self.env())
        return proc

    def settle(self, op, result):
        if not (isinstance(result, dict) and result.get('pending')):
            return result
        import time
        for _ in range(400):
            st = self.run('status' if op != 'status' else op)
            job = st.get('job') or {}
            if job.get('state') in ('done', 'failed'):
                res = job.get('result') or {}
                if isinstance(res, dict) and 'status' not in res:
                    res['status'] = st
                return res
            time.sleep(0.02)
        raise AssertionError(f'{op} job did not finish: {st}')

    def run(self, op, *args):
        proc = self.start(op, *args)
        out, err = proc.communicate(timeout=20)
        if proc.returncode != 0:
            raise AssertionError(f'{op} failed rc={proc.returncode}: {err}\n{out}')
        return self.settle(op, json.loads(out.strip().splitlines()[-1]))

    def start_autorate(self, op, *args):
        cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'),
               '-L', str(self.mod / '*.uc'), str(self.autorate_harness), op]
        cmd += [json.dumps(a) for a in args]
        return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env=self.env())

    def run_autorate(self, op, *args):
        proc = self.start_autorate(op, *args)
        out, err = proc.communicate(timeout=20)
        if proc.returncode != 0:
            raise AssertionError(f'{op} failed rc={proc.returncode}: {err}\n{out}')
        result = json.loads(out.strip().splitlines()[-1])
        if not (isinstance(result, dict) and result.get('pending')):
            return result
        import time
        for _ in range(400):
            st = self.run_autorate('status')
            job = st.get('job') or {}
            if job.get('state') in ('done', 'failed'):
                res = job.get('result') or {}
                if isinstance(res, dict) and 'status' not in res:
                    res['status'] = st
                return res
            time.sleep(0.02)
        raise AssertionError(f'{op} job did not finish: {st}')

    def install_packages(self, skip=()):
        files = {
            'bash': self.root / 'bin/bash',
            'fping': self.root / 'usr/bin/fping',
            'sqm-scripts': self.root / 'usr/lib/sqm/piece_of_cake.qos',
            'kmod-sched-cake': self.root / 'lib/modules/6.6/sch_cake.ko',
        }
        for name, path in files.items():
            if name in skip:
                if path.exists():
                    path.unlink()
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('')
            if name in ('bash', 'fping'):
                path.chmod(0o755)

    def make_owned_sqm(self, wan='wan', download='90000', upload='18000'):
        opts = {'wan': wan, 'download': str(int(download) // 1000),
                'upload': str(int(upload) // 1000)}
        r = self.run('review', 'enable', opts)
        assert r.get('can_apply'), r
        a = self.run('apply', 'enable', dict(opts, base=r['base'], confirm=True))
        assert a.get('ok'), a
        return a

    def network_iface(self, wan):
        text = self.network_config.read_text()
        lines = text.splitlines()
        in_block = False
        for line in lines:
            t = line.strip()
            if t.startswith('config interface'):
                in_block = (f"'{wan}'" in t)
            elif in_block and t.startswith("option device '"):
                return t.split("'")[1]
        return 'eth0'


@unittest.skipUnless(BIN, 'requires local ucode with fs.so')
class SqmRpcTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name)

    def test_acl_and_rpcd_are_narrow(self):
        acl = json.loads(ACL.read_text())['easywrt-sqm']
        self.assertEqual(acl['read']['ubus']['easywrt.sqm'], ['status'])
        self.assertEqual(acl['read']['uci'], ['sqm'])
        self.assertEqual(acl['write']['uci'], ['sqm'])
        self.assertEqual(acl['write']['ubus']['easywrt.sqm'],
                         ['review', 'apply', 'disable', 'recover'])
        src = RPCD.read_text()
        for fn in ('status', 'review', 'apply', 'disable', 'recover'):
            self.assertIn(fn, src)

    def test_status_says_when_the_package_was_removed_but_settings_stayed(self):
        self.assertTrue(self.fx.run('status')['installed'])
        (self.fx.config / 'sqm').touch()
        self.fx.sqm_init.unlink()
        st = self.fx.run('status')
        self.assertTrue(st['available'])
        self.assertFalse(st['installed'])

    def test_enable_decimal_rates_ownership_live_and_recover(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '0.5', 'upload': '0.25'})
        self.assertTrue(r['can_apply'], r)
        self.assertEqual(r['after']['download'], '500')
        self.assertEqual(r['after']['upload'], '250')
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '0.5', 'upload': '0.25',
                                            'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertIn("option download '500'", self.fx.sqm_config.read_text())
        self.assertIn("option upload '250'", self.fx.sqm_config.read_text())
        self.assertIn("option qdisc 'cake'", self.fx.sqm_config.read_text())
        self.assertIn("option script 'piece_of_cake.qos'", self.fx.sqm_config.read_text())
        own = self.fx.ownership()['services']['sqm']
        self.assertEqual(own['mode'], 'managed')
        self.assertTrue(own['enabled_by_us'])
        self.assertIn('ew_wan', own['queues'])
        self.assertRegex(own['queues']['ew_wan'], r'^[0-9a-f]{64}$')
        self.assertEqual(self.fx.sqm_config.stat().st_mode & 0o777, 0o600)
        delta = self.fx.etc / 'easywrt/transactions/sqm-uci'
        self.assertEqual(delta.stat().st_mode & 0o777, 0o700)
        st = self.fx.run('status')
        self.assertTrue(st['configured']['owned'])
        self.assertFalse(st['configured']['external'])
        q = st['configured']['queues'][0]
        self.assertTrue(q['owned'])
        self.assertFalse(q['drifted'])
        self.assertTrue(q['observed']['live'])
        self.assertTrue(q['observed']['traffic'])
        self.assertTrue(st['recoverable'])

        # update keeps the same section and snapshots the prior state
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '90.5', 'upload': '18.25'})
        self.assertTrue(r2['can_apply'], r2)
        self.assertEqual(r2['before']['download'], '500')
        a2 = self.fx.run('apply', 'update', {'wan': 'wan', 'download': '90.5', 'upload': '18.25',
                                             'base': r2['base'], 'confirm': True})
        self.assertTrue(a2['ok'], a2)
        self.assertIn("option download '90500'", self.fx.sqm_config.read_text())

        # recovery restores the snapshot and previous ownership only when unchanged
        rec = self.fx.run('recover', {'confirm': True})
        self.assertTrue(rec['ok'], rec)
        self.assertIn("option download '500'", self.fx.sqm_config.read_text())
        self.assertEqual(self.fx.run('status')['configured']['queues'][0]['download'], '500')

    def test_first_enable_recover_removes_new_config(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18',
                                            'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertTrue(self.fx.sqm_config.exists())
        rec = self.fx.run('recover', {'confirm': True})
        self.assertTrue(rec['ok'], rec)
        self.assertFalse(self.fx.sqm_config.exists())
        self.assertFalse(self.fx.run('status')['configured']['owned'])

    def test_external_queue_is_read_only_and_never_written(self):
        self.fx.write_queue(sid='wanq', iface='eth0', enabled='1')
        before = self.fx.sqm_config.read_text()
        st = self.fx.run('status')
        self.assertTrue(st['configured']['external'])
        self.assertFalse(st['configured']['owned'])
        for action, opts in [
            ('enable', {'wan': 'wan', 'download': '90', 'upload': '18'}),
            ('update', {'wan': 'wan', 'download': '80', 'upload': '15'}),
            ('disable', {'wan': 'wan'}),
        ]:
            r = self.fx.run('review', action, opts)
            self.assertFalse(r['can_apply'], r)
            a = self.fx.run('apply', action, dict(opts, confirm=True))
            self.assertFalse(a['ok'], a)
        self.assertEqual(self.fx.sqm_config.read_text(), before)
        self.assertIsNone(self.fx.ownership())

    def test_duplicate_interface_is_rejected(self):
        self.fx.write_network(extra="\nconfig interface 'wan3'\n\toption proto 'dhcp'\n\toption device 'eth0'\n")
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(r['can_apply'])
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        before = self.fx.sqm_config.read_text()
        r2 = self.fx.run('review', 'enable', {'wan': 'wan3', 'download': '50', 'upload': '10'})
        self.assertFalse(r2['can_apply'])
        self.assertTrue(any('already uses eth0' in b for b in r2['blockers']), r2)
        self.assertEqual(self.fx.sqm_config.read_text(), before)

    def test_staged_rpcd_changes_block_review_and_apply(self):
        opts = {'wan': 'wan', 'download': '90', 'upload': '18'}
        r = self.fx.run('review', 'enable', opts)
        self.assertTrue(r['can_apply'], r)
        session = self.fx.root / 'var/run/rpcd/uci-test'
        session.mkdir(parents=True)
        (session / 'network').write_text("network.wan.proto='pppoe'\n")
        r2 = self.fx.run('review', 'enable', opts)
        self.assertFalse(r2['can_apply'])
        self.assertTrue(any('pending' in b for b in r2['blockers']), r2)
        a = self.fx.run('apply', 'enable', dict(opts, base=r['base'], confirm=True))
        self.assertFalse(a['ok'])
        self.assertFalse(self.fx.sqm_config.exists())

    def test_transaction_preserves_secret_like_queue_ids(self):
        self.fx.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n\toption device 'eth0'\n\n"
            "config interface 'wan2'\n\toption proto 'pppoe'\n\toption device 'eth1'\n\n"
            "config interface 'tokenwan'\n\toption proto 'dhcp'\n\toption device 'eth2'\n")
        self.fx.firewall_config.write_text(
            "config defaults\n\toption flow_offloading '0'\n\toption flow_offloading_hw '0'\n"
            "config zone\n\toption name 'wan'\n\tlist network 'wan'\n"
            "\tlist network 'wan2'\n\tlist network 'tokenwan'\n")
        opts = {'wan': 'tokenwan', 'download': '90', 'upload': '18'}
        r = self.fx.run('review', 'enable', opts)
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run('apply', 'enable', dict(opts, base=r['base'], confirm=True))
        self.assertTrue(a['ok'], a)
        self.assertIn("config queue 'ew_tokenwan'", self.fx.sqm_config.read_text())
        r2 = self.fx.run('review', 'update', {'wan': 'tokenwan', 'download': '80', 'upload': '15'})
        self.assertTrue(r2['can_apply'], r2)
        a2 = self.fx.run('apply', 'update', {'wan': 'tokenwan', 'download': '80', 'upload': '15',
                                             'base': r2['base'], 'confirm': True})
        self.assertTrue(a2['ok'], a2)
        tx = json.loads((self.fx.etc / 'easywrt/transactions/sqm.json').read_text())
        self.assertIn('ew_tokenwan', tx['prev_ownership']['queues'])
        self.assertIn('ew_tokenwan', tx['after_queues'])
        rec = self.fx.run('recover', {'confirm': True})
        self.assertTrue(rec['ok'], rec)
        self.assertEqual(self.fx.run('status')['configured']['queues'][0]['download'], '90000')

    def test_disable_and_verify_rollback(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        d = self.fx.run('review', 'disable', {'wan': 'wan'})
        self.assertTrue(d['can_apply'], d)
        a = self.fx.run('disable', {'wan': 'wan', 'base': d['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertIn("option enabled '0'", self.fx.sqm_config.read_text())
        own = self.fx.ownership()['services']['sqm']
        self.assertFalse(own['enabled_by_us'])
        self.assertIn('ew_wan', own['queues'])
        self.assertFalse(self.fx.run('status')['configured']['queues'][0]['observed']['live'])

        # verification failure restores the previous enabled section
        self.fx.fail_tc.write_text('1')
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '50', 'upload': '10'})
        # currently disabled, so use enable
        r2 = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '50', 'upload': '10'})
        self.assertTrue(r2['can_apply'], r2)
        before_text = self.fx.sqm_config.read_text()
        a2 = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '50', 'upload': '10',
                                             'base': r2['base'], 'confirm': True})
        self.assertFalse(a2['ok'], a2)
        self.assertFalse(a2['partial'])
        self.assertEqual(self.fx.sqm_config.read_text(), before_text)
        self.assertFalse(self.fx.ownership()['services']['sqm']['enabled_by_us'])

    def test_interrupted_change_can_be_recovered_on_both_sides_of_rename(self):
        mod = self.fx.mod / 'cortex/sqm.uc'
        src = mod.read_text()
        for marker, changed in [('tx.after_hash = file_state(path);', False),
                                ('let after_hash = tx.after_hash;', True)]:
            with self.subTest(changed=changed):
                opts = {'wan': 'wan', 'download': '90', 'upload': '18'}
                review = self.fx.run('review', 'enable', opts)
                mod.write_text(src.replace(marker, 'exit(91); ' + marker))
                child = self.fx.start('apply', 'enable', dict(opts, confirm=True, base=review['base']))
                _, err = child.communicate(timeout=20)
                self.assertEqual(child.returncode, 91, err)
                mod.write_text(src)
                self.assertEqual(self.fx.sqm_config.exists(), changed)
                self.assertTrue(self.fx.run('status')['recoverable'])
                self.assertTrue(self.fx.run('recover', {'confirm': True})['ok'])
                self.assertFalse(self.fx.sqm_config.exists())

    def test_retry_restored_queue_after_verification_or_cleanup_failure(self):
        for action, rate in [('enable', '90'), ('update', '75')]:
            opts = {'wan': 'wan', 'download': rate, 'upload': '18'}
            review = self.fx.run('review', action, opts)
            self.assertTrue(self.fx.run('apply', action, dict(opts, confirm=True, base=review['base']))['ok'])
        self.fx.fail_tc.touch()
        self.assertEqual(self.fx.run('recover', {'confirm': True})['error'], 'verify')
        self.fx.fail_tc.unlink()
        self.assertTrue(self.fx.run('status')['recoverable'])
        before = self.fx.sqm_config.read_text()
        self.assertIn("option download '90000'", before)
        self.fx.sqm_config.write_text(before + '# external edit\\n')
        self.assertEqual(self.fx.run('recover', {'confirm': True})['error'], 'drift')
        self.fx.sqm_config.write_text(before)
        mod = self.fx.mod / 'cortex/service_ownership.uc'
        src = mod.read_text()
        marker = 'export function finish_tx(name) {'
        mod.write_text(src.replace(marker, marker + ' return { ok: false };'))
        self.assertEqual(self.fx.run('recover', {'confirm': True})['error'], 'transaction')
        tx = json.loads((self.fx.etc / 'easywrt/transactions/sqm.json').read_text())
        self.assertTrue((self.fx.etc / 'easywrt/backups/sqm' / tx['snapshot']).is_dir())
        mod.write_text(src)
        self.assertTrue(self.fx.run('recover', {'confirm': True})['ok'])
        self.assertFalse(self.fx.run('status')['recoverable'])

    def test_drift_and_recovery_refuse_to_overwrite_external_edits(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        self.fx.write_queue(sid='ew_wan', iface='eth0', enabled='1', download='50', upload='10')
        edited = self.fx.sqm_config.read_text()
        st = self.fx.run('status')
        self.assertTrue(st['configured']['queues'][0]['drifted'])
        self.assertEqual(st['problem'], 'drift')
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '80', 'upload': '15'})
        self.assertFalse(r2['can_apply'])
        rec = self.fx.run('recover', {'confirm': True})
        self.assertFalse(rec['ok'])
        self.assertEqual(rec['error'], 'drift')
        self.assertEqual(self.fx.sqm_config.read_text(), edited)

    def test_confirmation_and_stale_base_are_required(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        no = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base']})
        self.assertFalse(no['ok'])
        self.assertEqual(no['error'], 'confirmation_required')
        self.assertFalse(self.fx.sqm_config.exists())
        stale = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18',
                                                'base': '0' * 64, 'confirm': True})
        self.assertFalse(stale['ok'])
        self.assertEqual(stale['error'], 'stale')
        self.assertFalse(self.fx.sqm_config.exists())

    def test_inactive_example_survives_and_review_binds_rates_and_zone(self):
        self.fx.write_queue(sid='example', enabled='0')
        opts = {'wan': 'wan', 'download': '90', 'upload': '18'}
        reviewed = self.fx.run('review', 'enable', opts)
        self.assertTrue(reviewed['can_apply'], reviewed)
        self.assertEqual(self.fx.run('apply', 'enable', dict(opts, confirm=True))['error'], 'stale')
        args = dict(opts, confirm=True, base=reviewed['base'])
        self.assertEqual(self.fx.run('apply', 'enable', dict(args, upload='20'))['error'], 'stale')
        res = self.fx.run('apply', 'enable', args)
        self.assertTrue(res['ok'], res)
        self.assertIn("config queue 'example'", self.fx.sqm_config.read_text())
        self.assertTrue(res['status']['configured']['queues'][0]['external'])
        self.fx.firewall_config.write_text("config zone\n\toption name 'lan'\n\tlist network 'wan'\n")
        self.assertFalse(self.fx.run('review', 'update', opts)['can_apply'])

    def test_invalid_rates_and_zero_rejected(self):
        for down, up in [('', '18'), ('1.2345', '18'), ('10001', '18'), ('abc', '18'), ('0', '0'), ('-1', '18')]:
            r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': down, 'upload': up})
            self.assertFalse(r['can_apply'], (down, up, r))

    def test_wan_move_updates_owned_interface_only_after_review(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        # change the committed WAN device, as LuCI Apply would
        self.fx.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n\toption device 'eth2'\n\n"
            "config interface 'wan2'\n\toption proto 'pppoe'\n\toption device 'eth1'\n")
        st = self.fx.run('status')
        self.assertEqual(st['configured']['queues'][0]['interface'], 'eth0')
        self.assertEqual(st['configured']['queues'][0]['download'], '90000')
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(r2['can_apply'], r2)
        self.assertEqual(r2['before']['interface'], 'eth0')
        self.assertEqual(r2['after']['interface'], 'eth2')
        a2 = self.fx.run('apply', 'update', {'wan': 'wan', 'download': '90', 'upload': '18',
                                             'base': r2['base'], 'confirm': True})
        self.assertTrue(a2['ok'], a2)
        self.assertIn("option interface 'eth2'", self.fx.sqm_config.read_text())
        self.assertTrue(self.fx.run('status')['configured']['queues'][0]['observed']['live'])

    def test_offload_risk_and_pppoe_interface(self):
        self.fx.firewall_config.write_text(
            "config defaults\n\toption flow_offloading '1'\n\toption flow_offloading_hw '1'\n"
            "config zone\n\toption name 'wan'\n\tlist network 'wan'\n\tlist network 'wan2'\n\tlist network 'wan3'\n")
        r = self.fx.run('review', 'enable', {'wan': 'wan2', 'download': '90', 'upload': '18'})
        self.assertTrue(r['can_apply'], r)
        self.assertTrue(any('offloading' in w for w in r['warnings']))
        self.assertEqual(r['interface'], 'pppoe-wan2')
        a = self.fx.run('apply', 'enable', {'wan': 'wan2', 'download': '90', 'upload': '18',
                                            'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        st = self.fx.run('status')
        self.assertTrue(st['observed']['offload']['risk'])
        self.assertTrue(st['configured']['queues'][0]['observed']['live'])

    def test_autorate_absent_baseline(self):
        self.fx.write_queue(sid='wanq', iface='eth0', enabled='1')
        st = self.fx.run('status')
        self.assertEqual(st['autorate'], {
            'installed': False, 'enabled': False, 'running': False, 'instances': []
        })
        self.assertIsNone(st['configured']['queues'][0]['autorate'])

    def test_autorate_running_detected_and_blocks_all_writes(self):
        self.fx.write_queue(sid='wanq', iface='eth0', enabled='1', download='100000', upload='20000')
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('primary', (
            '# cake-autorate primary config\n'
            '  dl_if="ifb4eth0" # download ifb\n'
            "ul_if='eth0'   # upload wan\n"
            'adjust_dl_shaper_rate=1\n'
            'adjust_ul_shaper_rate="0" # keep upload fixed\n'
            'min_dl_shaper_rate_kbps=025000 # 25 Mbit/s\n'
            'base_dl_shaper_rate_kbps="100000"\n'
            'max_dl_shaper_rate_kbps=260000\n'
            'min_ul_shaper_rate_kbps=8000\n'
            'base_ul_shaper_rate_kbps=20000\n'
            'max_ul_shaper_rate_kbps=65000\n'
        ), where='root')
        # duplicate in /etc/cake-autorate must lose to /root/cake-autorate
        self.fx.write_autorate_config('primary', (
            'dl_if=ifb4eth9\nul_if=eth9\nmin_dl_shaper_rate_kbps=1000\n'
        ), where='etc')
        self.fx.make_autorate_run_dir('primary')
        before_cfg = self.fx.sqm_config.read_text()

        st = self.fx.run('status')
        ar = st['autorate']
        self.assertTrue(ar['installed'])
        self.assertTrue(ar['enabled'])
        self.assertTrue(ar['running'])
        self.assertEqual(len(ar['instances']), 1)
        inst = ar['instances'][0]
        self.assertEqual(inst, {
            'instance': 'primary', 'running': True,
            'dl_if': 'ifb4eth0', 'ul_if': 'eth0',
            'adjust_dl': True, 'adjust_ul': False,
            'min_dl': '25000', 'base_dl': '100000', 'max_dl': '260000',
            'min_ul': '8000', 'base_ul': '20000', 'max_ul': '65000',
        })
        self.assertEqual(st['configured']['queues'][0]['autorate'], inst)

        expected_blocker = (
            'The Smart Queue on eth0 is dynamically managed by cake-autorate (primary). '
            'Manage rate bounds in cake-autorate instead of setting fixed rates here.'
        )
        for action, opts in [
            ('enable', {'wan': 'wan', 'download': '90', 'upload': '18'}),
            ('update', {'wan': 'wan', 'download': '80', 'upload': '15'}),
            ('disable', {'wan': 'wan'}),
        ]:
            r = self.fx.run('review', action, opts)
            self.assertFalse(r['can_apply'], r)
            self.assertIn(expected_blocker, r['blockers'])
            a = self.fx.run('apply', action, dict(opts, confirm=True))
            self.assertFalse(a['ok'], a)
        self.assertEqual(self.fx.sqm_config.read_text(), before_cfg)
        self.assertIsNone(self.fx.ownership())

    def test_autorate_stopped_ignores_stale_run_dir_and_still_blocks(self):
        self.fx.write_autorate_init(running=False, enabled=False)
        self.fx.write_autorate_config('primary', 'dl_if=ifb4eth0\nul_if=eth0\nmin_dl_shaper_rate_kbps=10000\n')
        self.fx.make_autorate_run_dir('primary')
        st = self.fx.run('status')
        self.assertTrue(st['autorate']['installed'])
        self.assertFalse(st['autorate']['enabled'])
        self.assertFalse(st['autorate']['running'])
        self.assertFalse(st['autorate']['instances'][0]['running'])
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertFalse(r['can_apply'], r)
        self.assertTrue(any('cake-autorate (primary)' in b for b in r['blockers']), r)

        # multi-instance when init is running: run-dir selects active instance, empty run-dir falls back to all
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('secondary', 'dl_if=ifb4eth1\nul_if=eth1\n')
        st2 = self.fx.run('status')
        by_name = {i['instance']: i['running'] for i in st2['autorate']['instances']}
        self.assertEqual(by_name, {'primary': True, 'secondary': False})
        shutil.rmtree(self.fx.autorate_run_dir)
        st3 = self.fx.run('status')
        by_name3 = {i['instance']: i['running'] for i in st3['autorate']['instances']}
        self.assertEqual(by_name3, {'primary': True, 'secondary': True})

    def test_autorate_blocks_owned_queue_update_disable_and_recover(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        before_cfg = self.fx.sqm_config.read_text()
        before_own = self.fx.ownership()

        st0 = self.fx.run('status')
        self.assertTrue(st0['recoverable'])
        self.assertEqual(st0['restore_wan'], 'wan')

        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('primary', 'dl_if=ifb4eth0\nul_if=eth0\nmin_dl_shaper_rate_kbps=20000\nmax_dl_shaper_rate_kbps=120000\n')
        st = self.fx.run('status')
        self.assertFalse(st['recoverable'])
        self.assertIsNone(st['restore_wan'])

        for action, opts in [
            ('update', {'wan': 'wan', 'download': '80', 'upload': '15'}),
            ('disable', {'wan': 'wan'}),
        ]:
            rv = self.fx.run('review', action, opts)
            self.assertFalse(rv['can_apply'], rv)
            self.assertTrue(any('The Smart Queue on eth0 is dynamically managed by cake-autorate (primary).' in b for b in rv['blockers']), rv)
            ap = self.fx.run('apply', action, dict(opts, confirm=True))
            self.assertFalse(ap['ok'], ap)
        rec = self.fx.run('recover', {'confirm': True})
        self.assertFalse(rec['ok'], rec)
        self.assertEqual(rec['error'], 'autorate')
        self.assertIn(
            'The Smart Queue on eth0 is dynamically managed by cake-autorate (primary). '
            'Recovery was refused so fixed rates do not overwrite dynamic shaping.',
            rec['blockers'],
        )
        self.assertEqual(self.fx.sqm_config.read_text(), before_cfg)
        self.assertEqual(self.fx.ownership(), before_own)

    def test_autorate_security_hardening_and_unrelated_iface(self):
        marker = self.fx.root / 'pwned'
        self.fx.write_autorate_config('malicious', (
            f'dl_if="$(touch {marker})"\n'
            f'ul_if=`touch {marker}`\n'
            f'min_dl_shaper_rate_kbps=100;touch {marker}\n'
            'base_dl_shaper_rate_kbps="10000" extra\n'
            'max_dl_shaper_rate_kbps=999999999999\n'
            'min_ul_shaper_rate_kbps=000\n'
        ), where='root')
        # symlink must be ignored
        target = self.fx.root / 'real.sh'
        target.write_text('dl_if=ifb4eth0\nul_if=eth0\n')
        (self.fx.autorate_root_dir / 'config.symlinked.sh').symlink_to(target)
        # oversized (>64 KiB) must be ignored
        self.fx.write_autorate_config('oversized', 'dl_if=ifb4eth0\n' + ('# ' + 'x' * 70 + '\n') * 1000)
        # NUL byte file must be ignored
        (self.fx.autorate_root_dir / 'config.nulbyte.sh').write_bytes(b'dl_if=ifb4eth0\x00\nul_if=eth0\n')
        # unrelated interface eth9 must be parsed but must not block wan (eth0)
        self.fx.write_autorate_config('other', 'dl_if=ifb4eth9\nul_if=eth9\nmin_dl_shaper_rate_kbps=10000\nmax_dl_shaper_rate_kbps=50000\n', where='etc')

        st = self.fx.run('status')
        self.assertFalse(marker.exists(), 'config .sh must never be executed')
        by_name = {i['instance']: i for i in st['autorate']['instances']}
        self.assertEqual(set(by_name.keys()), {'malicious', 'other'})
        bad = by_name['malicious']
        self.assertIsNone(bad['dl_if'])
        self.assertIsNone(bad['ul_if'])
        self.assertIsNone(bad['min_dl'])
        self.assertIsNone(bad['base_dl'])
        self.assertIsNone(bad['max_dl'])
        self.assertEqual(bad['min_ul'], '0')
        # wan (eth0) is NOT blocked by eth9 autorate or rejected malicious config
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)

    def test_autorate_usr_lib_config_dir_is_detected(self):
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('libdir', 'dl_if=ifb4eth0\nul_if=eth0\n', where='lib')
        st = self.fx.run('status')
        by_name = { i['instance']: i for i in st['autorate']['instances'] }
        self.assertIn('libdir', by_name)
        self.assertEqual(by_name['libdir']['ul_if'], 'eth0')
        r = self.fx.run('review', 'enable', { 'wan': 'wan', 'download': '90', 'upload': '18' })
        self.assertFalse(r['ok'], r)
        self.assertIn('autorate', r['blockers'][0].lower())

    def test_autorate_export_prefix_and_inverted_bounds(self):
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('exported', (
            'export dl_if=ifb4eth0\n'
            "  export   ul_if='eth0'\n"
            'export min_dl_shaper_rate_kbps=25000\n'
            'export base_dl_shaper_rate_kbps="100000"\n'
            'export max_dl_shaper_rate_kbps=250000\n'
            'export adjust_ul_shaper_rate=0\n'
        ))
        self.fx.write_autorate_config('inverted', (
            'dl_if=ifb4eth1\n'
            'ul_if=eth1\n'
            'min_dl_shaper_rate_kbps=200000\n'
            'base_dl_shaper_rate_kbps=100000\n'
            'max_dl_shaper_rate_kbps=50000\n'
            'min_ul_shaper_rate_kbps=60000\n'
            'base_ul_shaper_rate_kbps=30000\n'
            'max_ul_shaper_rate_kbps=10000\n'
        ))
        st = self.fx.run('status')
        by_name = {i['instance']: i for i in st['autorate']['instances']}
        exp = by_name['exported']
        self.assertEqual(exp['dl_if'], 'ifb4eth0')
        self.assertEqual(exp['ul_if'], 'eth0')
        self.assertEqual(exp['min_dl'], '25000')
        self.assertEqual(exp['base_dl'], '100000')
        self.assertEqual(exp['max_dl'], '250000')
        self.assertFalse(exp['adjust_ul'])

        inv = by_name['inverted']
        self.assertIsNone(inv['min_dl'])
        self.assertIsNone(inv['base_dl'])
        self.assertIsNone(inv['max_dl'])
        self.assertIsNone(inv['min_ul'])
        self.assertIsNone(inv['base_ul'])
        self.assertIsNone(inv['max_ul'])

    def test_autorate_matches_custom_ifb_pppoe_and_vlan(self):
        # 1. Custom observed IFB via tc filter (dl_if only, no ul_if) matches status, review, and recovery
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        self.fx.tc_state.write_text('on eth0 ifb-custom')
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('customifb', 'dl_if=ifb-custom\nmin_dl_shaper_rate_kbps=20000\nmax_dl_shaper_rate_kbps=100000\n')

        st = self.fx.run('status')
        self.assertEqual(st['configured']['queues'][0]['observed']['ifb'], 'ifb-custom')
        self.assertEqual(st['configured']['queues'][0]['autorate']['instance'], 'customifb')
        self.assertFalse(st['recoverable'])
        self.assertIsNone(st['restore_wan'])
        rv = self.fx.run('review', 'update', {'wan': 'wan', 'download': '80', 'upload': '15'})
        self.assertFalse(rv['can_apply'])
        self.assertTrue(any('cake-autorate (customifb)' in b for b in rv['blockers']), rv)
        rec = self.fx.run('recover', {'confirm': True})
        self.assertFalse(rec['ok'])
        self.assertEqual(rec['error'], 'autorate')

        # 2. PPPoE wan2 (pppoe-wan2) and VLAN wan3 (eth0.10)
        self.fx.write_network(extra="\nconfig interface 'wan3'\n\toption proto 'dhcp'\n\toption device 'eth0.10'\n")
        self.fx.write_autorate_config('pppoe', 'dl_if=ifb4pppoe-wan2\nul_if=pppoe-wan2\n')
        self.fx.write_autorate_config('vlan', 'dl_if=ifb4eth0.10\nul_if=eth0.10\n')
        r_ppp = self.fx.run('review', 'enable', {'wan': 'wan2', 'download': '90', 'upload': '18'})
        self.assertFalse(r_ppp['can_apply'])
        self.assertTrue(any('pppoe-wan2' in b and 'cake-autorate (pppoe)' in b for b in r_ppp['blockers']), r_ppp)
        r_vlan = self.fx.run('review', 'enable', {'wan': 'wan3', 'download': '90', 'upload': '18'})
        self.assertFalse(r_vlan['can_apply'])
        self.assertTrue(any('eth0.10' in b and 'cake-autorate (vlan)' in b for b in r_vlan['blockers']), r_vlan)

    def test_autorate_blocks_apply_and_recover_of_other_queue(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        r2 = self.fx.run('review', 'enable', {'wan': 'wan2', 'download': '50', 'upload': '10'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan2', 'download': '50', 'upload': '10', 'base': r2['base'], 'confirm': True})['ok'])
        before_cfg = self.fx.sqm_config.read_text()
        before_own = self.fx.ownership()

        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('primary', 'dl_if=ifb4eth0\nul_if=eth0\nmin_dl_shaper_rate_kbps=20000\nmax_dl_shaper_rate_kbps=120000\n')

        st = self.fx.run('status')
        self.assertFalse(st['recoverable'])
        self.assertIsNone(st['restore_wan'])

        rv = self.fx.run('review', 'update', {'wan': 'wan2', 'download': '60', 'upload': '12'})
        self.assertFalse(rv['can_apply'], rv)
        self.assertTrue(any('Smart Queue on eth0 is dynamically managed by cake-autorate (primary)' in b and 'restarts SQM' in b for b in rv['blockers']), rv)
        ap = self.fx.run('apply', 'update', {'wan': 'wan2', 'download': '60', 'upload': '12', 'base': rv['base'], 'confirm': True})
        self.assertFalse(ap['ok'], ap)
        self.assertEqual(ap['error'], 'blocked')
        rec = self.fx.run('recover', {'confirm': True})
        self.assertFalse(rec['ok'], rec)
        self.assertEqual(rec['error'], 'autorate')
        self.assertTrue(any('eth0' in b and 'primary' in b and 'Recovery restarts SQM' in b for b in rec['blockers']), rec)
        self.assertEqual(self.fx.sqm_config.read_text(), before_cfg)
        self.assertEqual(self.fx.ownership(), before_own)

    def test_stopped_autorate_does_not_lock_other_queues(self):
        for wan, down, up in (('wan', '90', '18'), ('wan2', '50', '10')):
            r = self.fx.run('review', 'enable', {'wan': wan, 'download': down, 'upload': up})
            self.assertTrue(self.fx.run('apply', 'enable', {'wan': wan, 'download': down, 'upload': up, 'base': r['base'], 'confirm': True})['ok'])
        self.fx.write_autorate_config('primary', 'dl_if=ifb4eth0\nul_if=eth0\n')

        self.fx.write_autorate_init(running=True, enabled=True)
        rv = self.fx.run('review', 'update', {'wan': 'wan2', 'download': '60', 'upload': '12'})
        self.assertTrue(any('Stop cake-autorate first' in b for b in rv['blockers']), rv)

        self.fx.write_autorate_init(running=False, enabled=True)
        rv = self.fx.run('review', 'update', {'wan': 'wan2', 'download': '60', 'upload': '12'})
        self.assertTrue(rv['can_apply'], rv)
        ap = self.fx.run('apply', 'update', {'wan': 'wan2', 'download': '60', 'upload': '12', 'base': rv['base'], 'confirm': True})
        self.assertTrue(ap['ok'], ap)
        self.assertTrue(self.fx.run('status')['recoverable'])
        rec = self.fx.run('recover', {'confirm': True})
        self.assertTrue(rec['ok'], rec)
        self.assertFalse(self.fx.run('review', 'update', {'wan': 'wan', 'download': '60', 'upload': '12'})['can_apply'])

    def test_autorate_matches_truncated_ifb_name(self):
        self.fx.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n\toption device 'eth0'\n\n"
            "config interface 'wan_ftth'\n\toption proto 'pppoe'\n\toption device 'eth2'\n")
        self.fx.firewall_config.write_text(
            "config zone\n\toption name 'wan'\n\tlist network 'wan'\n\tlist network 'wan_ftth'\n")
        self.fx.write_queue(sid='wanq', iface='pppoe-wan_ftth', enabled='1')
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config('ftth', 'dl_if=ifb4pppoe-wan_f\nmin_dl_shaper_rate_kbps=20000\nmax_dl_shaper_rate_kbps=120000\n')

        # Without an observed filter, the configured truncated dl_if must still match.
        st = self.fx.run('status')
        self.assertIsNone(st['configured']['queues'][0]['observed']['ifb'])
        self.assertEqual(st['configured']['queues'][0]['autorate']['instance'], 'ftth')
        rv = self.fx.run('review', 'update', {'wan': 'wan_ftth', 'download': '80', 'upload': '15'})
        self.assertFalse(rv['can_apply'], rv)
        self.assertTrue(any('pppoe-wan_ftth' in b and 'cake-autorate (ftth)' in b for b in rv['blockers']), rv)

        # An untruncated config also matches the observed truncated IFB.
        self.fx.tc_state.write_text('on pppoe-wan_ftth ifb4pppoe-wan_f')
        self.fx.write_autorate_config('ftth', 'dl_if=ifb4pppoe-wan_ftth\nmin_dl_shaper_rate_kbps=20000\nmax_dl_shaper_rate_kbps=120000\n')
        st2 = self.fx.run('status')
        self.assertEqual(st2['configured']['queues'][0]['observed']['ifb'], 'ifb4pppoe-wan_f')
        self.assertEqual(st2['configured']['queues'][0]['autorate']['instance'], 'ftth')

    def test_autorate_init_directory_ignored_and_instance_cap(self):
        self.fx.autorate_init.mkdir()
        st = self.fx.run('status')
        self.assertFalse(st['autorate']['installed'])
        self.assertFalse(st['autorate']['running'])

        for i in range(40):
            self.fx.write_autorate_config(f'inst{i:02d}', f'dl_if=ifb4eth{i}\nul_if=eth{i}\n')
        st2 = self.fx.run('status')
        self.assertEqual(len(st2['autorate']['instances']), 32)
        self.assertTrue(st2['autorate']['installed'])
        self.assertFalse(st2['autorate']['running'])

    def test_sqm_reload_reports_autorate_restart_failure(self):
        self.fx.write_our_init()
        (self.fx.rcd / 'S97easywrt-cake-autorate').write_text('')
        self.fx.our_init.write_text(
            f"#!{sys.executable}\nimport sys\n"
            f"open({str(self.fx.init_log)!r}, 'a').write('easywrt-cake-autorate ' + (sys.argv[1] if len(sys.argv) > 1 else '') + '\\n')\n"
            "sys.exit(1 if len(sys.argv) > 1 and sys.argv[1] == 'restart' else 0)\n")
        self.fx.our_init.chmod(0o755)
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '80', 'upload': '15'})
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '80', 'upload': '15',
                                            'base': r['base'], 'confirm': True})
        self.assertFalse(a['ok'], a)
        self.assertEqual(a['error'], 'service')

    def test_linebreak_names_are_rejected(self):
        opts = {'wan': 'wan', 'download': '90', 'upload': '18'}
        valid = self.fx.run('review', 'enable', opts)
        self.assertFalse(any('Choose an existing Internet connection' in b for b in valid['blockers']), valid)
        for bad in ('wan\n', 'wan\r', 'wan\noption enabled 1'):
            r = self.fx.run('review', 'enable', dict(opts, wan=bad))
            self.assertFalse(r['can_apply'], (bad, r))
            self.assertTrue(any('Choose an existing Internet connection' in b for b in r['blockers']), (bad, r))
        self.fx.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n"
            "\toption device 'eth0\rul_if=evil'\n")
        r = self.fx.run('review', 'enable', opts)
        self.assertFalse(r['can_apply'], r)
        self.assertTrue(any('Choose an existing Internet connection' in b for b in r['blockers']), r)

    def test_job_launch_returns_pending_and_runs_validation_in_job(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '80', 'upload': '16'})
        self.assertTrue(r['can_apply'], r)
        proc = self.fx.start('launch', 'sqm-apply',
                             {'action': 'enable', 'options': {'wan': 'wan', 'download': '80',
                                                              'upload': '16'}})
        out, err = proc.communicate(timeout=20)
        self.assertEqual(proc.returncode, 0, err)
        raw = json.loads(out.strip().splitlines()[-1])
        self.assertTrue(raw.get('ok'), raw)
        self.assertTrue(raw.get('pending'), raw)
        self.assertEqual(self.fx.job_lock_free.read_text(), '1')
        job = raw['job']
        self.assertRegex(job['id'], r'^j\d+-\d+-')
        self.assertEqual(job['op'], 'sqm-apply')
        self.assertEqual(job['service'], 'sqm')
        self.assertEqual(job['action'], 'enable')
        import time
        st = {}
        for _ in range(300):
            st = self.fx.run('status')
            if st.get('job') and st['job']['id'] == job['id'] and st['job']['done']:
                break
            time.sleep(0.02)
        else:
            self.fail(f'job did not finish: {st}')
        self.assertFalse(st['busy'])
        done = st['job']
        self.assertEqual(done['state'], 'failed')
        self.assertTrue(done['done'])
        self.assertIs(done['ok'], False)
        self.assertEqual(done['error'], 'confirmation_required')
        self.assertEqual(done['phase'], 'finished')
        self.assertIsNotNone(done['t1'])
        self.assertEqual(done['result']['error'], 'confirmation_required')
        self.assertNotIn('status', done['result'])
        self.assertNotIn('job', done['result'])
        self.assertFalse(self.fx.sqm_config.exists())

    def test_job_busy_reports_current_job_and_dead_runner_is_stopped(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '80', 'upload': '16'})
        self.assertTrue(r['can_apply'], r)
        text = self.fx.sqm_init.read_text()
        self.assertIn('sys.exit(0)', text)
        self.fx.sqm_init.write_text(text.replace('sys.exit(0)', 'import time as _t; _t.sleep(1); sys.exit(0)'))
        proc = self.fx.start('launch', 'sqm-apply',
                             {'action': 'enable', 'options': {'wan': 'wan', 'download': '80',
                                                              'upload': '16', 'base': r['base'],
                                                              'confirm': True}})
        out, err = proc.communicate(timeout=20)
        self.assertEqual(proc.returncode, 0, err)
        first = json.loads(out.strip().splitlines()[-1])
        self.assertTrue(first.get('pending'), first)
        import time
        for _ in range(200):
            if self.fx.run('job').get('busy'):
                break
            time.sleep(0.02)
        else:
            self.fail('first job did not become busy')
        second = self.fx.run('launch', 'sqm-disable', {'options': {}})
        self.assertFalse(second.get('ok'), second)
        self.assertEqual(second.get('error'), 'busy')
        self.assertTrue(second.get('reason'))
        self.assertTrue(second.get('blockers'))
        self.assertEqual(second['job']['id'], first['job']['id'])
        for _ in range(300):
            st = self.fx.run('status')
            if st.get('job') and st['job']['id'] == first['job']['id'] and st['job']['done']:
                break
            time.sleep(0.02)
        else:
            self.fail('first job did not finish')
        self.assertTrue(st['job']['ok'], st['job'])

        job = {'id': 'j1-1-dead', 'op': 'sqm-disable', 'service': 'sqm', 'action': None,
               'options': {}, 'state': 'running', 'phase': 'running', 'pid': 999999,
               't0': int(time.time()), 't1': None, 'result': None}
        path = self.fx.job_dir / 'job.json'
        path.write_text(json.dumps(job))
        path.chmod(0o600)
        st = self.fx.run('status')
        self.assertFalse(st['busy'])
        self.assertEqual(st['job']['id'], 'j1-1-dead')
        self.assertEqual(st['job']['state'], 'failed')
        self.assertTrue(st['job']['done'])
        self.assertIs(st['job']['ok'], False)
        self.assertEqual(st['job']['error'], 'stopped')
        self.assertTrue(st['job']['reason'])

    def test_reused_pid_with_other_start_time_is_not_a_running_job(self):
        import os
        import time
        start = None
        try:
            with open('/proc/self/stat') as f:
                start = int(f.read().rsplit(') ', 1)[1].split()[19])
        except OSError:
            pass
        self.fx.job_dir.mkdir(exist_ok=True)
        job = {'id': 'j1-1-reused', 'op': 'sqm-disable', 'service': 'sqm', 'action': None,
               'options': {}, 'state': 'running', 'phase': 'running', 'pid': os.getpid(),
               'starttime': (start or 0) + 12345,
               't0': int(time.time()), 't1': None, 'result': None}
        path = self.fx.job_dir / 'job.json'
        path.write_text(json.dumps(job))
        path.chmod(0o600)
        st = self.fx.run('status')
        self.assertFalse(st['busy'], st)
        self.assertEqual(st['job']['state'], 'failed')
        self.assertEqual(st['job']['error'], 'stopped')
        if start is not None:
            job['starttime'] = start
            path.write_text(json.dumps(job))
            st = self.fx.run('status')
            self.assertTrue(st['busy'], st)
        del job['starttime']
        path.write_text(json.dumps(job))
        st = self.fx.run('status')
        self.assertTrue(st['busy'], 'legacy job without start time must still use the pid')

    def test_persistent_package_lock_file_does_not_block_jobs(self):
        import fcntl
        import time
        self.fx.apk_lock.touch()
        proc = self.fx.start('launch', 'sqm-disable', {'options': {}})
        out, err = proc.communicate(timeout=20)
        self.assertEqual(proc.returncode, 0, err)
        raw = json.loads(out.strip().splitlines()[-1])
        self.assertTrue(raw.get('ok'), raw)
        self.assertTrue(raw.get('pending'), raw)
        job_id = raw['job']['id']
        for _ in range(300):
            st = self.fx.run('status')
            if st.get('job') and st['job']['id'] == job_id and st['job']['done']:
                break
            time.sleep(0.02)
        else:
            self.fail('job did not finish')

        with open(self.fx.apk_lock, 'r+') as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            proc = self.fx.start('launch', 'sqm-disable', {'options': {}})
            out, err = proc.communicate(timeout=20)
            self.assertEqual(proc.returncode, 0, err)
            busy = json.loads(out.strip().splitlines()[-1])
            self.assertFalse(busy.get('ok'), busy)
            self.assertEqual(busy.get('error'), 'busy')
            self.assertIn('package operation', busy.get('reason', ''))

    def test_job_status_does_not_reap_while_job_lock_is_held(self):
        import fcntl
        import os
        import time
        self.fx.job_dir.mkdir(mode=0o700, exist_ok=True)
        job = {'id': 'j1-1-stale', 'op': 'sqm-disable', 'service': 'sqm', 'action': None,
               'options': {}, 'state': 'starting', 'phase': 'starting', 'pid': 0,
               't0': int(time.time()) - 20, 't1': None, 'result': None}
        path = self.fx.job_dir / 'job.json'
        path.write_text(json.dumps(job))
        path.chmod(0o600)
        fd = os.open(self.fx.job_dir, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            st = self.fx.run('job')
            self.assertFalse(st['busy'])
            self.assertEqual(st['job']['state'], 'failed')
            self.assertEqual(st['job']['error'], 'stopped')
            self.assertEqual(json.loads(path.read_text())['state'], 'starting')
        finally:
            os.close(fd)
        st = self.fx.run('job')
        self.assertEqual(st['job']['state'], 'failed')
        self.assertEqual(json.loads(path.read_text())['state'], 'failed')

    def test_job_helper_claims_only_matching_job_and_noop_exits_clean(self):
        import subprocess
        import time
        helper = str(self.fx.job_helper)
        p = subprocess.run([helper, '__job'], capture_output=True, text=True, timeout=20)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertFalse((self.fx.job_dir / 'job.json').exists())
        job = {'id': 'job-x', 'op': 'sqm-disable', 'service': 'sqm', 'action': None,
               'options': {}, 'state': 'starting', 'phase': 'starting', 'pid': 0,
               't0': int(time.time()), 't1': None, 'result': None}
        path = self.fx.job_dir / 'job.json'
        path.write_text(json.dumps(job))
        path.chmod(0o600)
        p = subprocess.run([helper, '__job', 'other'], capture_output=True, text=True, timeout=20)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(json.loads(path.read_text())['state'], 'starting')
        p = subprocess.run([helper, '__job', 'job-x'], capture_output=True, text=True, timeout=20)
        self.assertEqual(p.returncode, 0, p.stderr)
        done = json.loads(path.read_text())
        self.assertEqual(done['id'], 'job-x')
        self.assertEqual(done['state'], 'failed')
        self.assertEqual(done['result']['error'], 'confirmation_required')


    def test_job_lock_is_not_inherited_by_spawned_children(self):
        import contextlib
        import fcntl
        import os
        import signal
        import time
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(r['can_apply'], r)

        def lock_free():
            fd = os.open(self.fx.config, os.O_RDONLY)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                fcntl.flock(fd, fcntl.LOCK_UN)
                return True
            except OSError:
                return False
            finally:
                os.close(fd)

        self.assertTrue(lock_free(), 'config directory locked before the job')
        marker = self.fx.root / 'restart-child.pid'
        self.fx.sqm_init.write_text(
            f"#!{sys.executable}\nimport subprocess, sys\n"
            f"p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], close_fds=False)\n"
            f"open({str(marker)!r}, 'w').write(str(p.pid))\n"
            "sys.exit(0)\n")
        self.fx.sqm_init.chmod(0o755)
        proc = self.fx.start('launch', 'sqm-apply',
                             {'action': 'enable', 'options': {'wan': 'wan', 'download': '90',
                                                              'upload': '18', 'base': r['base'],
                                                              'confirm': True}})
        out, err = proc.communicate(timeout=20)
        self.assertEqual(proc.returncode, 0, err)
        first = json.loads(out.strip().splitlines()[-1])
        self.assertTrue(first.get('pending'), first)
        for _ in range(300):
            if marker.exists():
                break
            time.sleep(0.02)
        else:
            self.fail('service restart child did not start')
        child = int(marker.read_text())
        try:
            for _ in range(300):
                st = self.fx.run('job')
                if st.get('job') and st['job'].get('done'):
                    break
                time.sleep(0.02)
            else:
                self.fail('job did not finish')
            self.assertTrue(lock_free(), 'config directory stayed locked by the child')
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.kill(child, signal.SIGKILL)

    def test_job_claim_and_finish_retry_while_lock_is_held(self):
        import fcntl
        import os
        import subprocess
        import time
        self.fx.job_dir.mkdir(mode=0o700, exist_ok=True)
        job = {'id': 'j1-1-wait', 'op': 'sqm-apply', 'service': 'sqm', 'action': 'enable',
               'options': {}, 'state': 'starting', 'phase': 'starting', 'pid': 0,
               't0': int(time.time()), 't1': None, 'result': None}
        path = self.fx.job_dir / 'job.json'
        path.write_text(json.dumps(job))
        path.chmod(0o600)
        fd = os.open(self.fx.job_dir, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            proc = subprocess.Popen([str(self.fx.job_helper), '__job', 'j1-1-wait'],
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                    env=self.fx.env())
            time.sleep(0.3)
            self.assertIsNone(proc.poll(), 'helper exited while job lock was held')
            os.close(fd)
            fd = None
            out, err = proc.communicate(timeout=20)
            self.assertEqual(proc.returncode, 0, err + out)
        finally:
            if fd is not None:
                os.close(fd)
        done = json.loads(path.read_text())
        self.assertEqual(done['id'], 'j1-1-wait')
        self.assertIn(done['state'], ('done', 'failed'), done)
        self.assertIsNotNone(done['t1'])
        self.assertEqual(done['result']['error'], 'confirmation_required')

    def test_job_dir_owner_and_file_mode_are_enforced(self):
        import os
        self.fx.job_dir.mkdir(mode=0o700, exist_ok=True)
        self.fx.job_dir.chmod(0o755)
        r = self.fx.run('launch', 'sqm-disable', {'options': {}})
        self.assertFalse(r.get('ok'), r)
        self.assertEqual(r.get('error'), 'jobdir')
        self.fx.job_dir.chmod(0o700)
        mod = self.fx.mod / 'cortex/sqm_job.uc'
        src = mod.read_text()
        mod.write_text(src.replace(f'const JOB_UID = {os.getuid()};',
                                   f'const JOB_UID = {os.getuid() + 1};'))
        r = self.fx.run('launch', 'sqm-disable', {'options': {}})
        self.assertFalse(r.get('ok'), r)
        self.assertEqual(r.get('error'), 'jobdir')
        mod.write_text(src)
        job = {'id': 'j1-1-mode', 'op': 'sqm-disable', 'service': 'sqm', 'action': None,
               'options': {}, 'state': 'failed', 'phase': 'finished', 'pid': 0,
               't0': int(os.stat(self.fx.job_dir).st_mtime), 't1': 0, 'result': {'ok': False, 'error': 'x'}}
        path = self.fx.job_dir / 'job.json'
        path.write_text(json.dumps(job))
        path.chmod(0o644)
        st = self.fx.run('job')
        self.assertIsNone(st.get('job'), st)


    def test_boot_recovery_marks_success_only_after_it_worked(self):
        import subprocess
        txdir = self.fx.etc / 'easywrt/transactions'
        txdir.mkdir(parents=True, exist_ok=True)
        txdir.chmod(0o700)
        tx = txdir / 'sqm.json'
        tx.write_text(json.dumps({'state': 'failed', 'action': 'disable'}))
        tx.chmod(0o600)
        marker = self.fx.root / 'boot-settled'
        p = subprocess.run([str(self.fx.job_helper), '__boot'], capture_output=True, text=True, timeout=20)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertFalse(marker.exists(), 'marker written despite failed recovery')
        tx.unlink()
        p = subprocess.run([str(self.fx.job_helper), '__boot'], capture_output=True, text=True, timeout=20)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(marker.exists(), 'marker not written after successful recovery')
        marker.write_text('done')
        tx.write_text(json.dumps({'state': 'failed', 'action': 'disable'}))
        tx.chmod(0o600)
        p = subprocess.run([str(self.fx.job_helper), '__boot'], capture_output=True, text=True, timeout=20)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(marker.read_text(), 'done')
        self.assertTrue(tx.exists())


if __name__ == '__main__':
    unittest.main()
