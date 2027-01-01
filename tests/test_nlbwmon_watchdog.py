"""Exercise the nlbwmon watchdog with real child processes and mock procd."""
from pathlib import Path
import fcntl
import os
import signal
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'overlay/usr/libexec/easywrt-nlbwmon-watchdog'
INIT = ROOT / 'overlay/etc/init.d/easywrt-nlbwmon-watchdog'
SERVICES = ROOT / 'overlay/usr/libexec/easywrt-services'


class WatchdogFixture:
    def __init__(self, tmp):
        self.tmp = Path(tmp)
        self.root = self.tmp / 'root'
        self.bin = self.tmp / 'bin'
        self.log = self.tmp / 'log'
        for d in (self.bin, self.log, self.root / 'usr/sbin', self.root / 'usr/libexec',
                  self.root / 'etc/init.d', self.root / 'etc/rc.d', self.root / 'etc/easywrt',
                  self.root / 'proc', self.root / 'tmp', self.root / 'var/lock',
                  self.root / 'var/run', self.root / 'lib/apk/db'):
            d.mkdir(parents=True, exist_ok=True)
        self.nlbw = self.root / 'usr/sbin/nlbw'
        self.nlbwmon = self.root / 'usr/sbin/nlbwmon'
        self.nlbwmon_init = self.root / 'etc/init.d/nlbwmon'
        self.nlbw_pids = self.log / 'nlbw.pids'
        self.sleep_pids = self.log / 'sleep.pids'
        self.clock = self.log / 'clock'
        self.init_log = self.log / 'init.log'
        self.init_pids = self.log / 'init.pids'
        self.fd9_log = self.log / 'fd9.log'
        self.events = self.root / 'events.log'
        self.logger_log = self.log / 'logger.log'
        self.mode = self.root / 'mode'
        self.ubus_pid = self.root / 'ubus.pid'
        self.ubus_running = self.root / 'ubus.running'
        self.uptime = self.root / 'proc/uptime'
        self.mode.write_text('ok\n')
        self.ubus_running.write_text('true\n')
        self.clock.write_text('1700000000\n')
        self._stop_clock = threading.Event()
        self._clock_thread = None
        self._start_uptime_clock(1000.0)
        self.write_proc(100)
        self.set_pid(100)
        self.write_tools()

    def _write_uptime(self, value):
        tmp = self.root / 'proc/.uptime.tmp'
        tmp.write_text(f'{value:.2f} {value:.2f}\n')
        tmp.replace(self.uptime)

    def _start_uptime_clock(self, base):
        self._stop_clock = threading.Event()
        self._uptime_base = float(base)
        self._uptime_started = time.monotonic()
        self._write_uptime(self._uptime_base)

        def tick():
            while not self._stop_clock.wait(0.05):
                value = self._uptime_base + (time.monotonic() - self._uptime_started)
                self._write_uptime(value)

        self._clock_thread = threading.Thread(target=tick, daemon=True)
        self._clock_thread.start()

    def set_uptime(self, value, ticking=True):
        self._stop_clock.set()
        if self._clock_thread is not None:
            self._clock_thread.join(timeout=2)
            self._clock_thread = None
        self._write_uptime(float(value))
        if ticking:
            self._start_uptime_clock(value)

    def freeze_uptime(self, value):
        self.set_uptime(value, ticking=False)

    def now_uptime(self):
        return int(float(self.uptime.read_text().split()[0]))

    def close(self):
        self._stop_clock.set()
        if self._clock_thread is not None:
            self._clock_thread.join(timeout=2)
            self._clock_thread = None

    def write_proc(self, pid, cmdline=b'/usr/sbin/nlbwmon\x00'):
        d = self.root / 'proc' / str(pid)
        d.mkdir(parents=True, exist_ok=True)
        (d / 'cmdline').write_bytes(cmdline)

    def set_pid(self, pid):
        self.ubus_pid.write_text(f'{pid}\n')
        self.write_proc(pid)

    def write_tools(self):
        self.nlbwmon.write_text('#!/bin/sh\nexit 0\n')
        self.nlbwmon.chmod(0o755)
        self.nlbw.write_text(
            '#!/bin/sh\n'
            'hang_client() {\n'
            '  echo $$ >> "$NLBW_PIDS"\n'
            '  mkdir -p "$FAKE_ROOT/proc/$$"\n'
            '  printf "%s (nlbw) S 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\\n" "$$" > "$FAKE_ROOT/proc/$$/stat"\n'
            '  fifo="$FAKE_ROOT/hang.$$"\n'
            '  rm -f "$fifo"\n'
            '  mkfifo "$fifo"\n'
            '  exec 3<> "$fifo"\n'
            '  rm -f "$fifo"\n'
            '  trap \'printf "%s (nlbw) Z 0\\n" "$$" > "$FAKE_ROOT/proc/$$/stat"; exit 143\' TERM\n'
            '  read -r _ <&3\n'
            '}\n'
            'mode=$(cat "$FAKE_ROOT/mode" 2>/dev/null || echo ok)\n'
            'echo "nlbw $*" >> "$FAKE_ROOT/events.log"\n'
            'if [ -n "${FD9_LOG:-}" ]; then fd9check "nlbw:$*"; fi\n'
            'if [ "${1:-}" = -c ] && [ "${2:-}" = commit ]; then\n'
            '  if [ -f "$FAKE_ROOT/var/run/easywrt-nlbwmon-watchdog/cooldown" ]; then\n'
            '    echo "nlbw cooldown-present" >> "$FAKE_ROOT/events.log"\n'
            '  fi\n'
            '  if [ -f "$FAKE_ROOT/commit-action" ]; then\n'
            '    action=$(cat "$FAKE_ROOT/commit-action" 2>/dev/null || :)\n'
            '    case "$action" in\n'
            '      hang) hang_client ;;\n'
            '      fail) exit 7 ;;\n'
            '      stop) echo false > "$FAKE_ROOT/ubus.running" ;;\n'
            '      stop-pid) echo 999 > "$FAKE_ROOT/ubus.pid" ;;\n'
            '      busy) mkdir -p "$FAKE_ROOT/var/lock/easywrt-addons.lock" ;;\n'
            '    esac\n'
            '  fi\n'
            'fi\n'
            'if [ "$mode" = hang-list ] && [ "${1:-}" = -c ] && [ "${2:-}" = list ]; then\n'
            '  hang_client\n'
            'fi\n'
            'if [ "$mode" = log-list ] && [ "${1:-}" = -c ] && [ "${2:-}" = list ]; then\n'
            '  echo $$ >> "$NLBW_PIDS"\n'
            '  exit 0\n'
            'fi\n'
            'if [ "$mode" = hang-all ]; then\n'
            '  hang_client\n'
            'fi\n'
            'if [ "$mode" = error ]; then exit 2; fi\n'
            'if [ "$mode" = empty ]; then exit 0; fi\n'
            'exit 0\n')
        self.nlbw.chmod(0o755)
        self.nlbwmon_init.write_text(
            '#!/bin/sh\n'
            'echo "$*" >> "$INIT_LOG"\n'
            'echo "init $*" >> "$FAKE_ROOT/events.log"\n'
            'if [ -n "${FD9_LOG:-}" ]; then fd9check "init:$*"; fi\n'
            'if [ -n "${INIT_EVENTS:-}" ]; then\n'
            '  trap \'echo term >> "$INIT_EVENTS"; exit 143\' TERM INT HUP\n'
            'fi\n'
            'if [ "${1:-}" = restart ]; then\n'
            '  if [ -n "${INIT_PIDS:-}" ]; then echo $$ >> "$INIT_PIDS"; fi\n'
            '  if [ -f "$FAKE_ROOT/restart-delay" ]; then\n'
            '    if [ -n "${INIT_EVENTS:-}" ]; then echo begin >> "$INIT_EVENTS"; fi\n'
            '    /bin/sleep "$(cat "$FAKE_ROOT/restart-delay")"\n'
            '    if [ -n "${INIT_EVENTS:-}" ]; then echo done >> "$INIT_EVENTS"; fi\n'
            '  fi\n'
            '  if [ -f "$FAKE_ROOT/restart-hangs" ]; then\n'
            '    exec /bin/sleep 30\n'
            '  fi\n'
            '  if [ -f "$FAKE_ROOT/restart-fail" ]; then exit 1; fi\n'
            '  if [ -f "$FAKE_ROOT/restart-new-pid" ]; then\n'
            '    new=$(cat "$FAKE_ROOT/restart-new-pid")\n'
            '    echo "$new" > "$FAKE_ROOT/ubus.pid"\n'
            '    mkdir -p "$FAKE_ROOT/proc/$new"\n'
            '    printf "/usr/sbin/nlbwmon\\0" > "$FAKE_ROOT/proc/$new/cmdline"\n'
            '  fi\n'
            '  if [ -f "$FAKE_ROOT/restart-mode" ]; then\n'
            '    cp "$FAKE_ROOT/restart-mode" "$FAKE_ROOT/mode"\n'
            '  fi\n'
            'fi\n')
        self.nlbwmon_init.chmod(0o755)
        helper = self.root / 'usr/libexec/easywrt-traffic-persist'
        helper.write_text(
            '#!/bin/sh\n'
            'echo "helper $* locked=${EASYWRT_TRAFFIC_LOCKED:-}" >> "$FAKE_ROOT/events.log"\n'
            'mode=$(cat "$FAKE_ROOT/recover-mode" 2>/dev/null || echo ok)\n'
            'case "$mode" in\n'
            '  fail) exit 1 ;;\n'
            '  hang) exec /bin/sleep 30 ;;\n'
            'esac\n'
            'rm -f "$FAKE_ROOT/etc/easywrt/.traffic-persist-state"\n')
        helper.chmod(0o755)
        rc_link = self.root / 'etc/rc.d/S60nlbwmon'
        rc_link.symlink_to('../init.d/nlbwmon')
        self.write_mock('ubus', '''#!/usr/bin/env python3
import json, os, sys
root = os.environ['FAKE_ROOT']
pid_path = os.path.join(root, 'ubus.pid')
if not os.path.exists(pid_path) or not open(pid_path).read().strip():
    print('{}')
    sys.exit(0)
pid = int(open(pid_path).read().strip())
run_path = os.path.join(root, 'ubus.running')
running = open(run_path).read().strip() == 'true' if os.path.exists(run_path) else True
print(json.dumps({'nlbwmon': {'instances': {'instance1': {'running': running, 'pid': pid}}}}))
''')
        self.write_mock('jsonfilter', '''#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
expr = args[args.index('-e') + 1]
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(1)
instances = data.get('nlbwmon', {}).get('instances', {})
if not instances:
    sys.exit(1)
key = expr.rsplit('.', 1)[-1]
for inst in instances.values():
    if key in inst:
        value = inst[key]
        print('true' if value is True else 'false' if value is False else value)
''')
        self.write_mock('logger', '#!/bin/sh\necho "$*" >> "$LOGGER_LOG"\n')
        self.write_mock('fd9check', '''#!/usr/bin/env python3
import fcntl, os, sys
path = os.environ.get('FD9_LOG')
if not path:
    sys.exit(0)
try:
    fcntl.fcntl(9, fcntl.F_GETFD)
    state = 'open'
except OSError:
    state = 'closed'
with open(path, 'a') as handle:
    handle.write(f'{sys.argv[1]} {state}\\n')
''')
        self.write_mock('stat', '''#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
fmt = None
path = None
i = 0
while i < len(args):
    arg = args[i]
    if arg in ('-c', '--format', '--printf'):
        if i + 1 >= len(args):
            sys.exit(1)
        fmt = args[i + 1]
        i += 2
    elif arg.startswith('--format=') or arg.startswith('--printf='):
        fmt = arg.split('=', 1)[1]
        i += 1
    elif arg.startswith('-c') and len(arg) > 2:
        fmt = arg[2:]
        i += 1
    elif arg == '--':
        i += 1
        if i < len(args):
            path = args[i]
        break
    elif arg.startswith('-'):
        i += 1
    else:
        path = arg
        i += 1
        break
if path is None:
    sys.exit(1)
try:
    st = os.stat(path)
except OSError:
    sys.exit(1)
if fmt is None:
    print(st.st_ino)
    sys.exit(0)
if '%t' in fmt or '%T' in fmt:
    sys.exit(1)
major = os.major(st.st_dev)
minor = os.minor(st.st_dev)
linux_dev = (minor & 0xff) | (major << 8) | ((minor & ~0xff) << 12)
out = fmt.replace('%d', str(linux_dev)).replace('%i', str(st.st_ino))
print(out.replace('%%', '%'))
''')
        self.write_mock('flock', '''#!/usr/bin/env python3
import fcntl, os, sys
args = sys.argv[1:]
unlock = False
mode = fcntl.LOCK_EX
i = 0
while i < len(args) and args[i].startswith('-') and args[i] != '-':
    arg = args[i]
    if arg == '--':
        i += 1
        break
    if 'u' in arg[1:]:
        unlock = True
    if 's' in arg[1:]:
        mode = fcntl.LOCK_SH
    if arg == '-w':
        i += 2
        continue
    i += 1
if i >= len(args):
    sys.exit(1)
target = args[i]
rest = args[i + 1:]
if target.isdigit():
    fd = int(target)
else:
    fd = os.open(target, os.O_RDWR | os.O_CREAT, 0o600)
try:
    if unlock:
        fcntl.flock(fd, fcntl.LOCK_UN)
    else:
        fcntl.flock(fd, mode | fcntl.LOCK_NB)
except OSError:
    sys.exit(1)
if rest:
    os.set_inheritable(fd, True)
    os.execvp(rest[0], rest)
if not target.isdigit():
    os.close(fd)
''')
        self.write_mock('date', '#!/bin/sh\ncat "$FAKE_CLOCK"\n')
        self.write_mock('sleep', '''#!/bin/sh
if [ -n "${SLEEP_PIDS:-}" ]; then
    echo "$$ $*" >> "$SLEEP_PIDS"
fi
exec /bin/sleep "$@"
''')

    def write_mock(self, name, text):
        path = self.bin / name
        path.write_text(text)
        path.chmod(0o755)

    def env(self, **extra):
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(self.root),
            'FAKE_ROOT': str(self.root),
            'NLBW_PIDS': str(self.nlbw_pids),
            'SLEEP_PIDS': str(self.sleep_pids),
            'INIT_LOG': str(self.init_log),
            'INIT_PIDS': str(self.init_pids),
            'LOGGER_LOG': str(self.logger_log),
            'PATH': f'{self.bin}:{env["PATH"]}',
            'FAKE_CLOCK': str(self.clock),
            'EASYWRT_NLBW_TIMEOUT': '1',
            'EASYWRT_NLBW_GRACE': '0',
            'EASYWRT_NLBW_FAILURES': '2',
            'EASYWRT_NLBW_COOLDOWN': '900',
            'EASYWRT_NLBW_RESTART_TIMEOUT': '2',
            'EASYWRT_NLBW_VERIFY_TRIES': '2',
            'EASYWRT_NLBW_VERIFY_DELAY': '0',
        })
        env.update({k: str(v) for k, v in extra.items()})
        return env

    def run(self, lines, **env_extra):
        wrapper = self.tmp / 'wrapper.sh'
        wrapper.write_text('#!/bin/sh\n. "$HELPER"\n' + lines)
        wrapper.chmod(0o755)
        env = self.env(**env_extra)
        env['HELPER'] = str(HELPER)
        started = time.monotonic()
        result = subprocess.run(['/bin/sh', str(wrapper)], env=env,
                                capture_output=True, text=True, timeout=30)
        result.elapsed = time.monotonic() - started
        return result

    def cycles(self, count=1, **env_extra):
        return self.run(f'i=0\nwhile [ "$i" -lt {count} ]; do\n  watchdog_cycle\n  i=$((i+1))\ndone\n', **env_extra)

    def spawn_helper(self, **env_extra):
        env = self.env(**env_extra)
        return subprocess.Popen([str(HELPER)], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def init_calls(self):
        return self.init_log.read_text() if self.init_log.exists() else ''

    def logs(self):
        return self.logger_log.read_text() if self.logger_log.exists() else ''

    def event_lines(self):
        return self.events.read_text().splitlines() if self.events.exists() else []

    def init_pid_list(self):
        if not self.init_pids.exists():
            return []
        return [int(x) for x in self.init_pids.read_text().split() if x.isdigit()]

    def kill_pids(self, pids, case='test cleanup'):
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if pids:
            self.wait_pids_gone(pids, case, timeout=3)

    def assert_recovery_lock_released(self, case):
        lock = self.root / 'var/run/easywrt-nlbwmon-watchdog/recovery.flock'
        if not lock.exists():
            raise AssertionError(f'{case}: recovery.flock missing')
        fd = os.open(lock, os.O_RDWR)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise AssertionError(f'{case}: recovery.flock still held')
            else:
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)

    def assert_helper_lock_released(self, case):
        lock = self.root / 'var/run/easywrt-traffic.lock'
        if not lock.exists():
            raise AssertionError(f'{case}: helper lock missing')
        fd = os.open(lock, os.O_RDONLY)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise AssertionError(f'{case}: helper lock still held')
            else:
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)

    def spawned_pids(self):
        if not self.nlbw_pids.exists():
            return []
        return [int(x) for x in self.nlbw_pids.read_text().split() if x.isdigit()]

    def sleep_records(self):
        if not self.sleep_pids.exists():
            return []
        records = []
        for line in self.sleep_pids.read_text().splitlines():
            parts = line.split(None, 1)
            if len(parts) == 2 and parts[0].isdigit():
                records.append((int(parts[0]), parts[1]))
        return records

    def wait_for(self, predicate, case, timeout=5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            time.sleep(0.05)
        raise AssertionError(f'{case}: timed out after {timeout}s')

    def wait_pids_gone(self, pids, case, timeout=3):
        deadline = time.monotonic() + timeout
        alive = []
        while time.monotonic() < deadline:
            alive = []
            for pid in pids:
                try:
                    os.kill(pid, 0)
                    alive.append(pid)
                except ProcessLookupError:
                    pass
            if not alive:
                return
            time.sleep(0.05)
        raise AssertionError(f'{case}: orphan child pids {alive}')

    def assert_no_orphans(self, case):
        pids = self.spawned_pids()
        if not pids:
            raise AssertionError(f'{case}: expected spawned child')
        self.wait_pids_gone(pids, case)


class WatchdogBehaviorTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='nlbwmon-watchdog-')
        self.addCleanup(self.tmpdir.cleanup)
        self.fx = WatchdogFixture(self.tmpdir.name)
        self.addCleanup(self.fx.close)
        self._processes = []
        self.addCleanup(self._cleanup_processes)
        self.addCleanup(self._cleanup_fixture_pids)

    def _cleanup_fixture_pids(self):
        pids = self.fx.init_pid_list() + self.fx.spawned_pids()
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass

    def _cleanup_processes(self):
        for proc in self._processes:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2)
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass

    def track(self, proc):
        self._processes.append(proc)
        return proc

    def test_normal_idle_empty_and_fast_error_never_restart(self):
        for mode in ('ok', 'empty', 'error'):
            with self.subTest(mode=mode):
                self.fx.mode.write_text(mode + '\n')
                result = self.fx.cycles(4)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.fx.init_calls(), '')
                self.assertEqual(self.fx.logs(), '')
                self.assertEqual(self.fx.spawned_pids(), [])

    def test_single_transient_timeout_does_not_restart(self):
        self.fx.mode.write_text('hang-list\n')
        result = self.fx.run(
            'watchdog_cycle\n'
            'echo ok > "$FAKE_ROOT/mode"\n'
            'watchdog_cycle\n'
            'echo hang-list > "$FAKE_ROOT/mode"\n'
            'watchdog_cycle\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls(), '')
        self.assertEqual(self.fx.logs(), '')
        self.fx.assert_no_orphans('single transient')

    def test_startup_grace_skips_probe(self):
        self.fx.mode.write_text('hang-list\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_GRACE='100')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.spawned_pids(), [])
        self.assertEqual(self.fx.init_calls(), '')

    def test_disabled_stopped_and_missing_binary_never_restart(self):
        self.fx.mode.write_text('hang-list\n')
        link = self.fx.root / 'etc/rc.d/S60nlbwmon'
        link.unlink()
        self.assertEqual(self.fx.cycles(3).returncode, 0)
        self.assertEqual(self.fx.spawned_pids(), [])
        self.assertEqual(self.fx.init_calls(), '')
        link.symlink_to('../init.d/nlbwmon')

        self.fx.nlbw.chmod(0o644)
        self.assertEqual(self.fx.cycles(3).returncode, 0)
        self.assertEqual(self.fx.spawned_pids(), [])
        self.assertEqual(self.fx.init_calls(), '')
        self.fx.nlbw.chmod(0o755)

        self.fx.nlbw.chmod(0o644)
        self.assertEqual(self.fx.cycles(3).returncode, 0)
        self.assertEqual(self.fx.spawned_pids(), [])
        self.assertEqual(self.fx.init_calls(), '')

    def test_exited_daemon_is_restarted_once_per_cooldown(self):
        # BUG-A3-5: procd keeps a killed instance as running=false and does not respawn it
        self.fx.ubus_running.write_text('false\n')
        self.assertEqual(self.fx.cycles(3).returncode, 0)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('nlbwmon exited; restarting service', self.fx.logs())
        self.assertTrue((self.fx.root / 'var/run/easywrt-nlbwmon-watchdog/cooldown').exists())
        self.fx.assert_recovery_lock_released('exited restart')

    def test_exited_daemon_waits_for_helper_lock(self):
        # A traffic switch holds the helper lock file until it exits.
        self.fx.ubus_running.write_text('false\n')
        helper_lock = self.fx.root / 'var/run/easywrt-traffic.lock'
        helper_lock.touch(mode=0o600)
        fd = os.open(helper_lock, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            self.assertEqual(self.fx.cycles(2).returncode, 0)
            self.assertEqual(self.fx.init_calls(), '')
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
        self.assertEqual(self.fx.cycles(1).returncode, 0)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('nlbwmon exited; restarting service', self.fx.logs())
        self.fx.assert_recovery_lock_released('helper lock release')

    def test_pending_traffic_switch_recovers_before_daemon_checks(self):
        state = self.fx.root / 'etc/easywrt/.traffic-persist-state'
        state.write_text('action=enable\n')
        self.assertEqual(self.fx.cycles(1).returncode, 0)
        self.assertFalse(state.exists())
        self.assertEqual(self.fx.init_calls(), '')
        self.assertIn('helper recover locked=1', self.fx.event_lines())
        self.fx.assert_helper_lock_released('traffic recovery')
        self.assertEqual(self.fx.cycles(1).returncode, 0)
        self.assertEqual(sum(1 for line in self.fx.event_lines()
                             if line.startswith('helper recover')), 1)

    def test_pending_traffic_switch_waits_for_helper_lock(self):
        state = self.fx.root / 'etc/easywrt/.traffic-persist-state'
        state.write_text('action=enable\n')
        helper_lock = self.fx.root / 'var/run/easywrt-traffic.lock'
        helper_lock.touch(mode=0o600)
        fd = os.open(helper_lock, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            self.assertEqual(self.fx.cycles(2).returncode, 0)
            self.assertTrue(state.exists())
            self.assertFalse(any(line.startswith('helper recover')
                                 for line in self.fx.event_lines()))
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
        self.assertEqual(self.fx.cycles(1).returncode, 0)
        self.assertFalse(state.exists())
        self.assertIn('helper recover locked=1', self.fx.event_lines())

    def test_failed_traffic_recovery_keeps_marker_for_retry(self):
        state = self.fx.root / 'etc/easywrt/.traffic-persist-state'
        state.write_text('action=enable\n')
        (self.fx.root / 'recover-mode').write_text('fail\n')
        self.assertEqual(self.fx.cycles(3).returncode, 0)
        self.assertTrue(state.exists())
        self.assertEqual(self.fx.init_calls(), '')
        self.assertEqual(sum(1 for line in self.fx.event_lines()
                             if line.startswith('helper recover')), 1)
        self.assertEqual(self.fx.logs().count('traffic history recovery failed (1)'), 1)
        cooldown = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog/cooldown'
        self.assertTrue(cooldown.exists())
        self.assertGreaterEqual(int(cooldown.read_text().strip()), 900)
        (self.fx.root / 'recover-mode').write_text('ok\n')
        cooldown.unlink()
        self.assertEqual(self.fx.cycles(1).returncode, 0)
        self.assertFalse(state.exists())
        self.assertEqual(self.fx.logs().count('traffic history recovery completed'), 1)

    def test_hung_traffic_recovery_is_bounded_and_keeps_marker(self):
        state = self.fx.root / 'etc/easywrt/.traffic-persist-state'
        state.write_text('action=enable\n')
        (self.fx.root / 'recover-mode').write_text('hang\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_RECOVER_TIMEOUT=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(result.elapsed, 5)
        self.assertTrue(state.exists())
        self.assertIn('traffic history recovery timed out', self.fx.logs())

    def test_changed_pid_resets_timeout_count(self):
        self.fx.mode.write_text('hang-list\n')
        result = self.fx.run(
            'watchdog_cycle\n'
            'echo 200 > "$FAKE_ROOT/ubus.pid"\n'
            'mkdir -p "$FAKE_ROOT/proc/200"\n'
            'printf "/usr/sbin/nlbwmon\\0" > "$FAKE_ROOT/proc/200/cmdline"\n'
            'watchdog_cycle\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls(), '')
        self.fx.assert_no_orphans('changed pid')

    def test_package_lock_skips_recovery(self):
        lock = self.fx.root / 'var/lock/opkg.lock'
        fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
        closed = [False]

        def close_fd():
            if not closed[0]:
                closed[0] = True
                try:
                    os.close(fd)
                except OSError:
                    pass

        self.addCleanup(close_fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls(), '')
        self.assertNotIn('restarting service', self.fx.logs())
        self.fx.assert_no_orphans('package lock')

        # Releasing the lock lets the next recovery run normally.
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
        closed[0] = True
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('restarting service', self.fx.logs())
        self.fx.assert_no_orphans('package lock released')

    def test_opkg_proc_locks_posix_contention_matches_inode(self):
        self.fx.set_uptime(5000)
        lock = self.fx.root / 'var/lock/opkg.lock'
        lock.write_text('')
        st = lock.stat()
        proc_locks = self.fx.root / 'proc/locks'
        dev = f'{os.major(st.st_dev):02x}:{os.minor(st.st_dev):02x}'
        proc_locks.write_text(
            f'1: POSIX  ADVISORY  WRITE 4242 {dev}:{st.st_ino} 0 EOF\n'
            f'2: FLOCK  ADVISORY  WRITE 4243 00:00:{st.st_ino + 100000} 0 EOF\n')
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls(), '')
        self.assertNotIn('restarting service', self.fx.logs())
        self.fx.assert_no_orphans('opkg posix lock')

        # A POSIX lock for a different inode must not block recovery.
        proc_locks.write_text(
            f'1: POSIX  ADVISORY  WRITE 4242 {dev}:{st.st_ino + 100000} 0 EOF\n')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('restarting service', self.fx.logs())
        self.fx.assert_no_orphans('opkg unrelated inode')

    def test_recovery_success_commits_restarts_verifies_and_reaps(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        logs = self.fx.logs()
        self.assertIn('restarting service', logs)
        self.assertIn('responsive after restart', logs)
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        cooldown = state / 'cooldown'
        self.assertTrue(cooldown.exists())
        now = self.fx.now_uptime()
        expiry = int(cooldown.read_text().strip())
        self.assertGreater(expiry, now)
        self.assertLessEqual(expiry, now + 905)
        self.assertEqual(self.fx.ubus_pid.read_text().strip(), '200')
        self.assertFalse((state / 'recovery.lock').exists())
        events = self.fx.event_lines()
        commit_at = events.index('nlbw -c commit')
        restart_at = events.index('init restart')
        self.assertLess(commit_at, restart_at)
        self.assertNotIn('nlbw cooldown-present', events)
        self.fx.assert_recovery_lock_released('recovery success')
        self.fx.assert_no_orphans('recovery success')

    def test_recovery_failure_is_bounded_and_cools_down(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-hangs').write_text('1\n')
        env = {
            'EASYWRT_NLBW_TIMEOUT': '1',
            'EASYWRT_NLBW_RESTART_TIMEOUT': '1',
            'EASYWRT_NLBW_VERIFY_TRIES': '1',
        }
        result = self.fx.cycles(2, **env)
        init_pids = self.fx.init_pid_list()
        self.addCleanup(self.fx.kill_pids, init_pids, 'restart hang cleanup')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(result.elapsed, 25)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        logs = self.fx.logs()
        self.assertIn('restart timed out', logs)
        self.assertIn('not responsive after restart', logs)
        self.fx.assert_no_orphans('bounded restart probes')
        self.assertTrue(init_pids, 'restart init did not start')
        for pid in init_pids:
            os.kill(pid, 0)
        self.fx.assert_recovery_lock_released('bounded restart')

        # Cooldown is in RAM state and survives a fresh watchdog process.
        probes_before = len(self.fx.spawned_pids())
        result = self.fx.cycles(2, **env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertEqual(len(self.fx.spawned_pids()), probes_before)
        self.fx.assert_no_orphans('cooldown')

    def test_unresponsive_new_daemon_fails_verification_without_loop(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('hang-list\n')
        result = self.fx.cycles(2, EASYWRT_NLBW_VERIFY_TRIES='2')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('not responsive after restart', self.fx.logs())
        self.fx.assert_no_orphans('verification failure')

    def test_bounded_probe_kills_and_reaps_hung_client(self):
        self.fx.mode.write_text('hang-list\n')
        result = self.fx.run(
            'bounded_run 1 "$NLBW" -c list\n'
            'echo "$BOUNDED_TIMED_OUT:$BOUNDED_RC"\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('1:', result.stdout)
        self.fx.assert_no_orphans('bounded probe')

    def test_monotonic_clock_uses_proc_uptime_and_ignores_clock_steps(self):
        self.fx.freeze_uptime(5000)
        self.fx.clock.write_text('9999999999\n')
        result = self.fx.run('now_epoch\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), '5000')
        self.fx.clock.write_text('1\n')
        result = self.fx.run('now_epoch\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), '5000')

        self.fx.mode.write_text('log-list\n')
        result = self.fx.run(
            'watchdog_cycle\n'
            'echo 5000000000 > "$FAKE_CLOCK"\n'
            'echo 5050 > "$FAKE_ROOT/proc/uptime"\n'
            'watchdog_cycle\n'
            'echo 1 > "$FAKE_CLOCK"\n'
            'echo 5101 > "$FAKE_ROOT/proc/uptime"\n'
            'watchdog_cycle\n',
            EASYWRT_NLBW_GRACE='100')
        self.assertEqual(result.returncode, 0, result.stderr)
        pids = self.fx.spawned_pids()
        self.assertEqual(len(pids), 1)
        self.fx.wait_pids_gone(pids, 'clock step grace')

    def test_non_linux_date_fallback_when_proc_uptime_missing(self):
        self.fx.freeze_uptime(5000)
        self.fx.uptime.unlink()
        self.fx.clock.write_text('1700001234\n')
        result = self.fx.run('now_epoch\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), '1700001234')

    def test_cooldown_skips_probes_until_monotonic_expiry(self):
        self.fx.set_uptime(5000)
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        cooldown = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog/cooldown'
        expiry = int(cooldown.read_text().strip())
        self.assertGreaterEqual(expiry, 5900)
        self.assertLessEqual(expiry, 5950)
        probes = len(self.fx.spawned_pids())

        self.fx.mode.write_text('hang-list\n')
        self.fx.clock.write_text('9999999999\n')
        self.fx.freeze_uptime(expiry - 10)
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.fx.spawned_pids()), probes)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])

        self.fx.mode.write_text('log-list\n')
        self.fx.freeze_uptime(expiry + 1)
        result = self.fx.cycles(1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.fx.spawned_pids()), probes + 1)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.fx.wait_pids_gone(self.fx.spawned_pids()[probes:], 'cooldown expiry')

    def test_legacy_epoch_cooldown_is_ignored(self):
        self.fx.set_uptime(5000)
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        state.mkdir(parents=True, exist_ok=True)
        (state / 'cooldown').write_text(f'{int(time.time()) + 900}\n')
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('restarting service', self.fx.logs())
        expiry = int((state / 'cooldown').read_text().strip())
        self.assertGreaterEqual(expiry, 5900)
        self.assertLessEqual(expiry, 5950)
        self.fx.assert_recovery_lock_released('legacy cooldown')
        self.fx.assert_no_orphans('legacy cooldown')

    def test_legacy_empty_lock_directory_is_ignored(self):
        self.fx.set_uptime(5000)
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        legacy = state / 'recovery.lock'
        legacy.mkdir(parents=True)
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('restarting service', self.fx.logs())
        self.assertFalse((legacy / 'pid').exists())
        self.fx.assert_recovery_lock_released('legacy empty lock dir')
        self.fx.assert_no_orphans('legacy empty lock dir')

    def test_recovery_flock_contention_and_automatic_release(self):
        self.fx.set_uptime(5000)
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        ready = self.fx.tmp / 'holder.ready'
        wrapper = self.fx.tmp / 'holder.sh'
        wrapper.write_text(
            '#!/bin/sh\n'
            '. "$HELPER"\n'
            'acquire_lock || exit 1\n'
            ': > "$HOLDER_READY"\n'
            'exec /bin/sleep 30\n')
        wrapper.chmod(0o755)
        env = self.fx.env()
        env.update({'HELPER': str(HELPER), 'HOLDER_READY': str(ready)})
        holder = self.track(subprocess.Popen(['/bin/sh', str(wrapper)], env=env))
        self.fx.wait_for(ready.exists, 'flock holder start')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls(), '')
        self.assertNotIn('restarting service', self.fx.logs())
        self.fx.assert_no_orphans('flock contention')

        # Killing the lock holder releases the kernel flock automatically.
        holder.kill()
        holder.wait(timeout=5)
        self.fx.wait_pids_gone([holder.pid], 'flock holder killed')
        result = self.fx.cycles(2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('restarting service', self.fx.logs())
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        self.assertFalse((state / 'recovery.lock').exists())
        self.fx.assert_recovery_lock_released('flock automatic release')
        self.fx.assert_no_orphans('flock automatic release')

    def test_opkg_proc_locks_requires_matching_device(self):
        self.fx.set_uptime(5000)
        lock = self.fx.root / 'var/lock/opkg.lock'
        lock.write_text('')
        st = lock.stat()
        ino = st.st_ino
        major = os.major(st.st_dev)
        minor = os.minor(st.st_dev)
        other_dev = f'{(major + 1):02x}:{minor:02x}'
        proc_locks = self.fx.root / 'proc/locks'
        proc_locks.write_text(
            f'1: POSIX  ADVISORY  WRITE 4242 {other_dev}:{ino} 0 EOF\n'
            f'2: FLOCK  ADVISORY  WRITE 4243 {other_dev}:{ino} 0 EOF\n')
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('restarting service', self.fx.logs())
        self.fx.assert_recovery_lock_released('opkg cross-device lock')
        self.fx.assert_no_orphans('opkg cross-device lock')

    def test_malformed_cooldown_does_not_suppress_recovery(self):
        self.fx.set_uptime(5000)
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        state.mkdir(parents=True, exist_ok=True)
        result = self.fx.run(
            'for value in "" garbage 123x -5; do\n'
            '  printf "%s\\n" "$value" > "$COOLDOWN_FILE"\n'
            '  if cooldown_active 5000; then echo "active:$value"; fi\n'
            'done\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '')
        (state / 'cooldown').write_text('garbage\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        self.fx.mode.write_text('hang-list\n')
        result = self.fx.cycles(2, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('restarting service', self.fx.logs())
        self.fx.assert_recovery_lock_released('malformed cooldown')
        self.fx.assert_no_orphans('malformed cooldown')

    def test_stopped_during_commit_skips_restart_and_cooldown(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'commit-action').write_text('stop\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('nlbw -c commit', self.fx.event_lines())
        self.assertEqual(self.fx.init_calls(), '')
        self.assertNotIn('restarting service', self.fx.logs())
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        self.assertFalse((state / 'cooldown').exists())
        self.fx.assert_recovery_lock_released('stopped during commit')
        self.fx.assert_no_orphans('stopped during commit')

    def test_package_busy_during_commit_skips_restart_and_cooldown(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'commit-action').write_text('busy\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('nlbw -c commit', self.fx.event_lines())
        self.assertEqual(self.fx.init_calls(), '')
        self.assertNotIn('restarting service', self.fx.logs())
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        self.assertFalse((state / 'cooldown').exists())
        self.fx.assert_recovery_lock_released('package busy during commit')
        self.fx.assert_no_orphans('package busy during commit')

    def test_commit_nonzero_still_restarts_after_commit(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'commit-action').write_text('fail\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        events = self.fx.event_lines()
        self.assertIn('nlbw -c commit', events)
        self.assertLess(events.index('nlbw -c commit'), events.index('init restart'))
        self.assertNotIn('nlbw cooldown-present', events)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        self.assertIn('responsive after restart', self.fx.logs())
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        self.assertTrue((state / 'cooldown').exists())
        self.fx.assert_recovery_lock_released('commit nonzero')
        self.fx.assert_no_orphans('commit nonzero')

    def test_commit_hang_is_bounded_and_still_restarts(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'commit-action').write_text('hang\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_TIMEOUT='1', EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(result.elapsed, 20)
        events = self.fx.event_lines()
        self.assertIn('nlbw -c commit', events)
        self.assertLess(events.index('nlbw -c commit'), events.index('init restart'))
        self.assertNotIn('nlbw cooldown-present', events)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        state = self.fx.root / 'var/run/easywrt-nlbwmon-watchdog'
        self.assertTrue((state / 'cooldown').exists())
        self.fx.assert_recovery_lock_released('commit hang')
        self.fx.assert_no_orphans('commit hang')

    def test_recovery_children_do_not_inherit_lock_fd(self):
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1', FD9_LOG=str(self.fx.fd9_log))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.fx.fd9_log.exists())
        lines = self.fx.fd9_log.read_text().splitlines()
        self.assertTrue(any(line.startswith('nlbw:-c commit ') for line in lines))
        self.assertTrue(any(line.startswith('init:restart ') for line in lines))
        open_lines = [line for line in lines if line.endswith(' open')]
        self.assertEqual(open_lines, [], f'children inherited fd 9: {open_lines}')
        self.fx.assert_recovery_lock_released('fd9 inheritance')

    def test_main_term_mid_restart_lets_init_complete_bounded(self):
        self.fx.set_uptime(5000)
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        (self.fx.root / 'restart-delay').write_text('1.5\n')
        events_file = self.fx.tmp / 'init.events'
        proc = self.track(self.fx.spawn_helper(
            EASYWRT_NLBW_TIMEOUT='1', EASYWRT_NLBW_GRACE='0',
            EASYWRT_NLBW_FAILURES='1', EASYWRT_NLBW_RESTART_TIMEOUT='3',
            EASYWRT_NLBW_INTERVAL='30', INIT_EVENTS=str(events_file)))
        self.fx.wait_for(
            lambda: events_file.exists() and 'begin' in events_file.read_text().splitlines(),
            'mid-restart start', timeout=12)
        sent = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(timeout=6), 0)
        self.assertLess(time.monotonic() - sent, 5)
        self.fx.assert_recovery_lock_released('term mid restart')
        self.fx.wait_for(
            lambda: events_file.exists() and 'done' in events_file.read_text().splitlines(),
            'term mid restart init completion', timeout=5)
        events = events_file.read_text().splitlines()
        self.assertIn('begin', events)
        self.assertIn('done', events)
        self.assertNotIn('term', events)
        self.fx.wait_pids_gone(self.fx.init_pid_list(), 'term mid restart init')

    def test_restart_timeout_leaves_init_running_to_complete(self):
        self.fx.set_uptime(5000)
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        (self.fx.root / 'restart-delay').write_text('3\n')
        events_file = self.fx.tmp / 'init.events'
        result = self.fx.cycles(
            1, EASYWRT_NLBW_TIMEOUT='1', EASYWRT_NLBW_GRACE='0',
            EASYWRT_NLBW_FAILURES='1', EASYWRT_NLBW_RESTART_TIMEOUT='1',
            EASYWRT_NLBW_VERIFY_TRIES='1', INIT_EVENTS=str(events_file))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(result.elapsed, 12)
        self.assertIn('restart timed out', self.fx.logs())
        self.fx.assert_recovery_lock_released('restart timeout')
        self.fx.wait_for(
            lambda: events_file.exists() and 'done' in events_file.read_text().splitlines(),
            'restart timeout init completion', timeout=6)
        events = events_file.read_text().splitlines()
        self.assertIn('begin', events)
        self.assertIn('done', events)
        self.assertNotIn('term', events)
        self.fx.wait_pids_gone(self.fx.init_pid_list(), 'restart timeout init')

    def test_main_term_mid_probe_kills_active_probe_without_orphans(self):
        self.fx.mode.write_text('hang-list\n')
        proc = self.track(self.fx.spawn_helper(
            EASYWRT_NLBW_TIMEOUT='30', EASYWRT_NLBW_GRACE='0',
            EASYWRT_NLBW_INTERVAL='30'))
        pid = self.fx.wait_for(
            lambda: self.fx.spawned_pids() and self.fx.spawned_pids()[0],
            'mid-probe start')
        os.kill(pid, 0)
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(timeout=5), 0)
        self.fx.wait_pids_gone([pid], 'term mid-probe')
        self.assertEqual(self.fx.init_calls(), '')

    def test_main_term_mid_sleep_stops_interval_sleep_without_orphans(self):
        self.fx.mode.write_text('ok\n')
        proc = self.track(self.fx.spawn_helper(EASYWRT_NLBW_INTERVAL='30'))
        sleep_pid = self.fx.wait_for(
            lambda: next((pid for pid, args in self.fx.sleep_records()
                          if args.strip() == '30'), None),
            'interval sleep start')
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(timeout=5), 0)
        self.fx.wait_pids_gone([sleep_pid], 'term mid-sleep')
        self.assertEqual(self.fx.init_calls(), '')


    def test_preserves_external_nlbwmon_config_database_and_side_loaded_files(self):
        self.fx.set_uptime(5000)
        config = self.fx.root / 'etc/config/nlbwmon'
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text("config nlbwmon 'nlbwmon'\n\toption database_interval '30'\n")
        database = self.fx.root / 'var/lib/nlbwmon/database'
        database.parent.mkdir(parents=True, exist_ok=True)
        database.write_bytes(b'existing-history')
        old_init = self.fx.root / 'etc/init.d/easywrt-nlbwmon-watchdog'
        old_init.write_text('#!/bin/sh\n# side-loaded r21 watchdog\n')
        old_init.chmod(0o755)
        new_init = self.fx.root / 'etc/init.d/easywrt-nlbwmon-watchdog.apk-new'
        new_init.write_text('#!/bin/sh\n# packaged watchdog\n')
        new_init.chmod(0o755)
        before = {p: p.read_bytes() for p in (config, database, old_init, new_init)}
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls().split(), ['restart'])
        for path, content in before.items():
            self.assertEqual(path.read_bytes(), content, f'{path.name} was modified')
        self.fx.assert_no_orphans('preserve external files')

    def test_unsafe_state_paths_are_not_followed_or_overwritten(self):
        self.fx.set_uptime(5000)
        self.fx.mode.write_text('hang-list\n')
        (self.fx.root / 'restart-new-pid').write_text('200\n')
        (self.fx.root / 'restart-mode').write_text('ok\n')
        run = self.fx.root / 'var/run'
        run.mkdir(parents=True, exist_ok=True)
        state = run / 'easywrt-nlbwmon-watchdog'
        target = self.fx.root / 'user-state'
        target.mkdir()
        sentinel = target / 'keep.txt'
        sentinel.write_text('keep\n')
        state.symlink_to(target)
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls(), '')
        self.assertTrue(state.is_symlink())
        self.assertEqual(sentinel.read_text(), 'keep\n')
        self.assertEqual(sorted(p.name for p in target.iterdir()), ['keep.txt'])
        self.fx.assert_no_orphans('symlink state')

        state.unlink()
        state.write_text('user file\n')
        result = self.fx.cycles(1, EASYWRT_NLBW_FAILURES='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fx.init_calls(), '')
        self.assertEqual(state.read_text(), 'user file\n')
        self.fx.assert_no_orphans('file state')


class WatchdogPackagingTest(unittest.TestCase):
    def test_overlay_modes_syntax_and_no_timeout_command(self):
        for path in (HELPER, INIT):
            self.assertTrue(path.stat().st_mode & stat.S_IXUSR, path)
            self.assertTrue(path.stat().st_mode & stat.S_IXGRP, path)
            self.assertTrue(path.stat().st_mode & stat.S_IXOTH, path)
            subprocess.run(['sh', '-n', str(path)], check=True)
        text = HELPER.read_text()
        self.assertNotIn('\ntimeout ', text)

    def test_watchdog_files_do_not_self_activate_or_manage_nlbwmon(self):
        helper = HELPER.read_text()
        init = INIT.read_text()
        for text in (helper, init):
            self.assertNotIn('/etc/config/nlbwmon', text)
            self.assertNotIn('/var/lib/nlbwmon', text)
            self.assertNotIn('.apk-new', text)
        self.assertNotIn('/etc/init.d/nlbwmon enable', helper)
        self.assertNotIn('/etc/init.d/nlbwmon start', helper)
        self.assertIn('"$NLBWMON_INIT" restart', helper)
        # Core activation is optional and guarded when present; the add-on owns
        # activation once shared packaging moves the watchdog out of core.
        services = SERVICES.read_text()
        if 'easywrt-nlbwmon-watchdog' in services:
            self.assertIn('[ -x /etc/init.d/easywrt-nlbwmon-watchdog ]', services)
        self.assertIn('/usr/libexec/easywrt-services stop', (ROOT / 'packaging/deactivate.sh').read_text())

    def test_docs_document_side_loaded_r21_apk_new_migration(self):
        doc = (ROOT / 'docs/nlbwmon-watchdog.md').read_text()
        for marker in ('side-loaded', '.apk-new', 'r21', 'rm -f /etc/init.d/easywrt-nlbwmon-watchdog'):
            self.assertIn(marker, doc)

    def test_pilot_payloads_keep_watchdog_executable_where_shipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            subprocess.run(['python3', 'packaging/build-pilot.py', '--output', str(out)],
                           cwd=ROOT, check=True, capture_output=True)
            with tarfile.open(out / 'easywrt-core-files.tar.gz') as archive:
                core = {m.name: m for m in archive if m.isfile()}
            traffic_tar = out / 'easywrt-addon-traffic-files.tar.gz'
            names = ('etc/init.d/easywrt-nlbwmon-watchdog',
                     'usr/libexec/easywrt-nlbwmon-watchdog')
            if traffic_tar.exists():
                with tarfile.open(traffic_tar) as archive:
                    traffic = {m.name: m for m in archive if m.isfile()}
                for name in names:
                    self.assertIn(name, traffic)
                    self.assertEqual(traffic[name].mode, 0o755)
                    self.assertNotIn(name, core)
                with tarfile.open(out / 'easywrt-core-files.tar.gz') as archive:
                    services = archive.extractfile(core['usr/libexec/easywrt-services']).read()
                self.assertNotIn(b'easywrt-nlbwmon-watchdog', services)
            else:
                for name in names:
                    self.assertIn(name, core)
                    self.assertEqual(core[name].mode, 0o755)
                with tarfile.open(out / 'easywrt-core-files.tar.gz') as archive:
                    services = archive.extractfile(core['usr/libexec/easywrt-services']).read()
            self.assertNotIn(b'speedtest', services)
            self.assertNotIn(b'easywrt-aps', services)


if __name__ == '__main__':
    unittest.main()
