// Regenerate the offline recognition module from a trusted Lookout PR #76 checkout.
// node packaging/import-lookout.cjs /path/to/lookout
const fs = require('node:fs');
const path = require('node:path');
const root = process.argv[2];
// Do not silently label a different release (or modified JS) as the reviewed PR.
const hashes = {
  'router/www/device-rules.js': 'aff2c43eb3457e29b1bc51fe5fc5aae9874335b5430828ceb450ef32a5d2112e',
  'router/www/identity.js': '7c836fd769e7ac87e75632e78f02c2c3eaca07ca589fb725f2b69a92b3e89eba',
  'router/www/icons.js': 'ed336c0d6340a6c759acd0177a09fe5d3d8568e955e88546cb6ab1c1e858d7ce',
  LICENSE: 'c602e86ecfe1d8a64d2f4373170a51d0604b0f0b3f58292d36667067ec95478d'
};
function read(name) {
  const file = fs.readFileSync(path.join(root, name));
  if (require('node:crypto').createHash('sha256').update(file).digest('hex') !== hashes[name])
    throw new Error(`Unexpected Lookout source: ${name}`);
  return file.toString('utf8');
}
const license = read('LICENSE');
const target = path.join(__dirname, '../overlay');
const source = `// Based on lookout by Rohit Meshram (https://github.com/TheRohit/lookout)
// Modified for EasyWRT: local module scope, device rules and bundled marks only.
// PR #76, 263a6019d347a45df17fbcd8a24f34e06e2f554d. See /usr/share/easywrt/lookout-license.txt.
'use strict';
'require baseclass';
const registry = {};
${['device-rules','identity','icons'].map(n => read('router/www/' + n + '.js').replaceAll('window.LOOKOUT_', 'registry.LOOKOUT_')).join('\n')}
return baseclass.extend({
  classify: registry.LOOKOUT_IDENTITY.classify,
  apps: registry.LOOKOUT_APPS, brands: registry.LOOKOUT_BRAND,
  google: Array.from(registry.LOOKOUT_GOOGLE_G.matchAll(/<path style="fill:(#[0-9a-f]+)" d="([^"]+)"/gi),
    m => ({ fill: m[1], d: m[2] }))
});
`;
// Keep icon PNGs as static files so marks.js stays small on the eager path.
const marksDir = path.join(target, 'www/luci-static/easywrt/marks');
fs.mkdirSync(marksDir, { recursive: true });
const markBase = "const markBase = (typeof L !== 'undefined' && L.env && L.env.resource ? L.env.resource.replace(/\\/resources\\/?$/, '/easywrt/marks/') : '/luci-static/easywrt/marks/');\n";
const seen = new Map();
const embedded = source.replace(/"data:image\/png;base64,([A-Za-z0-9+/=]+)"/g, (_, b64) => {
  let name = seen.get(b64);
  if (!name) {
    const bytes = Buffer.from(b64, 'base64');
    name = require('node:crypto').createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '.png';
    seen.set(b64, name);
    fs.writeFileSync(path.join(marksDir, name), bytes);
  }
  return 'markBase + "' + name + '"';
}).replace("'require baseclass';\n", "'require baseclass';\n" + markBase);
fs.writeFileSync(path.join(target, 'www/luci-static/resources/cortex/marks.js'), embedded);
fs.writeFileSync(path.join(target, 'usr/share/easywrt/lookout-license.txt'), license);
