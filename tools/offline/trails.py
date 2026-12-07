"""GeoJSONSeq of OSM route relations (from ogr2ogr) -> slim GeoJSONSeq for tippecanoe.
Keeps Hebrew name, ref, route type and the trail-marking colour (osmc:symbol first part, else colour)."""
import json, sys

COLORS = {'red', 'blue', 'green', 'black', 'orange', 'yellow', 'purple', 'white', 'brown', 'gray', 'grey'}

def colour(p):
    sym = (p.get('osmc:symbol') or '').split(':')[0].strip().lower()
    if sym in COLORS: return sym
    c = (p.get('colour') or '').strip().lower()
    return c if c in COLORS or c.startswith('#') else ''

n = 0
with open(sys.argv[1], encoding='utf-8') as fin, open(sys.argv[2], 'w', encoding='utf-8') as fout:
    for line in fin:
        line = line.strip().lstrip('\x1e')
        if not line: continue
        f = json.loads(line)
        p = f.get('properties') or {}
        if p.get('route') not in ('hiking', 'foot', 'bicycle', 'mtb'): continue
        name = p.get('name:he') or p.get('name') or ''
        out = {'type': 'Feature', 'geometry': f['geometry'],
               'properties': {k: v for k, v in {'n': name, 'r': p.get('ref') or '', 't': p.get('route'), 'c': colour(p)}.items() if v}}
        fout.write(json.dumps(out, ensure_ascii=False) + '\n'); n += 1
print('trails:', n)
