"""Rebuild the reading texts of guided routes from archived route pages (member view).

The pages and the route files are private and never go into this repository. Run on the machine that holds them:

    python tools/archive_blocks.py <archive-html dir> <routes dir> <out dir> [id ...]

For each <id>.html in the archive dir with a matching <id>.route.json in the routes dir, writes <out>/<id>.route.json:
the same route (line, stations, coordinates, names) with `intro` and every station's `blocks` rebuilt from the page, so
nothing is left out: the stories and Tanakh quotes in the highlighted boxes, the section headings ("חלק שני במסלול"),
and navigation links with their addresses. Station numbers in the text are written as (N); the app makes them tappable.

Block types (see js/guided.js): h heading, p paragraph [p, text, [{t, href}]], v quote, d note,
a link [a, label, href]; a section heading is [h, title, {id}] (target of '#id' links).
"""
import json, re, sys
from pathlib import Path
from bs4 import BeautifulSoup, NavigableString, Tag

MARK = re.compile(r'\|(\d{1,2})\|')


def clean(s):
    s = s.replace('\xa0', ' ')
    s = re.sub(r'[ \t\r\f\v]+', ' ', s)
    s = re.sub(r' *\n *', '\n', s)
    return s.strip()


def text_of(el):
    """Text of an element: <del>|N|</del> becomes (N), <br> a newline; inline links are returned separately."""
    out, links = [], []
    def walk(n):
        if isinstance(n, NavigableString):
            out.append(str(n)); return
        if not isinstance(n, Tag) or n.name in ('script', 'style', 'img', 'button', 'i'):
            return
        if n.name == 'br':
            out.append('\n'); return
        if n.name == 'del':
            m = MARK.search(n.get_text())
            if m: out.append(f'({m.group(1)})'); return
        if n.name == 'a' and n.get('href', '').startswith('http'):
            t = clean(n.get_text())
            if t: links.append({'t': t, 'href': n['href']})
        for c in n.children: walk(c)
    walk(el)
    txt = MARK.sub(lambda m: f'({m.group(1)})', ''.join(out))
    return clean(txt), links


def intro_blocks(soup, col):
    """Opening text: subtitle quote, important notes, accessibility, sources. Station numbers here never start a station."""
    blocks = []
    h1 = soup.select_one('h1')
    sub = h1.find_next_sibling('p') if h1 else None
    if sub:
        t = text_of(sub)[0]
        if t and 'מנוי' not in t: blocks.append(['p', t])
    for el in col.find_all(recursive=False):
        cls = el.get('class') or []
        if 'alert-msg' in cls:
            blocks.append(['d', text_of(el)[0]])
        elif 'important-info' in cls:
            blocks.append(['h', 'חשוב לדעת'])
            for li in el.find_all('li'):
                t = text_of(li)[0].replace('\n', ' ')
                if t: blocks.append(['p', re.sub(r'^([^:]{2,40}):\s*', r'\1: ', t)])
        elif 'target-info' in cls:
            t = el.select_one('.title')
            if t: blocks.append(['h', clean(t.get_text())])
            for p in el.find_all('p'): blocks.append(['p', text_of(p)[0]])
    return [b for b in blocks if b[1]]


def page_blocks(soup, col):
    """The route text in order (sections, paragraphs, highlighted boxes with quotes), before splitting into stations."""
    blocks, sec = [], 0
    for el in col.find_all(recursive=False):
        cls = el.get('class') or []
        if 'text-parts-list' in cls or 'important-to-know-block' in cls or 'has-background' in cls:
            for c in el.find_all(recursive=False):
                if c.name == 'h2':
                    sec += 1; blocks.append(['h', clean(c.get_text()), {'id': f'part{sec}'}])
                elif c.name in ('h3', 'h4'):
                    blocks.append(['h', clean(c.get_text())])
                elif c.name == 'blockquote':
                    blocks.append(['v', text_of(c)[0]])
                elif c.name == 'p':
                    t, links = text_of(c)
                    if t: blocks.append(['p', t, links] if links else ['p', t])
                elif c.name in ('ul', 'ol'):
                    for li in c.find_all('li'):
                        t, links = text_of(li)
                        rest = t
                        for l in links: rest = rest.replace(l['t'], '')
                        rest = re.sub(r'לחצ/י על\s*$', '', rest.strip()).strip(' :\n')
                        if rest: blocks.append(['p', rest])
                        for l in links: blocks.append(['a', l['t'], l['href']])
        elif 'short-story-block' in cls:
            t = el.select_one('h3')
            blocks.append(['h', clean(t.get_text()) if t else 'מושגים חשובים', {'glossary': 1}])
            for p in el.select('.content p'): blocks.append(['p', text_of(p)[0]])
    return [b for b in blocks if b[1]]


SENT = re.compile(r'(?<=[.!?])\s+(?=[^\s])')


def split_stations(blocks, numbers):
    """Assigns each block to a station: a station starts at the first sentence that mentions it for the first time
    (in increasing order). Text before station 1 is the intro. Later mentions of earlier stations don't move text back."""
    cur, parts = 0, {0: []}
    for b in blocks:
        if b[0] not in ('p', 'd') or not MARK_P.search(b[1]):
            parts[cur].append(b); continue
        sentences, buf = SENT.split(b[1]), []
        links = b[2] if len(b) > 2 else []
        def flush():
            if buf:
                t = ' '.join(buf); ls = [l for l in links if l['t'] in t]
                parts[cur].append([b[0], t, ls] if ls else [b[0], t]); buf.clear()
        for s in sentences:
            new = sorted(n for n in map(int, MARK_P.findall(s)) if cur < n <= cur + MAX_SKIP and n in numbers)
            if new:
                first = not buf and b is not None
                flush(); prev = parts[cur]; cur = new[0]; parts.setdefault(cur, [])
                # Headings right before a paragraph that opens a station belong to that station.
                if first:
                    k = len(prev)
                    while k and prev[k - 1][0] == 'h': k -= 1
                    parts[cur][:0] = prev[k:]; del prev[k:]
            buf.append(s)
        flush()
    return parts


MARK_P = re.compile(r'\((\d{1,2})\)')
# A station starts only when the text reaches it in order (allowing a skipped number or two). Driving directions often
# mention a far station early ("the end point (12)"), and that must not pull the rest of the text there.
MAX_SKIP = 3


def rebuild(html_path, route_path):
    soup = BeautifulSoup(Path(html_path).read_text(encoding='utf-8'), 'html.parser')
    route = json.loads(Path(route_path).read_text(encoding='utf-8'))
    nums = {int(s.get('n', s.get('number'))) for s in route['stations']}
    col = soup.select_one('div.post-content.with-nav') or soup.select_one('.text-parts-list').parent
    parts = split_stations(page_blocks(soup, col), nums)
    parts[0][:0] = intro_blocks(soup, col)
    # The glossary ("מושגים חשובים") is reference material: keep it in the intro rather than in the last station.
    intro = parts.get(0, [])
    for n, bl in parts.items():
        g = next((i for i, b in enumerate(bl) if b[0] == 'h' and len(b) > 2 and b[2].get('glossary')), None)
        if n and g is not None:
            intro += [b if b[0] != 'h' else ['h', b[1]] for b in bl[g:]]; del bl[g:]
    # Table of contents: section headings become links that jump to the station holding them.
    toc = [b for n, bl in sorted(parts.items()) if n for b in bl if b[0] == 'h' and len(b) > 2 and b[2].get('id')]
    if toc:
        intro.append(['h', 'חלקי המסלול'])
        intro += [['a', b[1], '#' + b[2]['id']] for b in toc]
    # A station that the text only mentions in passing (e.g. the end parking named in the driving directions, or two
    # stations in one sentence) still gets the sentences that mention it, so no station opens empty.
    allsent = [x for n, bl in sorted(parts.items()) for b in bl if b[0] in ('p', 'd') for x in SENT.split(b[1])]
    for n in nums:
        if not parts.get(n):
            parts[n] = [['p', x] for x in dict.fromkeys(x for x in allsent if f'({n})' in x)]
    route['intro'] = intro
    for s in route['stations']:
        s['blocks'] = parts.get(int(s.get('n', s.get('number'))), [])
    route['textSource'] = 'archive'
    return route


def main():
    arch, routes, out = map(Path, sys.argv[1:4])
    ids = sys.argv[4:] or [p.stem for p in sorted(arch.glob('*.html'))]
    out.mkdir(parents=True, exist_ok=True)
    for i in ids:
        h, r = arch / f'{i}.html', routes / f'{i}.route.json'
        if not h.exists() or not r.exists():
            print(i, 'missing', h.exists(), r.exists()); continue
        route = rebuild(h, r)
        before = sum(len(json.dumps(s.get('blocks', []), ensure_ascii=False)) for s in json.loads(r.read_text(encoding='utf-8'))['stations'])
        after = sum(len(json.dumps(s['blocks'], ensure_ascii=False)) for s in route['stations'])
        empty = [s.get('n') for s in route['stations'] if not s['blocks']]
        (out / f'{i}.route.json').write_text(json.dumps(route, ensure_ascii=False), encoding='utf-8')
        print(f'{i}: stations text {before} -> {after} chars, intro {len(route["intro"])} blocks, empty stations {empty}')


if __name__ == '__main__':
    main()
