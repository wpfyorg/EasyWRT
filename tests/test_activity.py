import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
USR = ROOT / 'overlay/usr'
BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
if shutil.which('ucode'):
    BINS.append(Path(shutil.which('ucode')))


class ActivityTest(unittest.TestCase):
    def test_acl_and_catalog(self):
        acl = json.loads((USR / 'share/rpcd/acl.d/easywrt-activity.json').read_text())['easywrt-activity']
        self.assertEqual(acl['read'], {'ubus': {'easywrt.activity': ['snapshot']}})
        self.assertEqual(acl['write'], {'ubus': {'easywrt.activity': ['configure']}})
        subprocess.run(['python3', 'packaging/activity_catalog.py', '--check'], cwd=ROOT, check=True)

    @unittest.skipUnless(BINS, 'ucode required')
    def test_local_activity(self):
        for exe in BINS:
            with self.subTest(exe=exe), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                log, marker, cache = root/'log', root/'marker', root/'cache'
                def run(src, rpc=False):
                    src = (src.replace('/tmp/lib/adguardhome/data/querylog.json', str(log))
                           .replace('/etc/easywrt-activity/enabled', str(marker))
                           .replace('/tmp/easywrt-activity', str(cache))
                           .replace('/usr/share/easywrt/activity.json', str(USR/'share/easywrt/activity.json')))
                    if rpc:
                        src = src.split("return { 'easywrt.activity':")[0] + 'print(snapshot());'
                    else:
                        src = src.replace('for (let i = 0; i < 10 && !stopping; i++) sleep(1000);', 'break;')
                    script = root/'run.uc'
                    script.write_text(src)
                    res = subprocess.check_output([exe, '-L', str(exe.parent/'*.so'), script], timeout=5)
                    return json.loads(res) if rpc else None
                def snap(): return run((USR/'share/rpcd/ucode/easywrt-activity.uc').read_text(), True)
                def update(): run((USR/'libexec/easywrt-adguard.uc').read_text())
                def record(host, qt='A', blocked=False):
                    return json.dumps(dict(QH=host, QT=qt, IP='private address', Answer='sensitive', Result=dict(IsFiltered=blocked))) + '\n'
                self.assertFalse(snap()['enabled'])
                marker.write_text('adguard')
                log.write_text('not json\n' + record('cdn.googlevideo.com') + record('music.youtube.com') +
                               record('m.youtube.com', 'AAAA') + record('WWW.YouTube.com.', 'HTTPS') +
                               record('notyoutube.com') + record('a.test.co.in') + record('b.test.co.in') +
                               record('city.kawasaki.jp') + record('ad.doubleclick.net') +
                               record('test.com', blocked=True) + record('host.local') + record('example.com', 'TXT') +
                               record('abc.github.io') + record('abc.def.ck') + record('1.2.3.4') +
                               record('google.com').replace('private address', '127.0.0.1') +
                               record('microsoft.com', 'AAAA').replace('private address', '::1'))
                update(); update()
                state = cache/'state.json'
                self.assertNotIn('sensitive', state.read_text())
                self.assertNotIn('private address', state.read_text())
                self.assertEqual(state.stat().st_mode & 0o777, 0o600)
                doc = snap()
                self.assertTrue(doc['available'], doc)
                self.assertEqual(doc['total'], 11)
                self.assertEqual(doc['guard']['blocked'], 1)
                self.assertEqual(doc['guard']['queries'], 17)
                self.assertNotIn('google.com', state.read_text())
                self.assertNotIn('microsoft.com', state.read_text())
                apps = {r['name']: r['queries'] for r in doc['apps']}
                self.assertEqual(apps['YouTube'], 3)
                self.assertEqual(apps['YouTube Music'], 1)
                sites = {r['name']: r['queries'] for r in doc['sites']}
                self.assertEqual(sites['youtube.com'], 3)
                self.assertEqual(sites['test.co.in'], 2)
                self.assertNotIn('doubleclick.net', sites)
                for domain in ('city.kawasaki.jp', 'notyoutube.com', 'abc.github.io', 'abc.def.ck'):
                    self.assertIn(domain, sites)
                with log.open('a') as f: f.write(record('flipkart.com').rstrip())
                update(); self.assertEqual(snap()['total'], 11)
                with log.open('a') as f: f.write('\n')
                update(); self.assertEqual(snap()['total'], 12)
                log.rename(root/'old'); log.write_text(record('phonepe.com'))
                update(); self.assertEqual(snap()['total'], 13)
                state.unlink(); (cache/'skip').touch(); update(); self.assertEqual(snap()['total'], 0)
                marker.unlink(); self.assertFalse(snap()['available'])
