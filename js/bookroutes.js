// Guided reading routes (the Tanakh routes and the other private routes in the owner's Drive) as book markers on the map.
// The route files stay private in Drive. What the map needs (title, category, start point) comes from the Drive
// index (routes.json), kept on the device after each Drive listing, plus the routes already saved on the device.
// Drive needs a tap to sign in, so the list on the device is refreshed whenever the Drive library is opened.
import { idb } from './idb.js';

const KEY = 'drive:index';
export const TANAKH = 'מסלולי תנ״ך';
export const isTanakh = cat => /תנ.?ך/.test(cat || '');
export const BOOK_COLORS = { tanakh: '#5e35b1', other: '#8d4b1f' };

export const bookRoutes = {
  rows: [],        // Drive index rows: { id (Drive file id), file, title, category, region, length_km, stations, lat, lon, ... }
  folderIds: [],
  at: 0,

  async load() {
    const c = await idb.get('cache', KEY);
    if (c) Object.assign(this, { rows: c.rows || [], folderIds: c.folderIds || [], at: c.t || 0 });
  },

  async store(res) {
    this.rows = res.files.map(({ search, dist, ...f }) => f);
    this.folderIds = res.folderIds || [];
    this.at = Date.now();
    await idb.put('cache', { key: KEY, t: this.at, rows: this.rows, folderIds: this.folderIds });
  },

  row(id) { return this.rows.find(r => r.id === id); },

  // One marker per route: Drive index rows, and saved routes that the index does not list (e.g. imported files).
  features(saved) {
    const byDrive = new Map(saved.filter(r => r.driveId).map(r => [r.driveId, r]));
    const out = [];
    const startOf = r => r.start || r.line?.[0] || (s => s && [s.lon, s.lat])(r.stations?.find(s => s.lat != null && s.lon != null));
    for (const f of this.rows) {
      const s = byDrive.get(f.id);
      const c = f.lat != null && f.lon != null ? [f.lon, f.lat] : s && startOf(s);
      if (!c) continue;
      out.push(feature(c, { bookId: f.id, saved: s ? s.id : '', name: f.title, category: f.category || s?.category || '' }));
    }
    for (const s of saved) {
      if (s.driveId && this.row(s.driveId)) continue;
      const c = startOf(s);
      if (c) out.push(feature(c, { bookId: '', saved: s.id, name: s.title, category: s.category || '' }));
    }
    return { type: 'FeatureCollection', features: out };
  },
};

function feature(coord, p) {
  const kind = isTanakh(p.category) ? 'tanakh' : 'other';
  return { type: 'Feature', geometry: { type: 'Point', coordinates: coord.slice(0, 2) },
    properties: { ...p, icon: `book-${kind}${p.saved ? '-saved' : ''}` } };
}

// Icon: a rounded tag (purple for Tanakh, brown for other routes) with a white open book; "-saved" adds a green
// corner dot when the route is already on the device and works with no signal.
export function addBookIcons(map) {
  const px = 2, size = 30;
  const make = (color, saved) => {
    const c = document.createElement('canvas'); c.width = c.height = size * px;
    const g = c.getContext('2d'); g.scale(px, px);
    const r = 7, x = 3, y = 3, w = size - 6, h = size - 6;
    g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
    g.fillStyle = color; g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = 3; g.fill(); g.shadowBlur = 0;
    g.lineWidth = 2.5; g.strokeStyle = '#fff'; g.stroke();
    // Open book: two pages meeting at a spine, with a few text lines.
    const cx = size / 2, top = 9.5, bot = 21;
    g.fillStyle = '#fff';
    g.beginPath(); g.moveTo(cx, top + 1.5); g.quadraticCurveTo(cx - 4, top - 0.5, cx - 8.5, top); g.lineTo(cx - 8.5, bot - 1.5); g.quadraticCurveTo(cx - 4, bot - 2, cx, bot); g.closePath(); g.fill();
    g.beginPath(); g.moveTo(cx, top + 1.5); g.quadraticCurveTo(cx + 4, top - 0.5, cx + 8.5, top); g.lineTo(cx + 8.5, bot - 1.5); g.quadraticCurveTo(cx + 4, bot - 2, cx, bot); g.closePath(); g.fill();
    g.strokeStyle = color; g.lineWidth = 1;
    g.beginPath(); g.moveTo(cx, top + 1.5); g.lineTo(cx, bot); g.stroke();
    for (const dy of [3.5, 6, 8.5]) {
      g.beginPath(); g.moveTo(cx - 6.5, top + dy); g.lineTo(cx - 2, top + dy + 0.4); g.moveTo(cx + 2, top + dy + 0.4); g.lineTo(cx + 6.5, top + dy); g.stroke();
    }
    if (saved) { g.beginPath(); g.arc(size - 6, 6, 4.5, 0, Math.PI * 2); g.fillStyle = '#43a047'; g.fill(); g.lineWidth = 1.5; g.strokeStyle = '#fff'; g.stroke(); }
    return g.getImageData(0, 0, c.width, c.height);
  };
  for (const [k, col] of Object.entries(BOOK_COLORS)) {
    map.addImage(`book-${k}`, make(col, false), { pixelRatio: px });
    map.addImage(`book-${k}-saved`, make(col, true), { pixelRatio: px });
  }
}
