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
                marker.touch()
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
                marker.unlink()
                subprocess.run(['sh', '-c', relocate('etc/init.d/easywrt-activity') + '\nstop_service'], check=True)
                self.assertFalse(cache.exists())
