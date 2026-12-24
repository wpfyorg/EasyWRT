import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))


@unittest.skipUnless(BUILDS, 'requires local ucode builds with fs.so')
class ActivityTest(unittest.TestCase):
    def test_runner(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                marker = base / 'enabled'
                cache = base / 'cache'
                state = cache / 'state.json'
                runner = base / 'runner.uc'

                def relocate(path):
                    return ((ROOT / 'overlay' / path).read_text()
                            .replace('/etc/easywrt-activity/enabled', str(marker))
                            .replace('/tmp/easywrt-activity', str(cache)))

                runner.write_text(relocate('usr/libexec/easywrt-activity.uc').replace('sleep 2', 'sleep 1'))
                mock = base / 'logread'
                mock.write_text('#!/bin/sh\necho "$@" > args\ncat input\n')
                mock.chmod(0o700)
                ip = base / 'ip'
                ip.write_text('#!/bin/sh\n[ "$*" = "addr show" ] || exit 1\n'
                              'echo "    inet 192.168.1.1/24 brd 192.168.1.255 scope global br-lan"\n'
                              'echo "    inet6 fd00::2/64 scope global"\n')
                ip.chmod(0o700)

                def run(data):
                    (base / 'input').write_text(data)
                    subprocess.run([binary, '-L', str(binary.parent / '*.so'), runner],
                                   env=dict(os.environ, PATH=tmp + ':' + os.environ['PATH']),
                                   cwd=base, check=True, timeout=6)
                    if state.exists():
                        self.assertEqual((base / 'args').read_text().strip(), '-f -l 0')
                        self.assertEqual(cache.stat().st_mode & 0o777, 0o700)
                        self.assertEqual(state.stat().st_mode & 0o777, 0o600)
                        self.assertFalse((cache / 'state.json.new').exists())
                        return json.loads(state.read_text())

                def query(host, kind='A', addr='192.168.1.2'):
                    return f'Mon Jan 1 daemon.info dnsmasq[42]: query[{kind}] {host} from {addr}\n'

                self.assertIsNone(run(''))
                self.assertFalse((base / 'args').exists())
                marker.write_text('adguard')
                self.assertIsNone(run(query('wrong-marker.com')))
                self.assertFalse(cache.exists())
                marker.write_text('dnsmasq')
                first = run(query('Example.COM.') + query('example.com', 'AAAA', 'fd00::1') +
                            query('example.com', 'HTTPS', '172.16.1.1') + query('example.com', 'PTR') +
                            query('example.com', addr='8.8.8.8') + query('example.com', addr='127.0.0.1') +
                            ''.join(query(h) for h in ['a.local', 'a.lan', 'a.home.arpa', 'bad..com', 'printer']))
                self.assertEqual(first, dict(ts=first['ts'], since=first['since'], domains={'example.com': 3},
                                             total=3, dropped=0))
                second = run(''.join(query(f'h{i}.com') for i in range(2001)) + query('EXAMPLE.COM'))
                self.assertEqual(second['since'], first['since'])
                self.assertEqual(len(second['domains']), 2000)
                self.assertEqual(second['domains']['example.com'], 4)
                self.assertEqual((second['total'], second['dropped']), (2003, 2))
                state.unlink()
                probes = run(''.join(
                    query(host, kind, addr)
                    for host in ('google.com', 'microsoft.com', 'cloudflare.com', 'custom.org')
                    for kind in ('A', 'AAAA')
                    for addr in ('127.0.0.1', '::1', '192.168.1.1', 'fd00:0::2',
                                 '192.168.1.2', 'fd00::1')))
                self.assertEqual(probes['domains'], {
                    'google.com': 4, 'microsoft.com': 4, 'cloudflare.com': 4, 'custom.org': 4})
                self.assertEqual(probes['total'], 16)
                marker.unlink()
                subprocess.run(['sh', '-c', relocate('etc/init.d/easywrt-activity') + '\nstop_service'], check=True)
                self.assertFalse(cache.exists())

    def test_marker_and_storage_guards(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                marker, cache = base / 'enabled', base / 'cache'
                storage, preference, calls = base / 'storage.uc', base / 'storage.json', base / 'calls'
                runner = base / 'runner.uc'
                src = (ROOT / 'overlay/usr/libexec/easywrt-activity.uc').read_text()
                for old, new in (
                    ('/etc/easywrt-activity/enabled', str(marker)),
                    ('/etc/easywrt-activity/storage.json', str(preference)),
                    ('/usr/libexec/easywrt-storage.uc', str(storage)),
                    ('/tmp/easywrt-activity', str(cache)),
                    ('sleep 2', 'sleep 1'),
                    ('time() - state.ts >= 10', 'true'),
                    ('let nextSave = time() + 60;', 'let nextSave = 0;'),
                ):
                    src = src.replace(old, new)
                runner.write_text(src)
                mock = base / 'logread'
                mock.write_text('#!/bin/sh\necho "$@" > args\ncat input\n')
                mock.chmod(0o700)
                ip = base / 'ip'
                ip.write_text('#!/bin/sh\n[ "$*" = "addr show" ] || exit 1\n'
                              'echo "    inet 192.168.1.1/24 brd 192.168.1.255 scope global br-lan"\n')
                ip.chmod(0o700)
                query = 'Mon Jan 1 daemon.info dnsmasq[42]: query[A] example.com from 192.168.1.2\n'

                def run(data):
                    (base / 'input').write_text(data)
                    subprocess.run([binary, '-L', str(binary.parent / '*.so'), runner],
                                   env=dict(os.environ, PATH=tmp + ':' + os.environ['PATH']),
                                   cwd=base, check=True, timeout=6)
                    if cache.exists():
                        return json.loads((cache / 'state.json').read_text())

                self.assertIsNone(run(query))
                self.assertFalse(cache.exists())
                marker.write_text('garbage')
                self.assertIsNone(run(query))
                self.assertFalse(cache.exists())
                marker.write_text('adguard')
                self.assertIsNone(run(query))
                self.assertFalse(cache.exists())
                marker.write_text('dnsmasq')
                preference.write_text('{}')
                first = run(query)
                self.assertEqual(first['domains'], {'example.com': 1})
                self.assertFalse(calls.exists())
                storage.write_text(f'#!/bin/sh\necho "$1" >> "{calls}"\n')
                storage.chmod(0o755)
                (cache / 'state.json').unlink()
                second = run(query)
                self.assertEqual(second['domains'], {'example.com': 1})
                self.assertIn('restore', calls.read_text().splitlines())
                self.assertIn('checkpoint', calls.read_text().splitlines())


class DnsControlTest(unittest.TestCase):
    def test_explicit_configure_rollback_and_storage_guards(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            conf, cache = base / 'conf', base / 'cache'
            service, storage, log = base / 'service', base / 'storage.uc', base / 'querylog.json'
            calls_service, calls_storage = base / 'service.calls', base / 'storage.calls'
            fail_start, fail_clear = base / 'fail-start', base / 'fail-clear'
            src = (ROOT / 'overlay/usr/libexec/easywrt-dns-control').read_text()
            for old, new in (
                ('/etc/init.d/easywrt-activity', str(service)),
                ('/etc/easywrt-activity', str(conf)),
                ('/tmp/easywrt-activity', str(cache)),
                ('/usr/libexec/easywrt-storage.uc', str(storage)),
                ('/tmp/lib/adguardhome/data/querylog.json', str(log)),
            ):
                src = src.replace(old, new)
            control = base / 'dns-control'
            control.write_text(src)
            control.chmod(0o755)
            service_script = '#!/bin/sh\n' + f'echo "$1" >> "{calls_service}"\n' + f'[ "$1" != start ] || [ ! -f "{fail_start}" ] || exit 1\n' + 'exit 0\n'
            storage_script = '#!/bin/sh\n' + f'echo "$1" >> "{calls_storage}"\n' + f'[ "$1" != clear ] || [ ! -f "{fail_clear}" ] || exit 1\n' + 'exit 0\n'
            service.write_text(service_script)
            service.chmod(0o755)
            storage.write_text(storage_script)
            storage.chmod(0o755)

            def run(*args):
                return subprocess.run([str(control), *args], capture_output=True, text=True, timeout=5)

            def lines(path):
                return path.read_text().splitlines() if path.exists() else []

            self.assertNotEqual(run('bogus').returncode, 0)
            self.assertNotEqual(run('adguard').returncode, 0)
            self.assertFalse((conf / 'enabled').exists())
            self.assertEqual(lines(calls_service), [])

            log.write_text('{"keep":true}\n')
            self.assertEqual(run('dnsmasq').returncode, 0)
            self.assertEqual((conf / 'enabled').read_text().strip(), 'dnsmasq')
            self.assertEqual(cache.stat().st_mode & 0o777, 0o700)
            self.assertEqual(lines(calls_service), ['stop', 'start'])
            calls_service.unlink(missing_ok=True)
            self.assertEqual(run('dnsmasq').returncode, 0)
            self.assertEqual(lines(calls_service), [])

            self.assertEqual(run('adguard').returncode, 0)
            self.assertEqual((conf / 'enabled').read_text().strip(), 'adguard')
            self.assertEqual(log.read_text(), '{"keep":true}\n')
            self.assertEqual(lines(calls_service), ['stop', 'start'])
            calls_service.unlink(missing_ok=True)
            self.assertEqual(run('clear').returncode, 0)
            self.assertEqual((conf / 'enabled').read_text().strip(), 'adguard')
            self.assertTrue((cache / 'skip').exists())

            (conf / 'storage.json').write_text('{}')
            (conf / 'enabled').write_text('dnsmasq\n')
            (cache / 'state.json').write_text('{"keep":1}')
            storage.unlink()
            calls_service.unlink(missing_ok=True)
            self.assertEqual(run('adguard').returncode, 0)
            self.assertEqual((conf / 'enabled').read_text().strip(), 'adguard')
            self.assertEqual(lines(calls_service), ['stop', 'start'])
            self.assertFalse(calls_storage.exists())

            storage.write_text(storage_script)
            storage.chmod(0o755)
            (conf / 'enabled').write_text('dnsmasq\n')
            (cache / 'state.json').write_text('{"keep":1}')
            fail_clear.touch()
            calls_service.unlink(missing_ok=True)
            calls_storage.unlink(missing_ok=True)
            self.assertNotEqual(run('adguard').returncode, 0)
            self.assertEqual((conf / 'enabled').read_text().strip(), 'dnsmasq')
            self.assertEqual(lines(calls_storage), ['clear'])
            self.assertEqual(lines(calls_service), ['stop', 'start'])
            self.assertTrue((cache / 'state.json').exists())
            fail_clear.unlink()

            fail_start.touch()
            calls_service.unlink(missing_ok=True)
            self.assertNotEqual(run('adguard').returncode, 0)
            self.assertEqual((conf / 'enabled').read_text().strip(), 'dnsmasq')
            self.assertEqual(lines(calls_service), ['stop', 'start', 'start'])
            self.assertFalse(cache.exists())
            fail_start.unlink()

            calls_service.unlink(missing_ok=True)
            calls_storage.unlink(missing_ok=True)
            self.assertEqual(run('off').returncode, 0)
            self.assertFalse((conf / 'enabled').exists())
            self.assertFalse(cache.exists())
            self.assertEqual(lines(calls_service), ['stop'])
            self.assertEqual(lines(calls_storage), ['clear'])
            self.assertEqual(log.read_text(), '{"keep":true}\n')

class InitScriptTest(unittest.TestCase):
    def test_start_service_requires_explicit_valid_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            conf, cache = base / 'conf', base / 'cache'
            calls = base / 'calls'
            src = (ROOT / 'overlay/etc/init.d/easywrt-activity').read_text()
            src = src.replace('/etc/easywrt-activity', str(conf)).replace('/tmp/easywrt-activity', str(cache))
            script = base / 'init.sh'
            script.write_text(src + f'''
procd_open_instance() {{ echo open >> "{calls}"; }}
procd_set_param() {{ echo "$*" >> "{calls}"; }}
procd_close_instance() {{ echo close >> "{calls}"; }}
start_service
echo "start=$?" >> "{calls}"
''')

            def run():
                if calls.exists():
                    calls.unlink()
                subprocess.run(['sh', str(script)], check=True, timeout=5)
                return calls.read_text().splitlines()

            conf.mkdir()
            cache.mkdir(exist_ok=True)
            (cache / 'state.json').write_text('{}')
            out = run()
            self.assertEqual(out, ['start=0'])
            self.assertFalse(cache.exists())

            (conf / 'enabled').write_text('')
            cache.mkdir(exist_ok=True)
            out = run()
            self.assertEqual(out, ['start=0'])
            self.assertFalse(cache.exists())

            (conf / 'enabled').write_text('garbage')
            cache.mkdir(exist_ok=True)
            out = run()
            self.assertEqual(out, ['start=0'])
            self.assertFalse(cache.exists())

            (conf / 'enabled').write_text('dnsmasq\n')
            cache.mkdir(exist_ok=True)
            out = run()
            self.assertIn('open', out)
            self.assertIn('command /usr/bin/ucode /usr/libexec/easywrt-activity.uc', out)
            self.assertEqual(out[-1], 'start=0')
            self.assertTrue(cache.exists())

            (conf / 'enabled').write_text('adguard\n')
            cache.mkdir(exist_ok=True)
            out = run()
            self.assertIn('command /usr/bin/ucode /usr/libexec/easywrt-adguard.uc', out)
            self.assertEqual(out[-1], 'start=0')
