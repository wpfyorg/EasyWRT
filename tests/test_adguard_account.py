"""Synthetic transaction tests. Never invoke router binaries or a real listener."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HELPER = Path(__file__).resolve().parents[1] / 'overlay/usr/libexec/easywrt-adguard-account'
CONFIG = ('http:\n  address: 0.0.0.0:3081\nusers:\n  - name: admin\n    password: $2a$10$' + 'A'*53 + '\ndns:\n  port: 53\n')


class Account(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cfg = self.root / 'config'
        self.cfg.write_text(CONFIG)
        self.access = self.root / 'private/access.json'
        (self.root / 'uuid').write_text('01234567-0123-4567-89ab-0123456789ab\n')
        (self.root / 'running').touch()
        script = HELPER.read_text()
        for path, fake in [('/etc/adguardhome/adguardhome.yaml', './config'),
                           ('/etc/easywrt-protection', './private'),
                           ('/etc/init.d/adguardhome', './init'),
                           ('/usr/bin/AdGuardHome', './check'),
                           ('/proc/sys/kernel/random/uuid', './uuid'),
                           ('/usr/bin/python3', sys.executable)]:
            script = script.replace(path, fake)
        # Deterministic stand-in for optional OpenWrt python3-bcrypt.
        script = script.replace('import bcrypt', '''import types
bcrypt = types.SimpleNamespace(gensalt=lambda n: n,
    hashpw=lambda p,n: b"$2b$10$"+b"B"*53 if len(p)==64 and n==10 else b"",
    checkpw=lambda p,h: h==b"$2b$10$"+b"B"*53)
import sys''')
        script = script.replace('export LC_ALL=C PATH=', 'export LC_ALL=C PATH=.:')
        self.executable('helper', script)
        self.executable('id', 'echo 0')
        self.executable('ip', 'echo "    inet 192.168.10.1/24 scope global br-lan"')
        self.executable('chown', 'exit 0')
        self.executable('stat', '''case "$3" in
            ./config) [ "$2" = '%u:%g' ] && echo 0:0 || echo adguardhome:600:1;;
            ./private) echo 0:700;; .) echo adguardhome:700;; *) echo 0:600:1;; esac''')
        self.executable('init', '''echo "$1" >> events
case "$1" in running) test -f running;; start) touch running;; stop) rm running;; esac''')
        self.executable('check', 'test ! -e invalid')
        self.executable('jsonfilter', f'''exec {sys.executable} -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2][2:]])' "$2" "$4"''')
        self.executable('curl', '''echo "$@" >> requests
case "$*" in
    *127.0.0.1:3081/control/status|*192.168.10.1:3081/control/status)
        if awk '/^users:/ {u=1; next} /^[^ ]/ {u=0} u && /^  - name:/ {found=1} END {exit !found}' config; then
            printf 403
        else
            printf 200
        fi;;
    *127.0.0.1:3081/control/profile|*192.168.10.1:3081/control/profile)
        read -r auth || exit 1
        name=$(awk '/- name: easywrt_/ {print $3}' config)
        printf '{"name":"%s"}' "$name" > "$8"
        test -e reject && printf 401 || printf 200;;
    *) exit 1;; esac''')

    def executable(self, name, body):
        path = self.root / name
        path.write_text('#!/bin/sh\n' + body)
        path.chmod(0o700)

    def invoke(self, action, success=False, *extra):
        result = subprocess.run(['./helper', action, *extra], cwd=self.root, capture_output=True, timeout=30)
        self.assertEqual(result.returncode == 0, success)
        self.assertEqual(result.stdout, b'ok\n' if success else b'')
        self.assertFalse(result.stderr)

    def test_roundtrip(self):
        self.invoke('create', True)
        data = json.loads(self.access.read_text())
        self.assertEqual(data['port'], 3081)
        self.assertEqual(self.access.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.access.parent.stat().st_mode & 0o777, 0o700)
        self.assertNotIn(data['password'], (self.root / 'requests').read_text())
        self.invoke('create')
        self.invoke('remove', True)
        self.assertEqual(self.cfg.read_text(), CONFIG)
        self.assertFalse(self.access.exists())

    def test_async_stop_on_disconnect(self):
        self.invoke('create', True)
        self.executable('init', '''case "$1" in
    running) test -f running;; start) touch running;; stop) touch stopping;; esac''')
        self.executable('sleep', 'if test -f stopping; then rm running stopping; fi')
        self.invoke('remove', True)
        self.assertEqual(self.cfg.read_text(), CONFIG)
        self.assertFalse(self.access.exists())
        self.assertTrue((self.root / 'running').exists())

    def test_only_router_owned_private_address(self):
        self.cfg.write_text(CONFIG.replace('0.0.0.0', '192.168.10.2'))
        self.invoke('create')
        self.assertFalse((self.root / 'requests').exists())
        self.cfg.write_text(CONFIG.replace('0.0.0.0', '192.168.10.1'))
        self.invoke('create', True)
        self.assertEqual(json.loads(self.access.read_text())['host'], '192.168.10.1')
        self.assertIn('--interface if!lo', (self.root / 'requests').read_text())
        self.invoke('remove', True)

    def test_changed_hash_not_removed(self):
        self.invoke('create', True)
        self.cfg.write_text(self.cfg.read_text().replace('B'*53, 'C'*53))
        (self.root / 'events').unlink()
        self.invoke('remove')
        self.assertFalse((self.root / 'events').exists())
        self.assertTrue(self.access.exists())

    def test_rollback(self):
        (self.root / 'reject').touch()
        self.invoke('create')
        self.assertEqual(self.cfg.read_text(), CONFIG)
        self.assertFalse(self.access.exists())
        self.assertTrue((self.root / 'running').exists())
        self.assertEqual((self.root / 'events').read_text().count('start'), 2)

    def test_reject_before_stop(self):
        for bad in [CONFIG.replace('0.0.0.0', 'example.com'), CONFIG+'users:\n', CONFIG.replace('  - name:', '  - alias:')]:
            self.cfg.write_text(bad)
            self.invoke('create')
        self.cfg.write_text(CONFIG)
        (self.root / 'invalid').touch()
        self.invoke('create')
        (self.root / 'invalid').unlink()
        (self.access.parent / '.account-lock').mkdir()
        self.invoke('create')
        self.assertFalse((self.root / 'events').exists())

    def test_remove_when_service_stopped_or_missing_daemon(self):
        self.invoke('create', True)
        (self.root / 'running').unlink()
        (self.root / 'requests').unlink()
        self.invoke('remove', True)
        self.assertEqual(self.cfg.read_text(), CONFIG)
        self.assertFalse(self.access.exists())
        self.assertFalse((self.root / 'requests').exists())
        (self.root / 'running').touch()
        self.invoke('create', True)
        (self.root / 'running').unlink()
        (self.root / 'init').unlink()
        (self.root / 'check').unlink()
        self.invoke('remove', True)
        self.assertEqual(self.cfg.read_text(), CONFIG)
        self.assertFalse(self.access.exists())

    def test_remove_without_config_only_forgets_managed_access(self):
        self.invoke('create', True)
        self.cfg.unlink()
        self.invoke('remove', True)
        self.assertFalse(self.access.exists())

    def test_first_user_and_last_user_roundtrip(self):
        first = 'http:\n  address: 127.0.0.1:3081\nusers:\ndns:\n  port: 53\n'
        self.cfg.write_text(first)
        (self.root / 'running').unlink()
        self.invoke('create', True, '--bootstrap')
        text = self.cfg.read_text()
        self.assertIn('  - name: easywrt_', text)
        self.invoke('remove', True)
        self.assertEqual(self.cfg.read_text(), first)

    def test_remove_keeps_other_users(self):
        original = ('http:\n  address: 0.0.0.0:3081\nusers:\n  - name: admin\n'
                    '    password: $2a$10$' + 'A'*53 + '\n  - name: family\n'
                    '    password: $2a$10$' + 'D'*53 + '\ndns:\n  port: 53\n')
        self.cfg.write_text(original)
        self.invoke('create', True)
        self.invoke('remove', True)
        self.assertEqual(self.cfg.read_text(), original)

    def test_bootstrap_provisions_admin_offline_before_first_start(self):
        userless = 'http:\n  address: 127.0.0.1:3081\nusers:\ndns:\n  port: 3053\n'
        self.cfg.write_text(userless)
        (self.root / 'running').unlink()
        self.invoke('create', True, '--bootstrap')
        text = self.cfg.read_text()
        self.assertIn('  - name: easywrt_', text)
        self.assertIn('127.0.0.1:3081', text)
        self.assertNotIn('0.0.0.0', text)
        self.assertTrue(self.access.exists())
        self.assertFalse((self.root / 'requests').exists())
        events = (self.root / 'events').read_text().splitlines() if (self.root / 'events').exists() else []
        self.assertNotIn('start', events)
        self.assertNotIn('stop', events)
        self.assertFalse((self.root / 'running').exists())

    def test_offline_remove_access_failure_restores_config(self):
        self.invoke('create', True)
        before = self.cfg.read_text()
        (self.root / 'running').unlink()
        self.executable('rm', '''case " $* " in *" ./private/access.json "*) exit 1;; esac
exec /bin/rm "$@"''')
        self.invoke('remove')
        self.assertEqual(self.cfg.read_text(), before)
        self.assertTrue(self.access.exists())
        self.assertFalse((self.root / 'running').exists())

    def test_bootstrap_adds_users_section_when_missing(self):
        no_users = 'http:\n  address: 127.0.0.1:3081\ndns:\n  port: 3053\n'
        self.cfg.write_text(no_users)
        (self.root / 'running').unlink()
        self.invoke('create', True, '--bootstrap')
        text = self.cfg.read_text()
        self.assertIn('users:', text)
        self.assertIn('  - name: easywrt_', text)
        self.assertTrue(self.access.exists())

    def test_bootstrap_refuses_existing_users_public_listener_and_running_service(self):
        cases = [
            ('existing user', CONFIG.replace('0.0.0.0:3081', '127.0.0.1:3081'), False),
            ('public listener', 'http:\n  address: 0.0.0.0:3081\nusers:\ndns:\n  port: 3053\n', False),
            ('running service', 'http:\n  address: 127.0.0.1:3081\nusers:\ndns:\n  port: 3053\n', True),
        ]
        for name, config, running in cases:
            with self.subTest(name=name):
                self.cfg.write_text(config)
                if running:
                    (self.root / 'running').touch()
                elif (self.root / 'running').exists():
                    (self.root / 'running').unlink()
                for p in [self.root / 'events', self.root / 'requests']:
                    if p.exists():
                        p.unlink()
                if self.access.exists():
                    self.access.unlink()
                self.invoke('create', False, '--bootstrap')
                self.assertEqual(self.cfg.read_text(), config)
                self.assertFalse(self.access.exists())
                self.assertFalse((self.root / 'requests').exists())

    def test_online_create_requires_protected_listener_not_userless_200(self):
        userless = 'http:\n  address: 127.0.0.1:3081\nusers:\ndns:\n  port: 3053\n'
        self.cfg.write_text(userless)
        (self.root / 'running').touch()
        self.invoke('create')
        self.assertEqual(self.cfg.read_text(), userless)
        self.assertFalse(self.access.exists())
        events = (self.root / 'events').read_text().splitlines()
        self.assertNotIn('stop', events)
        self.assertNotIn('start', events)

    def seed_managed(self, config, host='127.0.0.1', port=3081):
        user = 'easywrt_' + 'a' * 32
        password = 'b' * 64
        self.cfg.write_text(config)
        self.access.parent.mkdir(mode=0o700, exist_ok=True)
        self.access.write_text(
            '{"user":"%s","password":"%s","managed":true,"host":"%s","port":%s}\n'
            % (user, password, host, port))
        self.access.chmod(0o600)
        return user

    def managed_config(self, address='127.0.0.1:3081'):
        return ('http:\n  address: ' + address + '\nusers:\n  - name: easywrt_' + 'a' * 32 +
                '\n    password: $2b$10$' + 'B' * 53 + '\ndns:\n  port: 53\n')

    def reset_io(self):
        for name in ('events', 'requests'):
            path = self.root / name
            if path.exists():
                path.unlink()

    def test_final_admin_removal_fails_closed_before_stop_or_write(self):
        cases = [
            ('online loopback', '127.0.0.1:3081', '127.0.0.1', True),
            ('online wildcard', '0.0.0.0:3081', '127.0.0.1', True),
            ('online LAN', '192.168.10.1:3081', '192.168.10.1', True),
            ('offline wildcard', '0.0.0.0:3081', '127.0.0.1', False),
            ('offline LAN', '192.168.10.1:3081', '192.168.10.1', False),
        ]
        for name, address, host, running in cases:
            with self.subTest(name=name):
                config = self.managed_config(address)
                self.seed_managed(config, host)
                self.reset_io()
                if running:
                    (self.root / 'running').touch()
                elif (self.root / 'running').exists():
                    (self.root / 'running').unlink()
                self.invoke('remove')
                self.assertEqual(self.cfg.read_text(), config)
                self.assertTrue(self.access.exists())
                events = (self.root / 'events').read_text().splitlines() if (self.root / 'events').exists() else []
                self.assertNotIn('stop', events)
                self.assertNotIn('start', events)
                self.assertFalse((self.root / 'requests').exists())

    def test_offline_loopback_final_admin_removal_is_allowed(self):
        config = self.managed_config('127.0.0.1:3081')
        user = self.seed_managed(config, '127.0.0.1')
        if (self.root / 'running').exists():
            (self.root / 'running').unlink()
        self.invoke('remove', True)
        self.assertNotIn(user, self.cfg.read_text())
        self.assertIn('users:\n', self.cfg.read_text())
        self.assertFalse(self.access.exists())
        self.assertFalse((self.root / 'requests').exists())
        self.assertFalse((self.root / 'running').exists())

    def test_bootstrap_accepts_empty_list_and_quoted_loopback(self):
        for address in ("'127.0.0.1:3081'", '"127.0.0.1:3081"', '127.0.0.1:3081'):
            with self.subTest(address=address):
                config = 'http:\n  address: ' + address + '\nusers: []\ndns:\n  port: 3053\n'
                self.cfg.write_text(config)
                if self.access.exists():
                    self.access.unlink()
                if (self.root / 'running').exists():
                    (self.root / 'running').unlink()
                self.reset_io()
                self.invoke('create', True, '--bootstrap')
                text = self.cfg.read_text()
                self.assertIn('  - name: easywrt_', text)
                self.assertNotIn('users: []', text)
                self.assertTrue(self.access.exists())
                self.assertFalse((self.root / 'requests').exists())
                events = (self.root / 'events').read_text().splitlines() if (self.root / 'events').exists() else []
                self.assertNotIn('start', events)
                self.assertNotIn('stop', events)

    def test_quoted_wildcard_bootstrap_is_rejected(self):
        config = 'http:\n  address: "0.0.0.0:3081"\nusers: []\ndns:\n  port: 3053\n'
        self.cfg.write_text(config)
        if (self.root / 'running').exists():
            (self.root / 'running').unlink()
        self.reset_io()
        self.invoke('create', False, '--bootstrap')
        self.assertEqual(self.cfg.read_text(), config)
        self.assertFalse(self.access.exists())
        self.assertFalse((self.root / 'requests').exists())

    def test_unsupported_config_forms_are_rejected_before_mutation(self):
        cases = [
            ('legacy bind_port', 'bind_port: 3081\nusers:\n  - name: admin\n    password: $2a$10$' + 'A' * 53 + '\n'),
            ('legacy bind_host', 'bind_host: 127.0.0.1\nbind_port: 3081\n'),
            ('ipv6 loopback', 'http:\n  address: \'[::1]:3081\'\nusers: []\n'),
            ('ipv6 wildcard', 'http:\n  address: "[::]:3081"\nusers: []\n'),
            ('missing host', 'http:\n  address: :3081\nusers: []\n'),
            ('mismatched quotes', 'http:\n  address: \'127.0.0.1:3081"\nusers: []\n'),
            ('users empty list remove', 'http:\n  address: 127.0.0.1:3081\nusers: []\n'),
        ]
        for name, config in cases:
            with self.subTest(name=name):
                action = 'remove' if name.startswith('users empty') else 'create'
                if action == 'remove':
                    self.seed_managed(config, '127.0.0.1')
                else:
                    self.cfg.write_text(config)
                    if self.access.exists():
                        self.access.unlink()
                if (self.root / 'running').exists():
                    (self.root / 'running').unlink()
                if action == 'create':
                    (self.root / 'running').touch()
                self.reset_io()
                self.invoke(action, False)
                self.assertEqual(self.cfg.read_text(), config)
                self.assertEqual(self.access.exists(), action == 'remove')
                self.assertFalse((self.root / 'requests').exists())
                self.assertFalse((self.root / 'events').exists())

        # Valid controls with the same prerequisites succeed.
        self.seed_managed(self.managed_config(), '127.0.0.1')
        if (self.root / 'running').exists():
            (self.root / 'running').unlink()
        self.reset_io()
        self.invoke('remove', True)
        self.assertFalse(self.access.exists())

        self.cfg.write_text(CONFIG)
        (self.root / 'running').touch()
        self.reset_io()
        self.invoke('create', True)
        self.assertTrue(self.access.exists())
