import os
from pathlib import Path
import subprocess
import tempfile
import unittest


OVERLAY = Path(__file__).resolve().parents[1] / 'overlay'
HELPER = OVERLAY / 'usr/libexec/easywrt-mesh-recover'
INIT = OVERLAY / 'etc/init.d/easywrt-aps'


class MeshRecoveryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.base = self.root / 'etc/easywrt-aps'
        self.base.mkdir(parents=True)
        self.marker = self.base / 'recover-mesh'
        self.marker.write_text('radio0_mesh1\n')

    def recover(self, **env):
        script = HELPER.read_text().replace('/etc/easywrt-aps', str(self.base))
        mock = r'''
uci() {
    case "$3" in
        wireless.radio0_mesh1.mode) echo mesh;;
        wireless.radio0_mesh1.ifname) echo mesh1;;
        wireless.radio0_mesh1.device) echo radio0;;
        wireless.radio0.disabled) echo "${disabled:-0}";;
        wireless.radio0) echo wifi-device;;
        *) return 1;;
    esac
}
logger() { echo "$*" >> log; }
sleep() { echo "$1" >> wait; }
iw() {
    [ -z "$fail_iw" ] || return 1
    [ -z "$peer" ] || echo "Station x mesh plink: $peer"
}
ubus() {
    [ -z "$no_control" ] || return 1
    [ "$4 $5" = 'wpa_supplicant.mesh1 control' ] || exit 1
    case "$6" in
        '{"command":"STATUS"}') echo "mode=mesh"; echo "wpa_state=${state:-COMPLETED}";;
        '{"command":"DISCONNECT"}') echo disconnect >> calls; echo OK;;
        '{"command":"RECONNECT"}') echo reconnect >> calls; echo "${reply:-OK}";;
    esac
}
jsonfilter() { [ "$2" = '@.result' ] && cat; }
'''
        calls = self.root / 'calls'
        calls.write_text('')
        result = subprocess.run(['sh', '-c', mock + script], cwd=self.root, timeout=5,
                                env=dict(os.environ, **env), capture_output=True, text=True)
        expected = 1 if env.get('reply') == 'FAIL' or env.get('no_control') else 0
        self.assertEqual(result.returncode, expected, result.stderr)
        return calls.read_text().splitlines()

    def test_idle_mesh_after_backoff(self):
        self.assertEqual(self.recover(), ['disconnect', 'reconnect'])
        self.assertEqual((self.root / 'wait').read_text().splitlines(), ['15'] * 22)
        self.assertEqual(self.recover(reply='FAIL'), ['disconnect', 'reconnect', 'reconnect'])

    def test_skip_unknown_disabled_and_peered(self):
        for options in [dict(peer='ESTAB'), dict(peer='OPEN_SENT'), dict(disabled='1'),
                        dict(state='SCANNING'), dict(fail_iw='1')]:
            with self.subTest(options=options):
                self.assertEqual(self.recover(**options), [])
        self.marker.unlink()
        self.assertEqual(self.recover(), [])

    def test_missing_supplicant_control_warns_and_fails(self):
        self.assertEqual(self.recover(no_control='1'), [])
        self.assertIn('wpa_supplicant control unavailable on mesh1', (self.root / 'log').read_text())

    def test_boot_only(self):
        helper = self.root / HELPER.relative_to(OVERLAY)
        helper.parent.mkdir(parents=True)
        helper.symlink_to(HELPER)
        ap = self.base / '000000000001'
        ap.mkdir()
        (ap / 'enabled').touch()
        for action in ['boot', 'start']:
            out = subprocess.check_output(['sh', '-c', '''
                procd_open_instance() { :; }
                procd_close_instance() { :; }
                procd_set_param() { echo "$*"; }
                start() { start_service; }
                . "$1"
                "$2"
            ''', 'test', str(INIT), action], env=dict(os.environ, EASYWRT_ROOT=str(self.root)), text=True)
            self.assertEqual('easywrt-mesh-recover' in out, action == 'boot')
