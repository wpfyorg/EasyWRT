"""Build exact model facts from a local Google Play supported_devices.csv.

Only selected product families; exclude ambiguous identifiers and generic Android
names. No network requests or runtime CSV. See docs/identity.md.
"""
import csv
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

families = {
    'Samsung': (r'SM-[ASFMGXTP]\d{3}[A-Z0-9]{0,3}', r'Galaxy (?:[ASFMX]\d|Tab |Z |Note\d|XCover)'),
    'Vivo': (r'V2\d{3}[A-Z]?', r'(?:vivo )?(?:[VYXTZ]\d|iQOO )'),
    'Oppo': (r'CPH\d{4}', r'(?:OPPO )?(?:A\d|F\d|Reno|Find )'),
    'OnePlus': (r'(?:CPH|OPD|NE|LE|KB|IN|HD)\d{4}', r'(?:OnePlus )?(?:Nord|Pad |[789]\b|1\d\b)'),
    'Xiaomi': (r'2\d{3}[A-Z0-9]{4,8}[A-Z]', r'(?:Xiaomi |Mi )(?:\d|Pad )'),
    'Redmi': (r'2\d{3}[A-Z0-9]{4,8}[A-Z]', r'Redmi (?:Note |Pad |[AK]?\d)'),
    'POCO': (r'2\d{3}[A-Z0-9]{4,8}[A-Z]', r'POCO (?:[CXMF]\d|Pad)'),
    'realme': (r'RM[XP]\d{4}', r'realme (?:[CPX]?\d|Narzo|Pad|GT)'),
    'Jio': (r'LS1542QWN?', r'JioPhone Next$'),
}
makers = {'Oppo':'OPPO', 'Vivo':'vivo', 'Redmi':'Xiaomi', 'POCO':'Xiaomi'}
records = defaultdict(set)
with open(sys.argv[1], encoding='utf-16') as f:
    for row in csv.DictReader(f):
        key = row['Model'].strip().upper()
        records[key].add((row['Retail Branding'].strip(), ' '.join(row['Marketing Name'].split())))
models = {}
for code, variants in sorted(records.items()):
    if len(variants) != 1:
        continue
    brand, name = next(iter(variants))
    if brand not in families or not re.fullmatch(r'[a-zA-Z0-9 .+()-]{3,40}', name):
        continue
    spec, family = families[brand]
    if not re.fullmatch(spec, code) or not re.match(family, name, re.I):
        continue
    maker = makers.get(brand, brand)
    if not name.lower().startswith(brand.lower()) and not name.startswith(('Mi ', 'iQOO')):
        name = maker + ' ' + name
    kind = 'tablet' if re.search(r'\b(?:tab|pad)', name, re.I) else 'phone'
    models[code] = [maker, name, kind]
header = """'use strict';
'require baseclass';
// Exact product identifiers. Generated with catalog/android_models.py.
const products = """
footer = """;
return baseclass.extend({
	lookup(key) {
		const code = key.toUpperCase();
		if (!Object.prototype.hasOwnProperty.call(products, code)) return null;
		const [maker, model, kind] = products[code];
		return { maker, model, kind };
	}
});
"""
path = Path(__file__).resolve().parents[1] / 'overlay/www/luci-static/resources/cortex/models.js'
path.write_text(header + json.dumps(models, separators=(',', ':')).replace('],"', '],\n"') + footer)
print(len(models), 'unique identifiers')
