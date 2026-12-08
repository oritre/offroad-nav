// Guided routes: a route line plus numbered stations; each station's reading opens (and can be read aloud)
// when you arrive within ARRIVE_M of it. Route files are private and never ship with the app:
// they are imported from a file or read from the owner's private Google Drive folder (see drive.js).
//
// Route JSON format (v1):
// { "id": "43257", "title": "...", "intro": [[type, text], ...], "line": [[lon,lat],...], "driveLine": [[lon,lat],...],
//   "stations": [{ "n": 1, "name": "...", "lat": 33.2, "lon": 35.7, "role": "walking"|"driving access", "blocks": [[type, text], ...] }] }
// block types: h = heading, p = paragraph, v = verse/quote, d = driving direction.
import { idb } from './idb.js';
import { distance } from './geo.js';
import { $, esc, toast } from './ui.js';

export const ARRIVE_M = 45;
// Stations placed automatically from a drawn map are typically 50-180 m off, so they get a wider arrival radius.
// Stations placed by hand on the map (conf 'hand') are usually within a few dozen metres.
const RADIUS = { high: 120, medium: 160, hand: 60 };
export const arriveRadius = s => RADIUS[s.conf] || ARRIVE_M;

export function normalizeRoute(raw, fallbackId) {
  // Accept the stations.json produced by the route pipeline as well as the v1 format.
  const stations = (raw.stations || []).map(s => ({
    n: s.n ?? s.number, name: s.short_name || s.name, lat: s.lat ?? null, lon: s.lon ?? null, role: s.role || 'walking',
    conf: s.conf || null, blocks: s.blocks || [],
  }));
  return {
    id: String(raw.id || raw.post_id || fallbackId || Date.now()),
    title: raw.title || raw.route || 'מסלול',
    intro: raw.intro || [],
    line: raw.line || [], driveLine: raw.driveLine || [],
    extraLines: raw.extraLines || [], extraDriveLines: raw.extraDriveLines || [],
    fit: raw.fit || null, start: raw.start || null, navLinks: raw.navLinks || [], mapImage: raw.mapImage || null, category: raw.category || null,
    stations, importedAt: Date.now(),
  };
}

// Text helpers --------------------------------------------------------------
// Hebrew points/cantillation: a quote with many of them is a Tanakh (or other source) quote.
const NIQQUD = /[\u0591-\u05C7]/g;
const isPointed = t => (t.match(NIQQUD) || []).length >= 6 && (t.match(NIQQUD) || []).length / t.replace(/\s/g, '').length > 0.18;
// Quoted spans: “…”, "…", ״…״ or „…“.
const QUOTE = /([“"״„])([^“”"״„]{6,}?)([”"״“])/g;

const escText = s => String(s ?? '').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
// Turns plain paragraph text into HTML: pointed quotes become emphasized verses, "(N)" becomes a tappable station chip,
// and inline links (from the archive) become real links.
function richText(text, links, stationNums) {
  let html = escText(text);
  html = html.replace(QUOTE, (m, a, body, b) => isPointed(body) ? `<q class="vq">${body}</q>` : m);
  if (stationNums?.size) {
    html = html.replace(/\((\d{1,2})\)/g, (m, n) => stationNums.has(Number(n)) ? `<button type="button" class="stref" data-st="${n}" aria-label="תחנה ${n}">${n}</button>` : m);
  }
  for (const l of links || []) {
    if (!l?.t || !l?.href) continue;
    const t = escText(l.t);
    const i = html.indexOf(t);
    if (i >= 0) html = html.slice(0, i) + linkHtml(l.t, l.href, true) + html.slice(i + t.length);
  }
  return html;
}

// A coordinate inside a Waze / Google Maps link, so the app can navigate there by itself too.
// Waze short links carry a geohash: waze.com/ul/h<geohash>.
function geohash(h) {
  const B = '0123456789bcdefghjkmnpqrstuvwxyz';
  let lat = [-90, 90], lon = [-180, 180], even = true;
  for (const c of h) {
    const v = B.indexOf(c); if (v < 0) return null;
    for (let m = 16; m; m >>= 1) {
      const r = even ? lon : lat, mid = (r[0] + r[1]) / 2;
      if (v & m) r[0] = mid; else r[1] = mid;
      even = !even;
    }
  }
  return [(lon[0] + lon[1]) / 2, (lat[0] + lat[1]) / 2];
}
export function linkCoord(href) {
  try {
    const u = new URL(href);
    const gh = /(^|\.)waze\.com$/i.test(u.hostname) && u.pathname.match(/^\/ul\/h([0-9b-hjkmnp-z]{5,12})$/);
    if (gh) return geohash(gh[1]);
    const ll = u.searchParams.get('ll') || u.searchParams.get('q') || u.searchParams.get('query') || u.searchParams.get('destination') || u.searchParams.get('daddr')
      || (u.pathname.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || [])[0]?.slice(1);
    const m = ll && ll.match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
    if (m) return [Number(m[2]), Number(m[1])];
  } catch { /* not a URL */ }
  return null;
}
const isWaze = href => /(^|\.)waze\.com$/i.test((() => { try { return new URL(href).hostname; } catch { return ''; } })());

function linkHtml(label, href, inline = false) {
  const safe = /^https?:/i.test(href) ? href : null;
  const at = linkCoord(href);
  if (!safe && !href.startsWith('#')) return esc(label);
  if (href.startsWith('#')) return `<a class="${inline ? 'inlink' : 'linkbtn'}" href="${esc(href)}" data-jump="${esc(href.slice(1))}">${esc(label)}</a>`;
  if (inline) return `<a class="inlink" href="${esc(safe)}" target="_blank" rel="noopener">${esc(label)}</a>`;
  return `<div class="linkrow"><a class="linkbtn" href="${esc(safe)}" target="_blank" rel="noopener">${isWaze(href) ? '🚗 ' : '🔗 '}${esc(label)}</a>`
    + (at ? `<button type="button" class="linkbtn sec" data-navlat="${at[1]}" data-navlon="${at[0]}">🧭 נווט באפליקציה</button>` : '') + '</div>';
}

// Block types: h heading, p paragraph, v verse/quote box, d driving directions, a link [a, label, href],
// a section heading is [h, title, { id }] (target of "#id" links, e.g. the second part of a route).
// A p/d block may carry inline links as a third element: [{ t: 'text in the paragraph', href }].
export function blocksToHtml(blocks, stationNums) {
  return (blocks || []).map(([t, text, extra]) => {
    if (t === 'h') return extra?.id ? `<h3 class="section" id="sec-${esc(extra.id)}">${richText(text, null, null)}</h3>` : `<h3>${richText(text, null, null)}</h3>`;
    if (t === 'a') return linkHtml(text, extra || '');
    if (t === 'v') return `<blockquote class="verse">${esc(text).replace(/\n/g, '<br>')}</blockquote>`;
    const body = richText(text, Array.isArray(extra) ? extra : null, stationNums).replace(/\n+/g, '<br>');
    if (t === 'd') return `<p class="dir">${body}</p>`;
    // A whole paragraph that is a pointed quote reads as a verse box.
    if (isPointed(text) && /^[“"״„]/.test(text.trim())) return `<blockquote class="verse">${body.replace(/<\/?q[^>]*>/g, '')}</blockquote>`;
    return `<p>${body}</p>`;
  }).join('');
}

export function blocksToSpeech(blocks) { return (blocks || []).filter(([t]) => t === 'p' || t === 'v' || t === 'h').map(([, x]) => x).join('\n'); }

// --- reader -----------------------------------------------------------------
// The reader is a full-screen page on phones: title, previous/next station, text size, read aloud,
// navigate to the station, and the station text. Android's back button closes it (see ui.js).
let speakingText = '';
let readerCtx = null; // { route, n } when showing a station
export const readerHooks = { navTo: null, onOpen: null, onClose: null };
const READ_SIZES = [16, 18, 20, 23, 26];
let readSize = 18;
idb.kvGet('readSize', 18).then(v => { readSize = v; document.documentElement.style.setProperty('--read-size', readSize + 'px'); });
export function changeReadSize(dir) {
  const i = Math.max(0, Math.min(READ_SIZES.length - 1, READ_SIZES.indexOf(readSize) + dir));
  readSize = READ_SIZES[i < 0 ? 1 : i];
  document.documentElement.style.setProperty('--read-size', readSize + 'px');
  idb.kvSet('readSize', readSize);
}

function showReader(title, html, ctx) {
  readerCtx = ctx || null;
  $('#readerTitle').textContent = title;
  $('#readerBody').innerHTML = html;
  $('#readerBody').scrollTop = 0;
  const r = ctx?.route, i = r ? r.stations.findIndex(s => s.n === ctx.n) : -1;
  const intro = !!r && ctx.n == null; // the route's opening text: "next" leads to the first station
  $('#readerPrev').disabled = !(i > 0);
  $('#readerNext').disabled = !(intro ? r.stations.length : i >= 0 && i < r.stations.length - 1);
  $('#readerSteps').classList.toggle('hidden', i < 0 && !intro);
  $('#readerPos').textContent = i >= 0 ? `תחנה ${i + 1} מתוך ${r.stations.length}` : intro ? 'פתיחה' : '';
  const st = i >= 0 ? r.stations[i] : null;
  $('#readerNav').classList.toggle('hidden', !(st && located(st)));
  $('#readerMap').classList.toggle('hidden', !(st && located(st)));
  const wasHidden = $('#reader').classList.contains('hidden');
  $('#reader').classList.remove('hidden');
  if (wasHidden) readerHooks.onOpen?.();
}

export function openReader(title, blocks, ctx) {
  const nums = ctx?.route ? new Set(ctx.route.stations.map(s => Number(s.n))) : null;
  showReader(title, blocksToHtml(blocks, nums) || '<p class="dir">אין טקסט לתחנה הזו.</p>', ctx);
  speakingText = blocksToSpeech(blocks);
  if (guide.autoSpeak) speak(speakingText); else speechSynthesis?.cancel();
}
export function openStation(route, n) {
  const s = route?.stations.find(x => String(x.n) === String(n));
  if (!s) return;
  openReader(`${s.n} · ${s.name}`, s.blocks, { route, n: s.n });
}
export function stepStation(dir) {
  if (!readerCtx) return;
  const r = readerCtx.route, i = r.stations.findIndex(s => s.n === readerCtx.n) + dir;
  if (r.stations[i]) openStation(r, r.stations[i].n);
}
export function readerStation() {
  return readerCtx?.n != null ? readerCtx.route.stations.find(s => s.n === readerCtx.n) : null;
}
export function closeReader() {
  if ($('#reader').classList.contains('hidden')) return;
  $('#reader').classList.add('hidden'); speechSynthesis?.cancel();
  readerCtx = null;
  if (imageUrl) { URL.revokeObjectURL(imageUrl); imageUrl = null; }
  readerHooks.onClose?.();
}

// Taps inside the reader text: station chips, in-page section links, "navigate in the app" buttons.
document.addEventListener('click', e => {
  const body = $('#readerBody');
  if (!body || !body.contains(e.target)) return;
  const st = e.target.closest('[data-st]');
  if (st && readerCtx) { e.preventDefault(); return openStation(readerCtx.route, st.dataset.st); }
  const jump = e.target.closest('[data-jump]');
  if (jump) {
    e.preventDefault();
    const target = body.querySelector(`#sec-${CSS.escape(jump.dataset.jump)}`);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else if (readerCtx) jumpToSectionStation(jump.dataset.jump);
    return;
  }
  const nav = e.target.closest('[data-navlat]');
  if (nav) { e.preventDefault(); readerHooks.navTo?.({ name: nav.closest('.linkrow')?.querySelector('a')?.textContent.replace(/^\W+/, '') || 'נקודת ניווט', coord: [Number(nav.dataset.navlon), Number(nav.dataset.navlat)] }); }
});
// A section link whose target is in another station's text opens that station at the section.
function jumpToSectionStation(id) {
  const r = readerCtx.route;
  const s = r.stations.find(x => (x.blocks || []).some(b => b[0] === 'h' && b[2]?.id === id));
  if (!s) return;
  openStation(r, s.n);
  requestAnimationFrame(() => $('#readerBody').querySelector(`#sec-${CSS.escape(id)}`)?.scrollIntoView({ block: 'start' }));
}
// Shows an image (e.g. the route's drawn map) in the reader; pinch-zoom works inside it.
let imageUrl = null;
export function openImage(title, blob) {
  closeReader();
  imageUrl = URL.createObjectURL(blob);
  showReader(title, `<img class="route-map" src="${imageUrl}" alt="">`, null);
  speakingText = '';
}
export const located = s => s.lat != null && s.lon != null;
// Low-confidence stations are shown on the map but never pop up by themselves (they can be far off).
export const autoOpens = s => located(s) && s.conf !== 'low';

export function speak(text) {
  if (!('speechSynthesis' in window) || !text) return toast('הקראה לא נתמכת בדפדפן הזה');
  speechSynthesis.cancel();
  const voices = speechSynthesis.getVoices();
  const he = voices.find(v => /^he|^iw/i.test(v.lang));
  // Long texts are split so the browser does not cut them off.
  const parts = text.match(/[^.!?\n]{1,220}[.!?\n]?/g) || [text];
  for (const p of parts) {
    const u = new SpeechSynthesisUtterance(p);
    u.lang = 'he-IL'; if (he) u.voice = he; u.rate = 0.95;
    speechSynthesis.speak(u);
  }
}
export function toggleSpeak() {
  if (speechSynthesis?.speaking) speechSynthesis.cancel(); else speak(speakingText);
}

// --- guiding state ----------------------------------------------------------
export const guide = {
  route: null, visited: new Set(), autoSpeak: false, wakeLock: null, onUpdate: null,

  async start(route) {
    this.route = route;
    this.visited = new Set(await idb.kvGet(`visited:${route.id}`, []));
    this.autoSpeak = await idb.kvGet('autoSpeak', false);
    try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported */ }
    await idb.kvSet('activeRoute', route.id);
    this.onUpdate?.();
  },

  async stop() {
    this.route = null;
    try { await this.wakeLock?.release(); } catch { /* ignore */ }
    this.wakeLock = null;
    await idb.kvSet('activeRoute', null);
    this.onUpdate?.();
  },

  async resetProgress() {
    if (!this.route) return;
    this.visited.clear();
    await idb.kvSet(`visited:${this.route.id}`, []);
    this.onUpdate?.();
  },

  nextStation(pos) {
    if (!this.route) return null;
    const left = this.route.stations.filter(s => !this.visited.has(s.n) && autoOpens(s));
    if (!left.length) return null;
    if (!pos) return left[0];
    return left.reduce((a, b) => distance(pos, [a.lon, a.lat]) <= distance(pos, [b.lon, b.lat]) ? a : b);
  },

  // Called on every GPS fix.
  async onPosition(pos) {
    if (!this.route) return;
    for (const s of this.route.stations) {
      if (this.visited.has(s.n) || !autoOpens(s)) continue;
      if (distance(pos, [s.lon, s.lat]) <= arriveRadius(s)) {
        this.visited.add(s.n);
        await idb.kvSet(`visited:${this.route.id}`, [...this.visited]);
        navigator.vibrate?.([200, 100, 200]);
        openStation(this.route, s.n);
        this.onUpdate?.();
        break;
      }
    }
  },
};

// Re-acquire the wake lock when the app returns to the foreground.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && guide.route && (!guide.wakeLock || guide.wakeLock.released)) {
    try { guide.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ }
  }
});

export async function fetchLibraryIndex(base) {
  const r = await fetch(new URL('routes.json', base.endsWith('/') ? base : base + '/'), { credentials: 'include' });
  if (!r.ok) throw new Error('library ' + r.status);
  return r.json();
}
export async function fetchLibraryRoute(base, id) {
  const r = await fetch(new URL(`routes/${encodeURIComponent(id)}.json`, base.endsWith('/') ? base : base + '/'), { credentials: 'include' });
  if (!r.ok) throw new Error('route ' + r.status);
  return normalizeRoute(await r.json(), id);
}
