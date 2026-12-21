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
            ./private) echo 0:700;; *) echo 0:600:1;; esac''')
        self.executable('init', '''echo "$1" >> events
case "$1" in running) test -f running;; start) touch running;; stop) rm running;; esac''')
        self.executable('check', 'test ! -e invalid')
        self.executable('jsonfilter', f'''exec {sys.executable} -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2][2:]])' "$2" "$4"''')
        self.executable('curl', '''echo "$@" >> requests
case "$*" in
    *127.0.0.1:3081/control/status|*192.168.10.1:3081/control/status) printf 403;;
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

    def invoke(self, action, success=False):
        result = subprocess.run(['./helper', action], cwd=self.root, capture_output=True, timeout=8)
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
