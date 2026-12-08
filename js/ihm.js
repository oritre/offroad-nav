// Israel Hiking Map (now Mapeak, mapeak.com): the trip routes, shared routes and points of interest its app shows.
// Read the same way their own map does, from their public vector tiles, on demand for the area on screen.
// Licences (mapeak.com/attribution): tiles © Mapeak CC BY-NC-SA 3.0, map data © OpenStreetMap contributors (ODbL),
// Wikipedia texts CC BY-SA, images credited to their source. Personal non-commercial use, with attribution.
// The tiles and the share API send "Access-Control-Allow-Origin: *". Nothing is bulk downloaded: the map loads
// the tiles it shows, and "download area" adds zooms 10-14 of the visible area only.

export const IHM_SITE = 'https://mapeak.com';
export const IHM = {
  tiles: [`${IHM_SITE}/vector/data/global_points/{z}/{x}/{y}.mvt`],
  minzoom: 10, maxzoom: 14,
  attribution: 'מסלולים ונקודות: <a href="https://mapeak.com/attribution">Mapeak · Israel Hiking Map</a> CC BY-NC-SA 3.0 · © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · Wikipedia CC BY-SA',
};

// poiCategory -> Hebrew name, emoji and colour. Unknown categories fall back to "Other".
export const IHM_CATS = {
  Water: { he: 'מים', icon: '💧', color: '#1e80e3' },
  Historic: { he: 'היסטוריה ועתיקות', icon: '🏛️', color: '#666666' },
  Viewpoint: { he: 'תצפית', icon: '👁️', color: '#008000' },
  Natural: { he: 'טבע', icon: '🌿', color: '#008000' },
  Camping: { he: 'חניון ולינה', icon: '⛺', color: '#734a08' },
  Hiking: { he: 'מסלול הליכה', icon: '🥾', color: '#9c3b00' },
  Bicycle: { he: 'מסלול אופניים', icon: '🚲', color: '#1565c0' },
  '4x4': { he: 'מסלול שטח', icon: '🚙', color: '#7b1fa2' },
  Wikipedia: { he: 'ויקיפדיה', icon: '📚', color: '#37474f' },
  iNature: { he: 'iNature', icon: '🦎', color: '#116c00' },
  Other: { he: 'אחר', icon: '📍', color: '#ef6c00' },
};
export const ihmCat = c => IHM_CATS[c] || IHM_CATS.Other;
const DIFF = { Easy: 'קל', Moderate: 'בינוני', Hard: 'קשה', Unknown: '' };
export const ihmDiff = d => DIFF[d] ?? d ?? '';

// Layer ids, so the app can query clicks and toggle visibility.
export const IHM_POINT_LAYERS = ['ihm-points', 'ihm-shared'];
export const IHM_ROUTE_LAYERS = ['ihm-routes'];

// Pin icons: white disc with a coloured ring and the category emoji. Shared routes get a square tag instead.
export function addIhmIcons(map) {
  const px = 2;
  const pin = (emoji, color, square) => {
    const size = 26, c = document.createElement('canvas'); c.width = c.height = size * px;
    const g = c.getContext('2d'); g.scale(px, px);
    g.beginPath();
    if (square) { const r = 6; g.moveTo(2 + r, 2); g.arcTo(24, 2, 24, 24, r); g.arcTo(24, 24, 2, 24, r); g.arcTo(2, 24, 2, 2, r); g.arcTo(2, 2, 24, 2, r); g.closePath(); }
    else g.arc(13, 13, 11, 0, Math.PI * 2);
    g.fillStyle = '#fff'; g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = 3; g.fill(); g.shadowBlur = 0;
    g.lineWidth = 2.5; g.strokeStyle = color; g.stroke();
    g.font = '13px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(emoji, 13, 14);
    return g.getImageData(0, 0, c.width, c.height);
  };
  for (const [k, v] of Object.entries(IHM_CATS)) {
    map.addImage(`ihm-${k}`, pin(v.icon, v.color, false), { pixelRatio: px });
    map.addImage(`ihm-shared-${k}`, pin(v.icon, v.color, true), { pixelRatio: px });
  }
}

const iconExpr = prefix => ['match', ['get', 'poiCategory'], Object.keys(IHM_CATS), ['concat', prefix, ['get', 'poiCategory']], `${prefix}Other`];
const routeColor = ['match', ['get', 'poiCategory'], 'Bicycle', IHM_CATS.Bicycle.color, '4x4', IHM_CATS['4x4'].color, IHM_CATS.Hiking.color];

export function addIhmLayers(map, { points, routes, before }) {
  map.addSource('ihmvec', { type: 'vector', tiles: IHM.tiles, minzoom: IHM.minzoom, maxzoom: IHM.maxzoom, attribution: IHM.attribution });
  map.addSource('ihmtrack', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  addIhmIcons(map);
  const vis = on => ({ visibility: on ? 'visible' : 'none' });
  map.addLayer({ id: 'ihm-routes', type: 'line', source: 'ihmvec', 'source-layer': 'global_routes', minzoom: 10,
    layout: { ...vis(routes), 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': routeColor, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.5, 14, 3], 'line-opacity': 0.55, 'line-dasharray': [3, 1.5] } }, before);
  // The route the user tapped: solid and thick (the tile line, or the full line loaded for it).
  map.addLayer({ id: 'ihm-route-sel-casing', type: 'line', source: 'ihmtrack', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#fff', 'line-width': 8, 'line-opacity': 0.85 } }, before);
  map.addLayer({ id: 'ihm-route-sel', type: 'line', source: 'ihmtrack', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['coalesce', ['get', 'color'], '#9c3b00'], 'line-width': 5 } }, before);
  map.addLayer({ id: 'ihm-points', type: 'symbol', source: 'ihmvec', 'source-layer': 'global_points', minzoom: 11,
    layout: { ...vis(points), 'icon-image': iconExpr('ihm-'), 'icon-size': ['interpolate', ['linear'], ['zoom'], 11, 0.7, 14, 1], 'icon-allow-overlap': false, 'icon-padding': 1 } });
  map.addLayer({ id: 'ihm-shared', type: 'symbol', source: 'ihmvec', 'source-layer': 'external', minzoom: 10,
    layout: { ...vis(routes), 'icon-image': iconExpr('ihm-shared-'), 'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.8, 14, 1], 'icon-allow-overlap': true } });
}

export function setIhmVisible(map, { points, routes }) {
  if (!map.getLayer('ihm-points')) return;
  map.setLayoutProperty('ihm-points', 'visibility', points ? 'visible' : 'none');
  for (const id of ['ihm-routes', 'ihm-shared']) map.setLayoutProperty(id, 'visibility', routes ? 'visible' : 'none');
}

// Identity of a tile feature, as the Mapeak client derives it: shared routes carry poiId "Users_<id>",
// OSM features carry an encoded feature id (last digit 1 node, 2 way, else relation).
export function ihmId(f) {
  const p = f.properties || {};
  if (p.poiId) return p.poiId;
  if (p.identifier) return `${p.poiSource || 'OSM'}_${p.identifier}`;
  if (f.id == null) return '';
  const s = String(f.id), type = s.endsWith('1') ? 'node' : s.endsWith('2') ? 'way' : 'relation';
  return `OSM_${type}_${Math.floor(Number(f.id) / 10)}`;
}

// Hebrew first, then default name, then English.
export const ihmName = p => p['name:he'] || p.name || p['name:en'] || ihmCat(p.poiCategory).he;
export const ihmDesc = p => p['description:he'] || p.description || p['description:en'] || '';

// Public page of the item on mapeak.com.
export function ihmLink(id) {
  const m = id.match(/^Users_(.+)$/);
  if (m) return `${IHM_SITE}/share/${m[1]}`;
  const o = id.match(/^OSM_(node|way|relation)_(\d+)$/);
  if (o) return `${IHM_SITE}/poi/OSM/${o[1]}_${o[2]}?language=he`;
  return IHM_SITE;
}
export function osmLink(id) {
  const o = id.match(/^OSM_(node|way|relation)_(\d+)$/);
  return o ? `https://www.openstreetmap.org/${o[1]}/${o[2]}` : '';
}

// Full line of a route, for drawing, saving and GPX. Kept on the device so it opens again with no signal.
// Shared route: Mapeak share API. OSM route relation: Overpass, ways stitched end to end.
export async function ihmFullRoute(id, { idb }) {
  const key = `ihm:route:${id}`;
  const cached = await idb.get('cache', key);
  if (cached && (!navigator.onLine || Date.now() - cached.t < 30 * 864e5)) return cached.data;
  let data;
  try {
    const share = id.match(/^Users_(.+)$/), rel = id.match(/^OSM_relation_(\d+)$/);
    if (share) {
      const j = await (await fetch(`${IHM_SITE}/api/urls/${encodeURIComponent(share[1])}`)).json();
      const lines = (j.dataContainer?.routes || []).map(r => (r.segments || []).flatMap(s => (s.latlngs || []).map(p => [p.lng, p.lat, p.alt ?? null])))
        .map(dedupe).filter(l => l.length > 1);
      data = { id, title: j.title, desc: j.description || '', lines, difficulty: j.difficulty, type: j.type, km: j.length ? j.length / 1000 : null,
        gain: j.gain, loss: j.loss, website: j.website || '', start: j.start ? [j.start.lng, j.start.lat] : lines[0]?.[0] };
    } else if (rel) {
      const q = `[out:json][timeout:25];relation(${rel[1]});out geom;`;
      let j;
      // Mapeak's own Overpass endpoint first (fast, the one their app uses), then the public servers.
      for (const u of [`${IHM_SITE}/api/interpreter`, 'https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
        try { const r = await fetch(u, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }); if (r.ok) { j = await r.json(); break; } } catch { /* try the next mirror */ }
      }
      const el = j?.elements?.[0]; if (!el) throw new Error('overpass');
      const ways = (el.members || []).filter(m => m.type === 'way' && m.geometry?.length > 1 && !/^(stop|platform)/.test(m.role || ''))
        .map(m => m.geometry.map(g => [g.lon, g.lat]));
      const lines = stitch(ways);
      const t = el.tags || {};
      data = { id, title: t['name:he'] || t.name || t['name:en'] || '', desc: t['description:he'] || t.description || '', lines,
        km: lines.reduce((s, l) => s + lenKm(l), 0), website: t.website || '', start: lines[0]?.[0] };
    } else return null;
  } catch (e) { if (cached) return cached.data; throw e; }
  await idb.put('cache', { key, t: Date.now(), data });
  return data;
}

function dedupe(l) { return l.filter((p, i) => !i || p[0] !== l[i - 1][0] || p[1] !== l[i - 1][1]); }
const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
// Joins ways that touch end to end (reversing where needed) into as few lines as possible.
export function stitch(ways) {
  const rest = ways.map(w => w.slice()), out = [];
  while (rest.length) {
    let line = rest.shift(), grown = true;
    while (grown) {
      grown = false;
      for (let i = 0; i < rest.length; i++) {
        const w = rest[i], a = line[0], b = line[line.length - 1];
        if (same(b, w[0])) line = line.concat(w.slice(1));
        else if (same(b, w[w.length - 1])) line = line.concat(w.slice(0, -1).reverse());
        else if (same(a, w[w.length - 1])) line = w.concat(line.slice(1));
        else if (same(a, w[0])) line = w.slice().reverse().concat(line.slice(1));
        else continue;
        rest.splice(i, 1); grown = true; break;
      }
    }
    out.push(line);
  }
  return out.sort((x, y) => y.length - x.length);
}
function lenKm(l) {
  let s = 0;
  for (let i = 1; i < l.length; i++) {
    const [x1, y1] = l[i - 1], [x2, y2] = l[i], r = Math.PI / 180;
    const a = Math.sin((y2 - y1) * r / 2) ** 2 + Math.cos(y1 * r) * Math.cos(y2 * r) * Math.sin((x2 - x1) * r / 2) ** 2;
    s += 12742 * Math.asin(Math.sqrt(a));
  }
  return s;
}

// Search on Mapeak (points, routes, places), Hebrew first.
export async function ihmSearch(term) {
  const r = await fetch(`${IHM_SITE}/api/search/${encodeURIComponent(term)}?language=he`);
  if (!r.ok) throw new Error('ihm search ' + r.status);
  return (await r.json()).filter(x => x.location).map(x => ({
    id: `${x.source}_${x.id}`, name: x.title, sub: `מפת טיולים · ${x.displayName?.split(',').slice(1, 3).join(',').trim() || ''}`,
    coord: [x.location.lng, x.location.lat], image: x.image || '',
  }));
}
