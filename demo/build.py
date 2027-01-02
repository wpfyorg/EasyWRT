"""Build the static demo from the router's actual LuCI views."""
from pathlib import Path
import json
import re
import shutil

here = Path(__file__).resolve().parent
assets = here.parent / 'overlay/www/luci-static'
out = here.parent / 'dist/demo'
out.mkdir(parents=True, exist_ok=True)
shutil.copytree(assets / 'easywrt', out / 'easywrt', dirs_exist_ok=True)
for css in (assets / 'resources/cortex').glob('*.css'):
    shutil.copy(css, out)
shutil.copy(here / 'index.html', out)
shutil.copy(here / 'theme.js', out)

# Resolve LuCI's require directives at build time. No runtime loader or eval.
modules = {}


def bundle(name):
    if name in modules or '.' not in name:
        return
    source = (assets / 'resources' / (name.replace('.', '/') + '.js')).read_text()
    args = []
    for dep, alias in re.findall(r"^'require ([\w.]+)(?: as (\w+))?';", source, re.M):
        bundle(dep)
        args.append(f"const {alias or dep} = modules['{dep}'];")
    modules[name] = f"modules['{name}'] = (() => {{\n" + '\n'.join(args) + '\n' + source + '\n})();\n'


# Optional modules replaced by the demo stubs; views load them through L.require.
for name in ('cortex.activity', 'cortex.accesspoints', 'cortex.nlbw', 'cortex.history', 'cortex.hardware', 'cortex.regions', 'cortex.speedtest', 'cortex.latency', 'cortex.storage', 'cortex.cloud'):
    bundle(name)

menu = {}
for path in sorted((here.parent / 'overlay/usr/share/luci/menu.d').glob('*.json')):
    menu.update(json.loads(path.read_text()))


def menu_order(route):
    parts = route.split('/')
    return [menu.get('/'.join(parts[:i]), {}).get('order', 0) for i in range(2, len(parts) + 1)]


pages = {}
for route in sorted(menu, key=menu_order):
    item = menu[route]
    if item['action']['type'] != 'view':
        continue
    module = 'view.' + item['action']['path'].replace('/', '.')
    bundle(module)
    title = item.get('title') or ('Guided setup' if route == 'admin/settings/onboarding' else 'Channel AI')
    pages[route.removeprefix('admin/')] = [title, module]
for route, title in (('status/logs/syslog', 'System Log'), ('status/logs/dmesg', 'Kernel Log')):
    pages[route] = [title, 'demo.logs']

(out / 'demo.js').write_text((here / 'demo.js').read_text() + '\nconst pages = ' + json.dumps(pages) + ';\n'
                              + (here / 'sample.js').read_text() + '\n' + ''.join(modules.values()) + '\nstart();\n')
print(out)
