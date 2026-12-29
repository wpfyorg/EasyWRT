"""Least-privilege profile roams RPC and ACL separation from AP management."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SHARE = ROOT / 'overlay/usr/share'
BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
if ucode := shutil.which('ucode'):
    BINS.append(Path(ucode))


class ProfilesAclTest(unittest.TestCase):
    def test_profiles_acl_has_no_ap_management_rights(self):
        acl = json.loads((SHARE / 'rpcd/acl.d/easywrt-profiles.json').read_text())['easywrt-profiles']
        self.assertEqual(acl['read']['ubus'], {
            'usteer': ['local_info', 'remote_info', 'get_clients', 'get_config'],
            'easywrt.usteer': ['status', 'roams'],
            'luci-rpc': ['getHostHints'],
            'easywrt.addons': ['usteer_service_state', 'usteer_service_review', 'usteer_job_status'],
        })
        self.assertEqual(acl['read']['uci'], ['wireless', 'usteer'])
        self.assertEqual(acl['write'], {'ubus': {'easywrt.addons': ['usteer_service_apply']}})
        self.assertNotIn('easywrt.aps', json.dumps(acl))
        self.assertNotIn('adguard', json.dumps(acl))
        methods = acl['read']['ubus']['easywrt.addons'] + acl['write']['ubus']['easywrt.addons']
        for generic in ('service_state', 'service_review', 'service_apply', 'job_status'):
            self.assertNotIn(generic, methods)
        write_methods = {
            'prepare', 'confirm', 'upgrade', 'revoke', 'remove', 'log', 'reboot', 'backup', 'rollback', 'kick_client',
            'wifi_save', 'wifi_remove', 'group_save', 'group_remove', 'deploy_apply', 'deploy_confirm',
        }
        self.assertFalse(write_methods & set(sum(acl['read']['ubus'].values(), [])))


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class ProfilesRpcTest(unittest.TestCase):
    def test_roams_reads_only_lookout_moves(self):
        for exe in BINS:
            with self.subTest(exe=exe), tempfile.TemporaryDirectory() as folder:
                tmp = Path(folder)
                source = (SHARE / 'rpcd/ucode/easywrt.uc').read_text()
                self.assertNotIn('/etc/easywrt-aps', source)
                source = source.replace('/tmp/lookout/state.json', str(tmp / 'state.json'))
                source = source.replace("return { 'easywrt':", "const obj = { 'easywrt':")
                script = tmp / 'profiles.uc'
                script.write_text(source + "\nprint(obj['easywrt'][ARGV[0]].call({args: json(ARGV[1])}));")

                def run(method='roams', **args):
                    return json.loads(subprocess.check_output(
                        [exe, '-L', str(exe.parent / '*.so'), script, method, json.dumps(args)]))

                mac = '02:aa:bb:cc:dd:ee'
                self.assertEqual(run(), {})
                (tmp / 'state.json').write_text(json.dumps({
                    'ts': 20,
                    'nodes': [{'id': 'a', 'name': 'Office'}, {'id': 'b', 'name': 'Den'}],
                    'devices': [{'mac': mac, 'dns': 'private', 'roams': [[15, 'a', 'b'], [17, 'a', 'a'], [21, 'b', 'a']]}],
                }))
                self.assertEqual(run(), {'ts': 20, 'moves': [
                    {'ts': 15, 'mac': mac.upper(), 'from': 'Office', 'to': 'Den'}]})
                root_source = source.replace("const obj = { 'easywrt':", "const root = { 'easywrt':")
                root_script = tmp / 'root.uc'
                root_script.write_text(root_source + "\nprint(join(',', sort(keys(root['easywrt']))));")
                self.assertEqual(subprocess.check_output(
                    [exe, '-L', str(exe.parent / '*.so'), root_script]).decode(), 'dependencies,health,roams,wake,wol_status')


if __name__ == '__main__':
    unittest.main()
