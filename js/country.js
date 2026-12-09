// "All of Eretz Israel" offline maps (incl. Judea & Samaria, the Golan and Gaza).
// Only layers whose source allows a whole-country copy are offered here:
//  - OSM vector map: Protomaps basemap (ODbL), cut to the country by our own GitHub Action and served from the
//    repo's `offline-maps` branch as PMTiles split into parts. Downloaded parts live in Cache Storage.
//  - Marked trails: OSM hiking / bike route relations, same build and branch.
//  - Elevation (AWS Terrain Tiles on S3, open data): zooms 0-12 straight from S3 into the saved-tiles cache.
// Raster tile servers (OSM, Israel Hiking Map, OpenTopoMap, Esri, CyclOSM, Waymarked Trails) forbid or don't
// allow bulk copies; those keep the per-area download only, with a note (see BLOCKED).
import { lonLatToTile } from './geo.js';
import { DEM } from './basemaps.js';
import { TILE_CACHE } from './offline.js';

export const MAPS_BASE = 'https://raw.githubusercontent.com/oritre/offroad-nav/offline-maps/';
export const COUNTRY_CACHE = 'country-maps';
export const GLYPHS = `${MAPS_BASE}fonts/{fontstack}/{range}.pbf`;
export const SPRITE = `${MAPS_BASE}sprites/light`;
const FONTS = ['Noto Sans Regular', 'Noto Sans Medium', 'Noto Sans Italic'];
const RANGES = ['0-255', '256-511', '512-767', '768-1023', '1280-1535', '1536-1791', '7680-7935', '7936-8191', '8192-8447', '8448-8703', '64256-64511', '64512-64767', '64768-65023', '65024-65279'];
export const DEM_MAX_Z = 12;
const DEM_AVG_BYTES = 38000; // measured average of Terrarium tiles over the country

// Eretz Israel outline with a few km of margin (same polygon the build uses: tools/offline/eretz-israel.geojson).
export const COUNTRY = [[35.08, 33.12], [35.22, 33.12], [35.50, 33.14], [35.57, 33.31], [35.64, 33.29], [35.76, 33.37], [35.87, 33.32], [35.85, 33.20], [35.92, 33.05], [35.88, 32.90], [35.86, 32.74], [35.66, 32.66], [35.60, 32.40], [35.59, 32.10], [35.59, 31.75], [35.60, 31.40], [35.48, 31.08], [35.43, 30.93], [35.28, 30.60], [35.18, 30.25], [35.08, 29.98], [35.02, 29.56], [34.90, 29.45], [34.84, 29.62], [34.58, 30.38], [34.43, 30.80], [34.29, 31.20], [34.18, 31.30], [34.45, 31.62], [34.62, 31.85], [34.73, 32.07], [34.83, 32.40], [34.89, 32.70], [34.93, 32.84], [35.03, 32.93], [35.08, 33.12]];
export const COUNTRY_BOUNDS = [[34.18, 29.45], [35.92, 33.37]];

// Layers that can't be copied whole, and why (shown in the download sheet).
export const BLOCKED = [
  { name: 'OpenStreetMap (המפה הרגילה)', why: 'מדיניות השרת של OSM אוסרת הורדה גורפת. במקומה: "OpenStreetMap לא מקוונת" למטה, אותו מידע של OSM.' },
  { name: 'מפת טיולים ומפת אופניים (Israel Hiking Map / Mapeak)', why: 'שרת מתנדבים, והורדת כל הארץ אצלם היא שירות בתשלום באפליקציה שלהם. כאן: הורדה לפי אזור בלבד. במקום: OSM לא מקוונת + שבילים מסומנים + הצללה.' },
  { name: 'מסלולים ונקודות עניין של Mapeak', why: 'נטענים לפי אזור בלבד (ככה הם מתירים).' },
  { name: 'OpenTopoMap, CyclOSM', why: 'מדיניות השרתים אוסרת הורדה גורפת. הורדה לפי אזור בלבד.' },
  { name: 'תצלום אוויר ומפה כללית (Esri)', why: 'תנאי Esri מתירים אופליין רק בתוכנה של Esri. הורדה לפי אזור בלבד.' },
  { name: 'שבילים מסומנים (Waymarked Trails)', why: 'שרת מתנדבים. במקום: "שבילים מסומנים לא מקוונת" למטה.' },
];

function inside([x, y]) {
  let c = false;
  for (let i = 0; i < COUNTRY.length - 1; i++) {
    const [x1, y1] = COUNTRY[i], [x2, y2] = COUNTRY[i + 1];
    if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) c = !c;
  }
  return c;
}
const t2lon = (x, z) => x / 2 ** z * 360 - 180;
const t2lat = (y, z) => { const n = Math.PI - 2 * Math.PI * y / 2 ** z; return 180 / Math.PI * Math.atan(Math.sinh(n)); };

// Tiles of zoom z that touch the country.
export function countryTiles(z) {
  const [[w, s], [e, n]] = COUNTRY_BOUNDS;
  const [x0, y0] = lonLatToTile(w, n, z), [x1, y1] = lonLatToTile(e, s, z);
  const out = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
    const W = t2lon(x, z), E = t2lon(x + 1, z), N = t2lat(y, z), S = t2lat(y + 1, z);
    const pts = [[W, N], [E, N], [W, S], [E, S], [(W + E) / 2, (N + S) / 2]];
    if (pts.some(inside) || COUNTRY.some(([a, b]) => a >= W && a <= E && b >= S && b <= N)) out.push([x, y]);
  }
  return out;
}
export const demTileCount = () => { let n = 0; for (let z = 0; z <= DEM_MAX_Z; z++) n += countryTiles(z).length; return n; };
export const demEstimate = () => demTileCount() * DEM_AVG_BYTES;

// ---------------------------------------------------------------- manifest
let manifest = null;
export async function getManifest(idb, { fresh = false } = {}) {
  if (manifest && !fresh) return manifest;
  try {
    const r = await fetch(`${MAPS_BASE}maps/manifest.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    manifest = await r.json();
    await idb.kvSet('countryManifest', manifest);
  } catch {
    manifest = manifest || await idb.kvGet('countryManifest', null);
  }
  return manifest;
}

// What is saved on this device: { base: { built, done: true }, trails: {...}, dem: {...} }.
export const savedState = idb => idb.kvGet('countrySaved', {});

const partKey = (name, i) => `${MAPS_BASE}maps/${name}.pmtiles.part${i}`;

// ---------------------------------------------------------------- PMTiles source over parts
// Reads from the downloaded parts when they are on the device, else from the branch with HTTP range requests.
export class PartsSource {
  constructor(name, idb) { this.name = name; this.idb = idb; this.blobs = new Map(); }
  getKey() { return `${MAPS_BASE}maps/${this.name}.pmtiles`; }
  async info() {
    if (this._info) return this._info;
    const saved = (await savedState(this.idb))[this.name];
    const m = saved?.done ? saved.manifest : await getManifest(this.idb);
    if (!m?.files?.[this.name]) throw new Error('offline map not available');
    const f = m.files[this.name];
    const starts = []; let o = 0;
    for (const s of f.partSizes) { starts.push(o); o += s; }
    this._info = { f, starts, built: m.built, local: !!saved?.done };
    return this._info;
  }
  reset() { this._info = null; this.blobs.clear(); }
  async part(i, info) {
    if (this.blobs.has(i)) return this.blobs.get(i);
    const c = await caches.open(COUNTRY_CACHE);
    const r = await c.match(partKey(this.name, i));
    const b = r ? await r.blob() : null;
    if (b) this.blobs.set(i, b);
    return b;
  }
  async getBytes(offset, length) {
    const info = await this.info();
    const { f, starts } = info;
    const chunks = [];
    let pos = offset, left = length;
    while (left > 0) {
      let i = starts.length - 1;
      while (i > 0 && starts[i] > pos) i--;
      const inPart = pos - starts[i], take = Math.min(left, f.partSizes[i] - inPart);
      if (take <= 0) break;
      const blob = await this.part(i, info);
      if (blob) chunks.push(await blob.slice(inPart, inPart + take).arrayBuffer());
      else {
        const r = await fetch(`${MAPS_BASE}maps/${f.parts[i]}?v=${encodeURIComponent(info.built)}`,
          { headers: { Range: `bytes=${inPart}-${inPart + take - 1}` } }); // no abort signal: an aborted directory read would stay cached as failed
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        let buf = await r.arrayBuffer();
        if (r.status === 200) buf = buf.slice(inPart, inPart + take); // server ignored the range
        chunks.push(buf);
      }
      pos += take; left -= take;
    }
    if (chunks.length === 1) return { data: chunks[0] };
    const out = new Uint8Array(chunks.reduce((a, b) => a + b.byteLength, 0));
    let o = 0; for (const c of chunks) { out.set(new Uint8Array(c), o); o += c.byteLength; }
    return { data: out.buffer };
  }
}

// ---------------------------------------------------------------- downloads
async function persist() { try { return await navigator.storage?.persist?.(); } catch { return false; } }

export async function storageInfo() {
  try { const e = await navigator.storage.estimate(); return { usage: e.usage || 0, quota: e.quota || 0, persisted: await navigator.storage.persisted?.() }; }
  catch { return null; }
}

// Downloads one PMTiles layer (all its parts) into Cache Storage. Resumes: parts already saved for the same build are kept.
export async function downloadLayer(name, idb, onProgress, signal) {
  await persist();
  const m = await getManifest(idb, { fresh: true });
  const f = m?.files?.[name];
  if (!f) throw new Error('הקובץ עוד לא מוכן בשרת');
  const state = await savedState(idb);
  const c = await caches.open(COUNTRY_CACHE);
  if (state[name]?.built && state[name].built !== m.built) { // a newer build: drop the old parts first
    for (let i = 0; i < f.parts.length + 20; i++) await c.delete(partKey(name, i));
  }
  state[name] = { built: m.built, done: false };
  await idb.kvSet('countrySaved', state);
  const total = f.size;
  let doneBytes = 0;
  for (let i = 0; i < f.parts.length; i++) {
    const key = partKey(name, i);
    const have = await c.match(key);
    if (have) { doneBytes += f.partSizes[i]; onProgress?.(doneBytes, total); continue; }
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(`${MAPS_BASE}maps/${f.parts[i]}?v=${encodeURIComponent(m.built)}`, { signal, cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const reader = r.body.getReader(), bufs = [];
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bufs.push(value); got += value.byteLength;
          onProgress?.(doneBytes + got, total);
        }
        if (got !== f.partSizes[i]) throw new Error('חלק לא שלם');
        await c.put(key, new Response(new Blob(bufs), { headers: { 'Content-Length': String(got) } }));
        doneBytes += got;
        break;
      } catch (e) {
        if (signal?.aborted || attempt >= 4) throw e;
        await new Promise(res => setTimeout(res, 3000 * attempt));
      }
    }
  }
  // Labels (fonts) and icons, so the vector map has its names with no signal.
  if (name === 'base') {
    const rc = await caches.open('runtime-v1');
    const urls = [...FONTS.flatMap(fs => RANGES.map(r => `${MAPS_BASE}fonts/${encodeURIComponent(fs)}/${r}.pbf`)),
      ...['light.json', 'light.png', 'light@2x.json', 'light@2x.png'].map(s => `${MAPS_BASE}sprites/${s}`)];
    await Promise.all(urls.map(async u => { try { const r = await fetch(u); if (r.ok) await rc.put(u, r); } catch { /* missing ranges are fine */ } }));
  }
  state[name] = { built: m.built, done: true, size: total, at: Date.now(), manifest: { built: m.built, files: { [name]: f } } };
  await idb.kvSet('countrySaved', state);
  return state[name];
}

export async function deleteLayer(name, idb) {
  const state = await savedState(idb);
  const c = await caches.open(COUNTRY_CACHE);
  for (const k of await c.keys()) if (k.url.includes(`/${name}.pmtiles.part`)) await c.delete(k);
  delete state[name];
  await idb.kvSet('countrySaved', state);
}

// Elevation: every Terrarium tile of the country up to DEM_MAX_Z, into the never-trimmed saved-tiles cache.
export async function downloadDem(idb, onProgress, signal) {
  await persist();
  const urls = [];
  for (let z = 0; z <= DEM_MAX_Z; z++) for (const [x, y] of countryTiles(z)) urls.push(DEM.tiles[0].replace('{z}', z).replace('{x}', x).replace('{y}', y));
  const cache = await caches.open(TILE_CACHE);
  let done = 0, failed = 0, bytes = 0;
  const queue = urls.slice();
  async function worker() {
    while (queue.length && !signal?.aborted) {
      const url = queue.shift();
      try {
        const hit = await cache.match(url);
        if (hit) bytes += Number(hit.headers.get('content-length')) || DEM_AVG_BYTES;
        else {
          const r = await fetch(url, { mode: 'cors' });
          if (r.ok) { const b = await r.blob(); bytes += b.size; await cache.put(url, new Response(b, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(b.size) } })); }
          else failed++;
        }
      } catch { failed++; }
      done++;
      if (done % 20 === 0 || done === urls.length) onProgress?.(done, urls.length, failed);
    }
  }
  await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
  const state = await savedState(idb);
  state.dem = { done: !failed, size: bytes, tiles: urls.length, failed, at: Date.now() };
  await idb.kvSet('countrySaved', state);
  return state.dem;
}

export async function deleteDem(idb) {
  const cache = await caches.open(TILE_CACHE);
  const prefix = DEM.tiles[0].split('{z}')[0];
  for (const k of await cache.keys()) if (k.url.startsWith(prefix)) await cache.delete(k);
  const state = await savedState(idb); delete state.dem; await idb.kvSet('countrySaved', state);
}

export const fmtMB = b => b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`;
