"""Per-client blocked services against a local fake of the AdGuard Home HTTP API."""
import copy
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_protection_rpc import BINS, ProtectionFixture

SERVICES = [
    {'id': 'tiktok', 'name': 'TikTok', 'group_id': 'social_network', 'icon_svg': 'PHN2Zz4=', 'rules': ['||tiktok.com^']},
    {'id': 'youtube', 'name': 'YouTube', 'group_id': 'streaming', 'icon_svg': 'PHN2Zz4=', 'rules': ['||youtube.com^']},
]
PHONE = {
    'name': 'Phone', 'ids': ['192.0.2.10', 'aa:bb:cc:dd:ee:ff'], 'tags': ['device_phone'],
    'upstreams': ['https://dns.example/private'], 'use_global_settings': False,
    'filtering_enabled': True, 'parental_enabled': True, 'safebrowsing_enabled': False,
    'safe_search': {'enabled': True, 'bing': True, 'youtube': False},
    'use_global_blocked_services': True, 'blocked_services': ['youtube'],
    'blocked_services_schedule': {'time_zone': 'Europe/Paris', 'mon': {'start': 0, 'end': 86399999}},
    'ignore_querylog': True, 'ignore_statistics': False,
    'upstreams_cache_size': 4294967295, 'upstreams_cache_enabled': True, 'future_field': {'keep': [1, None, 'é']},
}


class FakeAdGuard(HTTPServer):
    def __init__(self):
        super().__init__(('127.0.0.1', 0), Handler)
        self.catalog = {'blocked_services': SERVICES, 'groups': [{'id': 'streaming'}]}
        self.clients = [copy.deepcopy(PHONE), {**copy.deepcopy(PHONE), 'name': 'LAN', 'ids': ['192.0.2.0/24']}]
        self.updates = []


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, value):
        self.send_response(code)
        self.end_headers()
        self.wfile.write(json.dumps(value).encode())

    def do_GET(self):
        path = self.path.removeprefix('/control/')
        if path == 'blocked_services/all' and self.server.catalog is not None:
            return self.reply(200, self.server.catalog)
        if path == 'clients':
            return self.reply(200, {'clients': self.server.clients, 'auto_clients': []})
        if path == 'status':
            return self.reply(200, {'protection_enabled': True})
        self.reply(404, {})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path != '/control/clients/update':
            return self.reply(404, {})
        self.server.updates.append(body)
        self.server.clients = [body['data'] if c['name'] == body['name'] else c for c in self.server.clients]
        self.reply(200, {})

    def log_message(self, *args):
        pass


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so and socket.so')
class BlockedServicesTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.agh = FakeAdGuard()
        threading.Thread(target=self.agh.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(self.agh.server_close)
        self.addCleanup(self.agh.shutdown)
        self.fx = ProtectionFixture(Path(folder.name), BINS[0], installed=True)
        self.fx.write_config(port=self.agh.server_port)

    def configure(self, action, value):
        return self.fx.call('configure', user='', password='', action=action, value=value)

    def save(self, **value):
        return self.configure('client_services', json.dumps(value))

    def client(self, name='Phone'):
        return next(c for c in self.fx.call('snapshot', user='', password='')['clients'] if c['name'] == name)

    def test_catalog_accepts_wrapped_and_bare_lists_without_icons_or_rules(self):
        self.assertEqual(self.fx.call('services', user='', password=''), {'services': [
            {'id': 'tiktok', 'name': 'TikTok', 'group': 'social_network'},
            {'id': 'youtube', 'name': 'YouTube', 'group': 'streaming'}]})
        self.agh.catalog = [{'id': 'tiktok', 'name': 'TikTok'}, {'id': 'zoom'}, {'name': 'No ID'}, 'text', None]
        self.assertEqual(self.fx.call('services', user='', password=''), {'services': [
            {'id': 'tiktok', 'name': 'TikTok', 'group': ''}, {'id': 'zoom', 'name': 'zoom', 'group': ''}]})
        self.assertEqual(self.save(name='Phone', **{'global': False}, services=['zoom']), {'ok': True})

    def test_catalog_unavailable_is_unsupported_and_writes_nothing(self):
        for catalog in (None, {}, {'blocked_services': None}):
            with self.subTest(catalog=catalog):
                self.agh.catalog = catalog
                self.assertEqual(self.fx.call('services', user='', password=''), {'error': 'unsupported'})
                self.assertEqual(self.save(name='Phone', **{'global': False}, services=['tiktok']),
                                 {'error': 'unsupported'})
        self.assertEqual(self.agh.updates, [])

    def test_custom_list_changes_only_the_two_service_fields(self):
        self.assertEqual(self.save(name='Phone', **{'global': False}, services=['tiktok', 'youtube', 'tiktok']),
                         {'ok': True})
        self.assertEqual(self.agh.updates, [{'name': 'Phone', 'data': {
            **PHONE, 'use_global_blocked_services': False, 'blocked_services': ['tiktok', 'youtube']}}])
        client = self.client()
        self.assertEqual((client['globalServices'], client['services']), (False, ['tiktok', 'youtube']))
        self.assertEqual(self.save(name='Phone', **{'global': False}, services=[]), {'ok': True})
        self.assertEqual(self.agh.updates[-1]['data']['blocked_services'], [])

    def test_reverting_to_global_changes_only_the_flag(self):
        self.agh.clients[0]['use_global_blocked_services'] = False
        self.assertEqual(self.save(name='Phone', **{'global': True}), {'ok': True})
        self.assertEqual(self.agh.updates, [{'name': 'Phone', 'data': PHONE}])
        self.assertTrue(self.client()['globalServices'])

    def test_client_without_a_saved_list_can_be_edited(self):
        self.agh.clients[0]['blocked_services'] = None
        self.assertEqual(self.client()['services'], [])
        self.assertEqual(self.save(name='Phone', **{'global': False}, services=['tiktok']), {'ok': True})

    def test_rejected_requests_write_nothing(self):
        custom = {'global': False, 'services': ['tiktok']}
        cases = [
            ({'name': 'Phone', 'global': False, 'services': ['tiktok', 'unknown']}, 'service'),
            ({'name': 'Phone', 'global': False, 'services': [1]}, 'service'),
            ({'name': 'Missing', **custom}, 'missing'),
            ({'name': 'LAN', **custom}, 'unsupported'),
            ({'name': 'LAN', 'global': True}, 'unsupported'),
            ({'name': '', **custom}, 'invalid'),
            ({'name': 'Pho\nne', **custom}, 'invalid'),
            ({'name': 'x' * 257, **custom}, 'invalid'),
            ({'name': 'Phone'}, 'invalid'),
            ({'name': 'Phone', 'global': False}, 'invalid'),
            ({'name': 'Phone', 'global': False, 'services': 'tiktok'}, 'invalid'),
            ({'name': 'Phone', 'services': ['tiktok']}, 'invalid'),
            ({'name': 'Phone', 'global': False, 'services': ['x' * 17000]}, 'invalid'),
        ]
        for value, error in cases:
            with self.subTest(value=str(value)[:80]):
                self.assertEqual(self.save(**value), {'error': error})
        for raw in ('', 'not json', '[]', 'null'):
            with self.subTest(raw=raw):
                self.assertEqual(self.configure('client_services', raw), {'error': 'invalid'})
        self.assertEqual(self.agh.updates, [])

    def test_parental_controls_clients_are_not_changed_here(self):
        name = 'easywrt-parental:kid'
        self.agh.clients.append({**PHONE, 'name': name, 'ids': ['02:00:00:00:00:01', '192.0.2.9']})
        self.assertEqual(self.configure('pause', name), {'error': 'managed'})
        self.assertEqual(self.configure('resume', name), {'error': 'managed'})
        self.assertEqual(self.save(name=name, **{'global': True}), {'error': 'managed'})
        self.assertEqual(self.agh.updates, [])

    def test_paused_client_is_rejected_and_resume_restores_its_services(self):
        self.assertEqual(self.save(name='Phone', **{'global': False}, services=['tiktok']), {'ok': True})
        before = copy.deepcopy(self.agh.clients[0])
        self.assertEqual(self.configure('pause', 'Phone'), {'ok': True})
        journal = self.fx.tmp / 'etc/adguardhome/.easywrt-pauses.json'
        saved, count = journal.read_text(), len(self.agh.updates)
        for value in ({'global': False, 'services': ['youtube']}, {'global': True}):
            self.assertEqual(self.save(name='Phone', **value), {'error': 'paused'})
        self.assertEqual((journal.read_text(), len(self.agh.updates)), (saved, count))
        self.assertEqual(self.configure('resume', 'Phone'), {'ok': True})
        self.assertEqual(self.agh.clients[0], before)


if __name__ == '__main__':
    unittest.main()
