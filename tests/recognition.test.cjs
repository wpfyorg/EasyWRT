const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
function load(name, deps = {}) {
  const params = { baseclass: { extend: x => x }, _: x => x, ...deps };
  const source = fs.readFileSync(`${__dirname}/../overlay/www/luci-static/resources/cortex/${name}.js`, 'utf8');
  return new Function(...Object.keys(params), source)(...Object.values(params));
}
const marks = load('marks');
const data = load('data', { models: load('models'), rpc: { declare: () => () => null } });
const brands = load('brands', { marks, data });
const recognition = load('recognition', { marks, data, brands });
const accesspoints = load('accesspoints', { rpc: { declare: () => () => null } });

test('activity rankings use only native data and allow services without bundled logos', () => {
  const row = { name: 'Independent service', queries: 42 };
  assert.deepEqual(recognition.ranking({ available: true, apps: [row] }, 'apps'), [row]);
  assert.deepEqual(recognition.ranking({ available: true, stale: true, apps: [row] }, 'apps'), []);
  assert.ok(marks.apps.YouTube);
  assert.equal(marks.domains, undefined);
});

test('private MAC hostname recognition and manual overrides', () => {
  const c = { mac: '02:00:00:00:00:01', hostname: 'iPhone', vendor: 'Private' };
  assert.equal(recognition.identity(c).brand, 'apple');
  assert.ok(marks.brands.apple);
  assert.deepEqual(recognition.identity({ ...c, ident: { override: true } }), {});
});

test('model evidence, private addresses and explicit choices stay separate', () => {
  const mac = '02:11:22:33:44:55';
  const client = { mac, vendor: 'Samsung', model: 'Pixel 9 Pro XL' };
  const found = recognition.identity(client);
  assert.equal(found.brand, 'google');
  assert.equal(found.label, client.model);
  assert.equal(recognition.identity({ mac, vendor: 'Samsung' }).brand, null);
  assert.equal(recognition.identity({ mac, dev: { name: 'iPhone' }, ident: { dev_match: 'family' } }).brand, null);
  assert.equal(recognition.identity({ mac, model: 'SM-S928B' }).brand, 'samsung');
  assert.equal(recognition.identity({ mac, model: 'Mac16,12' }).family, 'MacBook Air');
  assert.equal(recognition.device({ ...client, ident: { alias: { icon: 'tablet' } } }), null);
  const alias = { name: 'Desk', model: 'iPad Pro', vendor: 'Apple' };
  const saved = recognition.identity({ ...client, name: alias.name, ident: { alias } },
    { devices: new Map([[mac, { name: 'Other', maker: 'Google', model: 'Pixel' }]]) });
  assert.equal(saved.label, alias.name);
  assert.equal(saved.brand, 'apple');
  assert.equal(saved.model, alias.model);
});

test('local model identifiers retain names and avoid unsupported variants', () => {
  const mac = '02:11:22:33:44:55';
  for (const [hostname, label, brand, ic] of [
    ['V2321', 'vivo T2 Pro 5G', 'vivo', 'phone'],
    ['LG-G8X', 'LG G8X ThinQ', 'lg', 'phone'],
    ['LM-G850', 'LG G8X ThinQ', 'lg', 'phone'],
    ['MiTV-AXS', 'Xiaomi Mi TV', 'xiaomi', 'tv'],
    ['MiTV-AXSO2.local', 'Xiaomi Mi TV', 'xiaomi', 'tv'],
    ['umbrel.local', 'Umbrel', null, 'server']
  ]) {
    const id = recognition.identity({ mac, hostname, vendor: 'Apple' });
    assert.deepEqual([id.label, id.brand, id.ic], [label, brand, ic], hostname);
  }
  assert.equal(data.localProduct('CPH2467.local').model, 'OnePlus Nord CE 3 Lite 5G');
  assert.equal(data.localProduct('2312DRA50I').model, 'Redmi Note 13 Pro 5G');
  assert.equal(data.localProduct('prefix-CPH2467'), null);
  for (const hostname of ['V23210', 'JMSC200A', 'lab-V2321', 'LG-G8X-backup'])
    assert.equal(data.localProduct(hostname), null);
  assert.equal(recognition.identity({ mac, hostname: 'JMSC200A' }).label, 'JMSC200A');
  assert.equal(recognition.identity({ mac, hostname: 'V2321', name: 'Kitchen', ident: { model: 'V2321' } }).label, 'Kitchen');
  assert.equal(data.vendorOf({ vendor: 'Apple', vendor_source: 'oui' }, mac), 'Private');
  assert.equal(data.vendorOf({ alias: { vendor: 'My maker' } }, mac), 'My maker');
});

test('manufacturer prefixes must agree with the exact catalog code', () => {
  for (const [hostname, label, ic] of [
    ['Samsung-SM-S928B.local', 'Samsung Galaxy S24 Ultra', 'phone'],
    ['samsung_SM-X710', 'Samsung Galaxy Tab S9', 'tablet'],
    ['OnePlus CPH2467', 'OnePlus Nord CE 3 Lite 5G', 'phone'],
    ['Xiaomi-2312DRA50I', 'Redmi Note 13 Pro 5G', 'phone']
  ]) {
    const id = recognition.identity({ hostname, mac: '02:00:00:00:00:01' });
    assert.deepEqual([id.label, id.ic], [label, ic], hostname);
  }
  for (const name of ['OPPO-CPH2467', 'Samsung-SM-X710-backup', 'Samsung-SM-R910'])
    assert.equal(data.localProduct(name), null);
});

const tapo = {
  camera: ['C200', 'C210', 'C220', 'C310', 'C320WS', 'C500', 'C510W', 'C520WS'],
  bulb: ['L510E', 'L530E'], plug: ['P100', 'P110'], hub: ['H100', 'H200']
};

test('Tapo factory names identify the product without the unit suffix', () => {
  for (const [icon, codes] of Object.entries(tapo)) for (const code of codes) {
    const hostname = `Tapo_${code}_aB12.local`;
    const id = recognition.identity({ hostname, mac: '02:00:00:00:00:01' });
    assert.deepEqual([id.brand, id.label, id.ic], ['tplink', 'Tapo ' + code, icon === 'camera' ? 'camera' : 'iot'], hostname);
    assert.equal(data.localProduct(id.model).model, id.model);
  }
  for (const name of ['C200', 'Tapo-C2000', 'Tapo-C200-backup', 'Tapo-C200-zzzz', 'Tapo'])
    assert.equal(data.localProduct(name), null);
});

test('collector distinguishes Tapo families and Samsung phone and tablet codes', t => {
  const bin = `${__dirname}/../.work/ctest/ucode`;
  if (!fs.existsSync(bin)) return t.skip('local ucode build unavailable');
  const cases = [
    ['Samsung-SM-S928B', 'android-phone', null], ['Samsung_SM-X710.local', 'android-tablet', null],
    ['Samsung-SM-R910', 'generic', null], ['Tapo-Unknown', 'iot', null]
  ];
  for (const [icon, codes] of Object.entries(tapo)) for (const code of codes)
    cases.push([`Tapo-${code}-ab12.local`, icon, 'Tapo ' + code]);
  require('node:child_process').execFileSync(bin, ['-L', `${__dirname}/../overlay/usr/share/ucode/*.uc`, '-e', `
    import { identify } from 'cortex.clientid.classify';
    for (let row in ${JSON.stringify(cases)}) {
      const id = identify({ mac: '02:00:00:00:00:01', dhcp: { hostname: row[0] } });
      assert(id.icon == row[1] && id.model == row[2], row[0]);
    }
  `]);
});

test('local model beats adapter, ties stay unresolved, unsupported services do not vote', () => {
  const c = { mac: '00:11:22:33:44:55', vendor: 'Samsung', hostname: 'Galaxy', model: 'Pixel 9' };
  assert.equal(recognition.identity(c).brand, 'google');
  assert.equal(recognition.identity({ ...c, ident: { identity_conflict: true } }).brand, null);
  assert.equal(recognition.identity({ ...c, ident: { alias: { vendor: 'Sony' } } }).brand, 'sony');
  assert.equal(recognition.identity({ ident: { services: ['_ipp._tcp'] } }).ic, 'printer');
  assert.equal(recognition.identity({ ident: { services: ['_raop._tcp'] } }).ic, 'unknown');
  const stale = { stale: true, devices: new Map([[c.mac, { maker: 'Google' }]]) };
  assert.equal(recognition.identity({ mac: c.mac }, stale).brand, null);
});

test('unnamed private phones and explicit names remain distinguishable', () => {
  const id = { class: 'phone', os: 'Android', private_mac: true };
  assert.equal(data.clientDisplay(id, null, null, '192.0.2.4'), 'Android Phone · 192.0.2.4');
  assert.equal(data.clientDisplay({ ...id, alias: { name: 'Work' } }, null, null, '192.0.2.4'), 'Work');
  assert.equal(recognition.glyph({ kind: 'generic', ident: { services: ['_ipps._tcp'] } }), 'printer');
  assert.equal(recognition.glyph({ kind: 'generic', ident: { class_conflict: true, services: ['_ipps._tcp'] } }), 'generic');
  assert.equal(recognition.glyph({ kind: 'generic', wireless: {} }), 'generic');
  assert.equal(recognition.identity({ ident: { alias: { name: 'Pixel' } } }).brand, null);
});

test('extended manufacturer marks use the requested size and never override glyphs', () => {
  const node = (tag, attrs) => ({ tag, attrs, appendChild() {} });
  const catalog = load('brands', { marks, data: { svgEl: node }, E: node });
  const r = load('recognition', { marks, data, brands: catalog });
  const c = { mac: '00:11:22:33:44:55', vendor: 'Reliance Jio', hostname: 'JMSC200A' };
  assert.equal(r.device(c, null, 19).attrs.width, 19);
  assert.equal(r.device({ ...c, ident: { alias: { class: 'tv' } } }), null);
  assert.equal(r.device({ ...c, mac: '02:11:22:33:44:55' }), null);
});

test('Google is four inline paths for both apps and clients; marks stay local', () => {
  const svgEl = (tag, attrs) => ({ tag, attrs, children: [], appendChild(n) { this.children.push(n); } });
  const r = load('recognition', { marks, brands, data: { ...data, svgEl }, E: (tag, attrs, children) => ({ tag, attrs, children }) });
  for (const logo of [r.app('google', 17), r.device({ model: 'Pixel 9' }, null, 17)]) {
    assert.equal(logo.tag, 'svg');
    assert.equal(logo.attrs.width, 17);
    assert.equal(logo.children.length, 4);
    assert.equal(new Set(logo.children.map(n => n.attrs.fill)).size, 4);
    assert.ok(logo.children.every(n => n.tag === 'path' && /^m/i.test(n.attrs.d)));
  }
  assert.deepEqual(r.app('Unknown Service').children, ['UN']);
  for (const mark of [...Object.values(marks.apps), ...Object.values(marks.brands)])
    if (mark.img) {
      assert.match(mark.img, /^\/luci-static\/easywrt\/marks\/[0-9a-f]{12}\.png$/);
      assert.ok(fs.existsSync(`${__dirname}/../overlay/www${mark.img}`), mark.img);
    }
});

test('image marks lazy-load and fall back cleanly when a request fails', () => {
  const node = (tag, attrs, children = []) => ({ tag, attrs, children, parentNode: null,
    appendChild(child) { this.children.push(child); } });
  const parent = () => ({ kids: [], replaceChild(next, old) { this.kids = this.kids.map(k => k === old ? next : k); },
    removeChild(old) { this.kids = this.kids.filter(k => k !== old); } });
  const svgEl = (tag, attrs) => node(tag, attrs);
  const E = (tag, attrs, children) => node(tag, attrs, children);
  const r = load('recognition', { marks, brands, data: { ...data, svgEl }, E });
  const img = r.app('Disney+', 20);
  assert.equal(img.tag, 'img');
  assert.equal(img.attrs.loading, 'lazy');
  assert.equal(img.attrs.decoding, 'async');
  assert.equal(typeof img.onerror, 'function');
  const p = parent();
  p.kids = [img];
  img.parentNode = p;
  img.onerror();
  assert.deepEqual(p.kids, []);
  const withPath = { ...marks, apps: { ...marks.apps, Test: { img: '/luci-static/easywrt/marks/000000000000.png', p: 'M0 0h24v24H0z' } } };
  const r2 = load('recognition', { marks: withPath, brands, data: { ...data, svgEl }, E });
  const fallbackImg = r2.app('Test', 20);
  const p2 = parent();
  p2.kids = [fallbackImg];
  fallbackImg.parentNode = p2;
  fallbackImg.onerror();
  assert.equal(p2.kids.length, 1);
  assert.equal(p2.kids[0].tag, 'span');
  assert.equal(p2.kids[0].children[0].children[0].attrs.d, 'M0 0h24v24H0z');
});

test('client glyphs use inline symbols only for actual SVG symbols', () => {
  const ns = 'http://www.w3.org/2000/svg';
  let target = { namespaceURI: ns, localName: 'symbol' };
  const document = {
    getElementById: key => key === 'd-phone' && target,
    createElementNS: () => ({ setAttribute(k, v) { this[k] = v; }, appendChild(child) { this.child = child; } })
  };
  const data = load('data', { document, L: { env: { resource: '/prefix/luci-static/resources/' } }, rpc: { declare: () => () => null } });
  assert.equal(data.icon('d-phone').child.href, '#d-phone');
  target = { localName: 'div' };
  assert.equal(data.icon('d-phone').child.href, '/prefix/luci-static/easywrt/icons.svg?v=0#d-phone');
  assert.equal(data.deviceArt('phone').child.href, '/prefix/luci-static/easywrt/devices.svg?v=0#p-phone');
  assert.equal(data.artName('laptop', { os: 'Windows' }), 'laptop-windows');
  assert.equal(data.artName('desktop', { model: 'Mac mini' }), 'mini');
  assert.equal(data.artName('server'), 'nas');
  assert.equal(data.artName('switch'), 'switch');
  assert.equal(data.artName('watch'), 'watch');
});

test('device pictures follow kind, brand and names; brand marks go on the picture', () => {
  const mac = '02:11:22:33:44:55';
  const art = (c) => data.artName(c.kind || recognition.glyph(c), c, recognition.mark(c)?.key);
  for (const [c, name] of [
    [{ hostname: 'iPhone' }, 'iphone'], [{ hostname: 'Redmi-Note-12' }, 'phone-xiaomi'], [{ model: 'SM-S928B' }, 'phone-samsung'],
    [{ hostname: 'OnePlus-Nord' }, 'phone-oppo'], [{ kind: 'phone', hostname: 'realme-GT' }, 'phone-oppo'], [{ hostname: 'V2321' }, 'phone-vivo'],
    [{ kind: 'phone', hostname: 'HONOR-X9b' }, 'phone-huawei'], [{ model: 'Pixel 9 Pro' }, 'phone-pixel'], [{ hostname: 'LG-G8X' }, 'phone-back'],
    [{ kind: 'phone' }, 'phone'], [{ model: 'MacBookPro18,1' }, 'macbook'], [{ model: 'Macmini9,1' }, 'mini'], [{ model: 'iPad13,1' }, 'ipad'],
    [{ model: 'AppleTV14,1' }, 'appletv'], [{ model: 'AudioAccessory5,1' }, 'homepod'], [{ hostname: 'desk-ThinkPad' }, 'laptop-lid'],
    [{ kind: 'laptop', hostname: 'DESKTOP-ABC', os: 'Windows' }, 'laptop-windows'], [{ hostname: 'Galaxy-Tab-S8' }, 'tablet-back'],
    [{ hostname: 'chromecast' }, 'stick'], [{ hostname: 'roborock-vacuum-a15' }, 'vacuum'], [{ hostname: 'yeelink-light-color1' }, 'bulb'],
    [{ hostname: 'tapo-p100' }, 'plug'], [{ hostname: 'shelly1pm-1234' }, 'switch-wall'], [{ hostname: 'hue-bridge' }, 'hub'],
    [{ hostname: 'washing-machine' }, 'washer'], [{ hostname: 'dishwasher' }, 'dishwasher'], [{ hostname: 'zhimi-airpurifier-ma4' }, 'purifier'],
    [{ kind: 'server', hostname: 'docker-host' }, 'docker'], [{ hostname: 'raspberrypi' }, 'mini'], [{ hostname: 'Kindle' }, 'ereader'],
    [{ hostname: 'ring-doorbell' }, 'doorbell'], [{ hostname: 'Echo-Show' }, 'display'], [{ hostname: 'Nintendo-Switch' }, 'console'],
    [{ kind: 'router', hostname: 'deco-x20' }, 'mesh'], [{ hostname: 'some-thing' }, 'unknown'], [{ kind: 'phone', hostname: 'kettle' }, 'phone']
  ]) assert.equal(art({ mac, ...c }), name, JSON.stringify(c));
  assert.equal(recognition.mark({ mac, hostname: 'DESKTOP-ABC', kind: 'laptop' }), null);
  assert.equal(recognition.mark({ mac, hostname: 'iPhone', gateway: true }), null);
  assert.equal(brands.path('Roborock'), null);
  assert.equal(brands.path('Microsoft').d[0], marks.brands.windows.p);
  assert.equal(brands.path('Google').box, 48);
  const svgEl = (tag) => ({ tag, attrs: {}, kids: [], setAttribute(k, v) { this.attrs[k] = v; }, appendChild(x) { this.kids.push(x); } });
  const saved = global.document;
  global.document = { createElementNS: (ns, tag) => svgEl(tag) };
  try {
    const m = data.artMark('iphone', brands.path('Apple'));
    assert.equal(m.attrs.viewBox, '0 0 40 40');
    assert.equal(m.kids[0].attrs.fill, '#d9dde2');
    assert.equal(m.kids[0].kids[0].attrs.d, marks.brands.apple.p);
    assert.equal(data.artMark('bulb', brands.path('Apple')), null);
    assert.equal(data.artMark('iphone', null), null);
  } finally { global.document = saved; }
});

test('multiple remote radios merge by host; only current, unambiguous clients appear', () => {
  const mac = '02:00:00:00:00:01', client = '02:00:00:00:00:02';
  const a = '192.0.2.1#ap0', b = '192.0.2.1#ap1', c = '192.0.2.2#ap0';
  const radios = { [a]: {}, [b]: {}, [c]: {} }, hosts = { [mac]: { ipaddrs: ['192.0.2.1'] } };
  const saved = { aps: [{ mac, name: 'Study' }] };
  const links = { [client]: { [a]: { connected: false }, [b]: { connected: true } } };
  const result = () => accesspoints.merge(saved, radios, links, hosts).aps;
  assert.equal(result().length, 2);
  assert.equal(result()[0].name, 'Study');
  assert.equal(result()[0].clients[0].mac, client);
  links[client][c] = { connected: true };
  assert.equal(result().flatMap(ap => ap.clients).length, 0);
  assert.equal(accesspoints.merge(saved).aps[0].online, false);
});

test('collector does not assign Amazon brand to _amzn-alexa._tcp and recognizes Archer routers', t => {
  const bin = `${__dirname}/../.work/ctest/ucode`;
  if (!fs.existsSync(bin)) return t.skip('local ucode build unavailable');
  require('node:child_process').execFileSync(bin, ['-L', `${__dirname}/../overlay/usr/share/ucode/*.uc`, '-e', `
    import { identify } from 'cortex.clientid.classify';
    const sb = identify({
      mac: '02:00:00:00:00:10',
      dhcp: { hostname: 'Soundbar' },
      mdns: { services: {
        '_airplay._tcp': { txt: { model: 'SB-900' } },
        '_googlecast._tcp': {},
        '_amzn-alexa._tcp': {}
      } }
    });
    assert(sb.class == 'speaker' && sb.icon == 'speaker' && sb.brand == null && !sb.class_conflict, 'alexa soundbar');
    const echo = identify({
      mac: '02:00:00:00:00:11',
      dhcp: { hostname: 'Echo-Dot' },
      mdns: { services: { '_amzn-alexa._tcp': {} } }
    });
    assert(echo.class == 'speaker' && echo.icon == 'echo' && echo.brand == 'amazon', 'amazon echo hostname');
    const echoDefault = identify({
      mac: '02:00:00:00:00:13',
      dhcp: { hostname: 'amazon-a1b2c3d4' },
      mdns: { services: { '_amzn-alexa._tcp': {} } }
    });
    assert(echoDefault.class == 'speaker' && echoDefault.icon == 'echo' && echoDefault.brand == 'amazon', 'amazon default hostname');
    const echoOui = identify({
      mac: '00:11:22:33:44:55',
      oui: { vendor: 'Amazon', source: 'oui' },
      dhcp: { hostname: 'Kitchen' },
      mdns: { services: { '_amzn-alexa._tcp': {} } }
    });
    assert(echoOui.class == 'speaker' && echoOui.icon == 'echo' && echoOui.brand == 'amazon', 'amazon echo oui');
    const archer = identify({
      mac: '02:00:00:00:00:12',
      dhcp: { hostname: 'Archer-AX55', prl: [1,3,6,15,31,33,43,44,46,47,119,121,249,252] }
    });
    assert(archer.class == 'network' && archer.icon == 'router', 'archer router');
  `]);
});

test('build ignores shared wildcard ISP PTR hints and prefers DHCP lease hostnames', () => {
  const snap = data.build({
    board: {}, info: {}, ifaces: [], devices: {}, radios: [], wifaces: [], ports: [], fdb: {}, netcfg: {},
    hints: {
      '02:00:00:00:00:01': { name: 'customer.pop1.isp.example.net', ipaddrs: ['192.168.1.10'], ip6addrs: ['2001:db8::1'] },
      '02:00:00:00:00:02': { name: 'customer.pop1.isp.example.net', ipaddrs: ['192.168.1.11'], ip6addrs: ['2001:db8::2'] },
      '02:00:00:00:00:03': { name: 'nas.home.example', ipaddrs: ['192.168.1.12'], ip6addrs: [] },
      '02:00:00:00:00:04': { name: 'ptr-only.isp.example.net', ipaddrs: ['192.168.1.13'], ip6addrs: [] },
      '02:00:00:00:00:05': { name: 'living-room-phone.home', ipaddrs: ['192.168.1.14'], ip6addrs: [] }
    },
    leases: {
      dhcp_leases: [
        { macaddr: '02:00:00:00:00:04', ipaddr: '192.168.1.13', hostname: 'workstation' },
        { macaddr: '02:00:00:00:00:05', ipaddr: '192.168.1.14', hostname: 'android-0123456789abcdef' }
      ],
      dhcp6_leases: []
    },
    ident: { clients: {} }
  });
  const byMac = Object.fromEntries(snap.clients.map(c => [c.mac, c]));
  assert.equal(byMac['02:00:00:00:00:01'].hostname, undefined);
  assert.equal(byMac['02:00:00:00:00:02'].hostname, undefined);
  assert.equal(byMac['02:00:00:00:00:03'].hostname, 'nas.home.example');
  assert.equal(byMac['02:00:00:00:00:04'].hostname, 'workstation');
  assert.equal(byMac['02:00:00:00:00:05'].hostname, 'living-room-phone.home');
});
