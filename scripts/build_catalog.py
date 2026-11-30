"""Convert Square clean CSV -> data/catalog.json and public/catalog.json.

public/catalog.json is what GitHub Pages serves as ./catalog.json.
data/catalog.json is what the Express API sends.
"""
import csv, json, re, sys, os, shutil
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.environ.get('CATALOG_CSV', '/workspace/foxcrete-supply/catalog_clean_active.csv')
OUT = os.path.join(ROOT, 'data', 'catalog.json')
PUBLIC_OUT = os.path.join(ROOT, 'public', 'catalog.json')

def clean(s):
    s = (s or '').strip()
    s = s.replace('\\', '').strip()
    s = re.sub(r'\s+', ' ', s)
    return s

def num(s):
    try:
        return round(float(s), 2)
    except (TypeError, ValueError):
        return None

items = []
with open(SRC, newline='', encoding='utf-8') as f:
    for r in csv.DictReader(f):
        cats = [clean(c) for c in (r['categories'] or '').split(',')]
        cats = [c for c in cats if c and c != '(Uncategorized)']
        primary = clean(r['primary_category'])
        if not primary or primary == '(Uncategorized)':
            primary = 'Uncategorized'
        top = primary.split('>')[0].strip()
        price = num(r['price'])
        qty = num(r['qty_on_hand'])
        var = clean(r['variation'])
        sku = clean(r['sku']); gtin = clean(r['gtin'])
        if gtin.endswith('.0'): gtin = gtin[:-2]
        opts = [clean(r[k]) for k in ('opt1_value', 'opt2_value') if clean(r[k])]
        items.append({
            'id': r['token'],
            'name': clean(r['item_name']),
            'variation': '' if var.lower() == 'regular' else var,
            'sku': sku, 'gtin': gtin,
            'category': primary, 'topCategory': top,
            'categories': cats,
            'price': price if price and price > 0 else None,  # None = variable / ask office
            'qty': None if qty is None else int(qty) if qty == int(qty) else qty,
            'vendor': clean(r['vendor']),
            'visibility': clean(r['online_visibility']),
        })
items.sort(key=lambda x: (x['name'].lower(), x['variation'].lower()))
cats = {}
for it in items: cats[it['category']] = cats.get(it['category'], 0) + 1
out = {'generated': __import__('datetime').datetime.now().isoformat(timespec='seconds'),
       'count': len(items),
       'categories': sorted([{'name': k, 'count': v} for k, v in cats.items()], key=lambda c: (c['name'] == 'Uncategorized', c['name'])),
       'items': items}
os.makedirs(os.path.dirname(OUT), exist_ok=True)
os.makedirs(os.path.dirname(PUBLIC_OUT), exist_ok=True)
with open(OUT, 'w', encoding='utf-8') as f:
    json.dump(out, f, separators=(',', ':'))
shutil.copyfile(OUT, PUBLIC_OUT)
print(len(items), 'items,', len(cats), 'categories ->', os.path.abspath(OUT), os.path.getsize(OUT), 'bytes')
print('copied ->', os.path.abspath(PUBLIC_OUT))
print('variable price:', sum(1 for i in items if i['price'] is None))
print([c['name'] for c in out['categories'] if 'Curb' in c['name']])
