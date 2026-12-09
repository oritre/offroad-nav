// Nakeb (nakeb.co.il) hiking routes. The data is NOT in this repo: ori's home Pi add-on (home-addons/nakeb_sync)
// keeps a private copy and serves it with a private key. The app keeps the index and every route it opened
// on the device, so the layer, filters and opened routes keep working with no signal.
import { idb } from './idb.js';

export const LEVELS = [
  { name: 'קל', color: '#2e7d32' },
  { name: 'בינוני', color: '#ef6c00' },
  { name: 'מיטיבי לכת', color: '#c62828' },
];
export const levelIdx = name => { const i = LEVELS.findIndex(l => l.name === name); return i < 0 ? 3 : i; };
export const levelColor = name => LEVELS[levelIdx(name)]?.color || '#6d4c41';
export const ATTRS = ['מעגלי', 'מסומן לכל אורכו', 'אפשרות כניסה למים', 'מתאים לכלבים', 'טיול פריחה', 'מומלצי נאקב'];
export const DURATIONS = ['חצי יום', 'יום', 'מספר ימים'];
export const SEASONS = ['חורף', 'אביב', 'קיץ', 'סתיו'];
export const NEW_DAYS = 30;
export const NAKEB_SITE = 'https://www.nakeb.co.il';

const IDX_KEY = 'nakeb:index';
const hikeKey = id => `nakeb:hike:${id}`;

export const emptyFilter = () => ({ q: '', levels: [], dur: '', area: '', season: '', maxKm: '', attrs: [], onlyNew: false, sort: 'near' });

export const nakeb = {
  cfg: null,          // { u: base URL of the add-on API, k: private key }
  rows: [],           // index rows (see nakeb_sync.summary)
  ver: '',
  updated: 0,
  checkedAt: 0,       // last successful contact with the add-on
  syncing: false,     // the add-on is checking nakeb right now
  filter: emptyFilter(),

  async load() {
    this.cfg = await idb.kvGet('nakebCfg', null);
    this.filter = { ...emptyFilter(), ...(await idb.kvGet('nakebFilter', {})) };
    const c = await idb.get('cache', IDX_KEY);
    if (c) Object.assign(this, { rows: c.rows || [], ver: c.v || '', updated: c.updated || 0, checkedAt: c.checkedAt || 0 });
  },

  async setConfig(cfg) {
    if (!cfg?.u || !cfg?.k) return false;
    const changed = cfg.u !== this.cfg?.u || cfg.k !== this.cfg?.k;
    this.cfg = { u: cfg.u.replace(/\/+$/, ''), k: cfg.k };
    await idb.kvSet('nakebCfg', this.cfg);
    return changed;
  },

  saveFilter() { return idb.kvSet('nakebFilter', this.filter); },

  url(path, params = {}) {
    const u = new URL(`${this.cfg.u}/api/${path}`);
    u.search = new URLSearchParams({ k: this.cfg.k, ...params });
    return u;
  },

  // Asks the add-on for the index (the add-on then checks nakeb for new routes in the background if it is due).
  // Returns { added: [rows], changed: bool }.
  async refresh() {
    if (!this.cfg) return { added: [], changed: false };
    const r = await fetch(this.url('index', this.ver ? { v: this.ver } : {}), { cache: 'no-store' });
    if (r.status === 403) { const e = new Error('key'); e.key = true; throw e; }
    if (!r.ok) throw new Error('nakeb ' + r.status);
    const j = await r.json();
    this.syncing = !!j.syncing;
    this.checkedAt = Date.now();
    if (j.same || !j.hikes) { await this._store(); return { added: [], changed: false }; }
    const before = new Set(this.rows.map(x => x.id));
    const added = before.size ? j.hikes.filter(x => !before.has(x.id)) : [];
    Object.assign(this, { rows: j.hikes, ver: j.v, updated: j.updated || 0 });
    await this._store();
    return { added, changed: true };
  },

  _store() { return idb.put('cache', { key: IDX_KEY, t: Date.now(), rows: this.rows, v: this.ver, updated: this.updated, checkedAt: this.checkedAt }); },

  row(id) { return this.rows.find(x => x.id === +id); },

  // Full route: from the device if it is up to date, else from the add-on (and kept on the device).
  async hike(id) {
    id = +id;
    const cached = await idb.get('cache', hikeKey(id));
    const row = this.row(id);
    if (cached && (!row || cached.data.last_modified === row.lm || !navigator.onLine || !this.cfg)) return cached.data;
    try {
      const r = await fetch(this.url(`hike/${id}`), { cache: 'no-store' });
      if (!r.ok) throw new Error('nakeb ' + r.status);
      const data = await r.json();
      await idb.put('cache', { key: hikeKey(id), t: Date.now(), data });
      return data;
    } catch (e) { if (cached) return cached.data; throw e; }
  },

  async isSaved(id) { return !!(await idb.get('cache', hikeKey(id))); },

  // All routes in one download, for use with no signal anywhere.
  async downloadAll(onProgress) {
    const r = await fetch(this.url('all'), { cache: 'no-store' });
    if (!r.ok) throw new Error('nakeb ' + r.status);
    const j = await r.json();
    let n = 0;
    for (const data of j.hikes || []) { await idb.put('cache', { key: hikeKey(data.id), t: Date.now(), data }); if (++n % 50 === 0) onProgress?.(n); }
    await idb.kvSet('nakebAllAt', Date.now());
    return n;
  },

  // Keeps every Nakeb route on this device: fetches the ones missing here or changed on the site.
  // Many missing (first time on a device) -> one compressed download of all; a few -> one by one.
  // Returns how many routes were saved now.
  async syncDevice(onProgress) {
    if (!this.cfg || !this.rows.length) return 0;
    const need = [];
    for (const r of this.rows) {
      const c = await idb.get('cache', hikeKey(r.id));
      if (!c || (r.lm && c.data.last_modified !== r.lm)) need.push(r.id);
    }
    if (!need.length) return 0;
    if (need.length > 25) return this.downloadAll(onProgress);
    let n = 0;
    for (const id of need) {
      const r = await fetch(this.url(`hike/${id}`), { cache: 'no-store' });
      if (!r.ok) break;
      await idb.put('cache', { key: hikeKey(id), t: Date.now(), data: await r.json() });
      n++;
    }
    return n;
  },

  isNew(row) { return !!row.new && Date.now() - row.new * 1000 < NEW_DAYS * 864e5; },

  filtered(f = this.filter) {
    const q = (f.q || '').trim().toLowerCase(), maxKm = parseFloat(f.maxKm);
    return this.rows.filter(r => (!f.levels.length || f.levels.includes(r.l))
      && (!f.dur || r.d === f.dur) && (!f.area || r.a === f.area) && (!f.season || (r.s || []).includes(f.season))
      && (!(maxKm > 0) || !(r.km > maxKm)) && f.attrs.every(a => (r.f || []).includes(a))
      && (!f.onlyNew || this.isNew(r))
      && (!q || [r.t, r.p, r.a, ...(r.pois || []).map(p => p[2])].filter(Boolean).join(' ').toLowerCase().includes(q)));
  },

  activeFilterCount(f = this.filter) {
    return (f.levels.length ? 1 : 0) + !!f.dur + !!f.area + !!f.season + (parseFloat(f.maxKm) > 0 ? 1 : 0) + f.attrs.length + !!f.onlyNew + !!(f.q || '').trim();
  },

  areas() { return [...new Set(this.rows.map(r => r.a).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'he')); },

  pointsGeoJSON(rows) {
    return { type: 'FeatureCollection', features: rows.filter(r => r.lat != null).map(r => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [r.lon, r.lat] },
      properties: { nakeb: r.id, name: r.t, icon: `nakeb-${levelIdx(r.l)}${this.isNew(r) ? '-new' : ''}` } })) };
  },

  poisGeoJSON(rows) {
    const features = [];
    for (const r of rows) for (const [lon, lat, title] of r.pois || []) {
      features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { nakebPoi: r.id, name: title, hike: r.t } });
    }
    return { type: 'FeatureCollection', features };
  },
};

// Setup link from the add-on's page: https://oritre.github.io/offroad-nav/#nakeb=<base64url JSON {u, k}>
export function configFromHash(hash = location.hash) {
  const m = hash.match(/[#&]nakeb=([\w-]+)/);
  if (!m) return null;
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = new TextDecoder().decode(Uint8Array.from(atob(b64 + '==='.slice((b64.length + 3) % 4)), c => c.charCodeAt(0)));
    const cfg = JSON.parse(json);
    return cfg.u && cfg.k ? cfg : null;
  } catch { return null; }
}

// Map icons: a rounded tag in the difficulty colour with a white "נ", so Nakeb routes stand out from the round open-data dots.
// "-new" adds a yellow corner dot for routes added in the last NEW_DAYS days.
export function addNakebIcons(map) {
  const px = 2, size = 30;
  const make = (color, isNew) => {
    const c = document.createElement('canvas'); c.width = c.height = size * px;
    const g = c.getContext('2d'); g.scale(px, px);
    const r = 7, x = 3, y = 3, w = size - 6, h = size - 6;
    g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
    g.fillStyle = color; g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = 3; g.fill(); g.shadowBlur = 0;
    g.lineWidth = 2.5; g.strokeStyle = '#fff'; g.stroke();
    g.fillStyle = '#fff'; g.font = 'bold 17px Arial, "Noto Sans Hebrew", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('נ', size / 2, size / 2 + 1);
    if (isNew) { g.beginPath(); g.arc(size - 6, 6, 5, 0, Math.PI * 2); g.fillStyle = '#ffd600'; g.fill(); g.lineWidth = 1.5; g.strokeStyle = '#fff'; g.stroke(); }
    return g.getImageData(0, 0, c.width, c.height);
  };
  [...LEVELS.map(l => l.color), '#6d4c41'].forEach((col, i) => {
    map.addImage(`nakeb-${i}`, make(col, false), { pixelRatio: px });
    map.addImage(`nakeb-${i}-new`, make(col, true), { pixelRatio: px });
  });
  // Points of interest along Nakeb routes: small green diamond.
  const c = document.createElement('canvas'); c.width = c.height = 18 * px;
  const g = c.getContext('2d'); g.scale(px, px);
  g.beginPath(); g.moveTo(9, 1.5); g.lineTo(16.5, 9); g.lineTo(9, 16.5); g.lineTo(1.5, 9); g.closePath();
  g.fillStyle = '#00897b'; g.fill(); g.lineWidth = 2; g.strokeStyle = '#fff'; g.stroke();
  map.addImage('nakeb-poi', g.getImageData(0, 0, c.width, c.height), { pixelRatio: px });
}
