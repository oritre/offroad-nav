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
        if 'text-parts-list' in cls: break  # boxes further down belong to the route text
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
            for p in el.find_all(['p', 'li']): blocks.append(['p', text_of(p)[0].replace('\n', ' ')])
    return [b for b in blocks if b[1]]


SIDE_BOX = re.compile(r'מושגים|איפה אוכלים|איפה לאכול|לינה')
# Sections that only tell site members how to download the route file.
SKIP_SECTION = re.compile(r'קובץ ניווט')


def page_blocks(soup, col):
    """The route text in order (sections, paragraphs, highlighted boxes with quotes), before splitting into stations,
    and the side boxes (glossary, where to eat) that go to the intro."""
    blocks, side, sec, started = [], [], 0, False
    for el in col.find_all(recursive=False):
        cls = el.get('class') or []
        if 'text-parts-list' in cls: started = True
        if not started: continue
        if 'text-parts-list' in cls and (h2 := el.find('h2', recursive=False)) and SKIP_SECTION.search(h2.get_text()):
            continue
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
        elif 'target-info' in cls:  # e.g. "מידע ממוקד ומדויק" in the middle of the route
            t = el.select_one('.title')
            if t: blocks.append(['h', clean(t.get_text())])
            for p in el.find_all(['p', 'li']):
                tt = text_of(p)[0].replace('\n', ' ')
                if tt: blocks.append(['p', tt])
        elif 'alert-msg' in cls:
            blocks.append(['d', text_of(el)[0]])
        elif 'short-story-block' in cls:
            t = el.select_one('h3')
            title = clean(t.get_text()) if t else 'מושגים חשובים'
            # Glossary / where-to-eat boxes are reference material for the intro; story boxes ("מעניין לדעת",
            # "סיפור גילויין של המגילות") belong where they appear in the walk.
            dest = side if SIDE_BOX.search(title) else blocks
            dest.append(['h', title])
            for p in el.select('.content p, .content li'): dest.append(['p', text_of(p)[0].replace('\n', ' ')])
    return [b for b in blocks if b[1]], [b for b in side if b[1]]


SENT = re.compile(r'(?<=[.!?])\s+(?=[^\s])')


def split_stations(blocks, numbers):
    """Assigns each block to a station. Within a section a station starts at the first sentence that reaches it in
    order (up to MAX_SKIP ahead). At a new section ("מסלול ההליכה", "חלק שני") the first station mentioned starts it,
    even when it is an earlier one: driving directions usually list all stops first and the walk then starts again
    at the parking. Text before station 1 is the intro."""
    cur, top, reset, parts = 0, 0, False, {0: []}
    for b in blocks:
        if b[0] == 'h' and len(b) > 2 and b[2].get('id'):
            reset = cur > 0
        if b[0] not in ('p', 'd') or not MARK_P.search(b[1]):
            parts[cur].append(b); continue
        sentences, buf = SENT.split(b[1]), []
        links = b[2] if len(b) > 2 else []
        def flush():
            if buf:
                t = ' '.join(buf); ls = [l for l in links if l['t'] in t]
                parts[cur].append([b[0], t, ls] if ls else [b[0], t]); buf.clear()
        for s in sentences:
            ms = [n for n in map(int, MARK_P.findall(s)) if n in numbers]
            if reset and ms:
                # The sentence that opens a section moves to the last station it reaches ("from the parking (2) we climb
                # the hill (3)" -> 3).
                cand = [n for n in ms if n <= top + MAX_SKIP]
                new = cand[-1:]; reset = False
                if new and new[0] == cur: new = []
            else:
                # After a section went back to an earlier station, the walk may skip ahead to where the text left off.
                new = sorted(n for n in ms if cur < n <= max(cur, top) + MAX_SKIP)
            if new:
                first = not buf
                flush(); prev = parts[cur]; cur = new[0]; top = max(top, cur); parts.setdefault(cur, [])
                # Headings right before a paragraph that opens a station belong to that station.
                if first:
                    k = len(prev)
                    while k and prev[k - 1][0] == 'h': k -= 1
                    parts[cur][len(parts[cur]):] = prev[k:]; del prev[k:]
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
    body, side = page_blocks(soup, col)
    parts = split_stations(body, nums)
    parts[0][:0] = intro_blocks(soup, col)
    # Side boxes (glossary "מושגים חשובים", where to eat) are reference material: they go to the end of the intro.
    intro = parts.get(0, []) + side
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
