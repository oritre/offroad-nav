import { BASEMAPS, RASTER_OVERLAYS, DEM } from './basemaps.js';
import { POI_LAYERS, loadPoiLayer, loadWikipedia, weatherAt, WMO } from './overlays.js';
import { idb } from './idb.js';
import { sync } from './sync.js';
import { distance, bearing, lineLength, fmtDist, fmtTime, bboxOf, parseFile, toGPX, download, routeToGPX, shareOrDownload } from './geo.js';
import { downloadArea, countTiles, cacheStats, clearTiles, MAX_TILES } from './offline.js';
import { guide, openReader, openStation, stepStation, readerStation, readerHooks, changeReadSize, openImage, closeReader, toggleSpeak, normalizeRoute, located, ARRIVE_M } from './guided.js';
import { applyEdits, editId, needsFix } from './routeEdit.js';
import { listDriveRoutes, getDriveRoute, getDriveImage, DRIVE_FOLDER } from './drive.js';
import { bookRoutes, addBookIcons, isTanakh } from './bookroutes.js';
import { $, esc, openSheet, closeSheet, sheetOpen, toast, swatches, bindSwatches, overlayOpened, overlayClosed } from './ui.js';
import { IHM, IHM_SITE, IHM_POINT_LAYERS, IHM_ROUTE_LAYERS, ihmCat, ihmDiff, ihmId, ihmName, ihmDesc, ihmLink, osmLink, ihmFullRoute, ihmSearch, addIhmLayers, setIhmVisible } from './ihm.js';
import { PartsSource, GLYPHS, SPRITE, BLOCKED, getManifest, savedState, downloadLayer, deleteLayer, downloadDem, deleteDem, demEstimate, demTileCount, DEM_MAX_Z, storageInfo, fmtMB, COUNTRY_BOUNDS } from './country.js';
import { nakeb, LEVELS, ATTRS, DURATIONS, SEASONS, NEW_DAYS, NAKEB_SITE, levelColor, configFromHash, addNakebIcons, emptyFilter } from './nakeb.js';

const ISRAEL = [35.0, 31.6];
const settings = {
  base: await idb.kvGet('base', 'ihm'),
  overlays: new Set(await idb.kvGet('overlays', [])),
  pois: new Set(await idb.kvGet('pois', [])),
  wiki: await idb.kvGet('wiki', false),
  hillshade: await idb.kvGet('hillshade', false),
  terrain: await idb.kvGet('terrain', false),
  nakeb: await idb.kvGet('nakebOn', true),
  books: await idb.kvGet('booksOn', true),
  ihmPoints: await idb.kvGet('ihmPoints', true),
  ihmRoutes: await idb.kvGet('ihmRoutes', true),
  osmTrails: await idb.kvGet('osmTrails', false),
};
await nakeb.load();
await bookRoutes.load();
// Nakeb state (declared up here: the map's load handler and the sync callback can run before the rest of the module).
const NAKEB_CFG_ID = 'cfg-nakeb';
let nakebShown = null, nakebBusy = false, nakebRecheck;
const view = await idb.kvGet('view', { center: ISRAEL, zoom: 7.5 });
// Hand-correction mode for the active guided route (see the editor section below); null when not editing.
let editor = null;

// ---------------------------------------------------------------- map
const sources = {}, layers = [];
for (const b of [...BASEMAPS.filter(x => !x.vector), ...RASTER_OVERLAYS]) {
  sources[b.id] = { type: 'raster', tiles: b.tiles, tileSize: 256, maxzoom: b.maxzoom, attribution: b.attribution };
}
sources.dem = { type: 'raster-dem', tiles: DEM.tiles, encoding: DEM.encoding, tileSize: DEM.tileSize, maxzoom: DEM.maxzoom, attribution: DEM.attribution };
for (const b of BASEMAPS.filter(x => !x.vector)) layers.push({ id: b.id, type: 'raster', source: b.id, layout: { visibility: b.id === settings.base ? 'visible' : 'none' } });
layers.push({ id: 'hillshade', type: 'hillshade', source: 'dem', layout: { visibility: settings.hillshade ? 'visible' : 'none' },
  paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#3b3424' } });
for (const o of RASTER_OVERLAYS) layers.push({ id: o.id, type: 'raster', source: o.id, paint: { 'raster-opacity': o.opacity },
  layout: { visibility: settings.overlays.has(o.id) ? 'visible' : 'none' } });

const map = new maplibregl.Map({
  container: 'map', center: view.center, zoom: view.zoom, maxPitch: 70, attributionControl: { compact: true },
  style: { version: 8, sources, layers }, dragRotate: true, pitchWithRotate: true,
});
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');

// Android Chrome drops the WebGL context of a page that sat in the background (or under GPU memory pressure):
// the map turns white and only the HTML markers stay. MapLibre does not always redraw after the context comes back,
// so if it is not restored within a few seconds, or the page comes back to the front with a lost context, reload.
// Everything (view, active route, recording) is restored from the device on start.
let glLostAt = 0;
const glLost = () => { try { return map.painter?.context?.gl?.isContextLost?.() === true; } catch { return false; } };
const reloadForMap = () => { if (glLost() && !document.hidden) location.reload(); };
map.on('webglcontextlost', () => { glLostAt = Date.now(); setTimeout(reloadForMap, 4000); });
map.on('webglcontextrestored', () => { glLostAt = 0; map.resize(); map.triggerRepaint(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && (glLostAt || glLost())) setTimeout(reloadForMap, 1500); });

// ---------------------------------------------------------------- whole-country vector maps (see country.js)
// OSM vector basemap + marked trails, read from PMTiles parts (on the device after download, else online).
const pmProtocol = new pmtiles.Protocol();
maplibregl.addProtocol('pmtiles', pmProtocol.tile);
const pmSources = { base: new PartsSource('base', idb), trails: new PartsSource('trails', idb) };
for (const src of Object.values(pmSources)) pmProtocol.add(new pmtiles.PMTiles(src));
try { maplibregl.setRTLTextPlugin(new URL('../vendor/mapbox-gl-rtl-text.js', import.meta.url).href, true); } catch { /* already set */ }
const OSM_ATTR = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · <a href="https://protomaps.com">Protomaps</a>';
const TRAIL_COLORS = { red: '#e03a2f', blue: '#1f6fd6', green: '#2e9b3c', black: '#222', orange: '#f08a00', yellow: '#e9c400', purple: '#8e3fc0', white: '#9e9e9e', brown: '#8a5a2b', gray: '#777', grey: '#777' };
let vectorLayerIds = [], styleExtrasSet = false;
function setStyleExtras() {
  if (styleExtrasSet) return; styleExtrasSet = true;
  map.setGlyphs(GLYPHS);
  map.setSprite(SPRITE);
}
// Adds the vector basemap (once), under the hillshade and every overlay.
function ensureVectorBase() {
  if (map.getSource('osmv')) return;
  setStyleExtras();
  map.addSource('osmv', { type: 'vector', url: `pmtiles://${pmSources.base.getKey()}`, attribution: OSM_ATTR });
  const vis = settings.base === 'osmv' ? 'visible' : 'none';
  const pm = basemaps.layers('osmv', basemaps.namedFlavor('light'), { lang: 'he' }).map(l => {
    l = { ...l, id: `pm-${l.id}`, layout: { ...(l.layout || {}), visibility: vis } };
    if (l.layout['text-font']) l.layout['text-font'] = Array.isArray(l.layout['text-font']) ? l.layout['text-font'] : ['Noto Sans Regular'];
    return l;
  });
  // Off-road extras: dirt tracks and footpaths from zoom 11, which the stock style only shows from 14.
  const iTrack = pm.findIndex(l => l.id === 'pm-roads_other');
  pm.splice(iTrack + 1, 0,
    { id: 'pm-x-tracks', type: 'line', source: 'osmv', 'source-layer': 'roads', minzoom: 11, layout: { visibility: vis, 'line-cap': 'round' },
      filter: ['all', ['!', ['has', 'is_tunnel']], ['==', ['get', 'kind_detail'], 'track']],
      paint: { 'line-color': '#9a6a3a', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.8, 15, 2.2, 18, 4], 'line-dasharray': [3, 1.5] } },
    { id: 'pm-x-paths', type: 'line', source: 'osmv', 'source-layer': 'roads', minzoom: 12, layout: { visibility: vis, 'line-cap': 'round' },
      filter: ['all', ['!', ['has', 'is_tunnel']], ['==', ['get', 'kind'], 'path'], ['!=', ['get', 'kind_detail'], 'track']],
      paint: { 'line-color': '#b4462f', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.6, 16, 1.8], 'line-dasharray': [1.5, 1.5] } });
  for (const l of pm) map.addLayer(l, 'hillshade');
  vectorLayerIds = pm.map(l => l.id);
}
function setVectorBaseVisible(on) {
  if (on) ensureVectorBase();
  for (const id of vectorLayerIds) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}
// Marked trails overlay (OSM route relations), coloured like the trail marks.
function ensureTrails() {
  if (map.getSource('osmtrails')) return;
  setStyleExtras();
  map.addSource('osmtrails', { type: 'vector', url: `pmtiles://${pmSources.trails.getKey()}`, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' });
  const color = ['match', ['get', 'c'], ...Object.entries(TRAIL_COLORS).flat(), ['case', ['==', ['slice', ['coalesce', ['get', 'c'], ''], 0, 1], '#'], ['get', 'c'], ['match', ['get', 't'], ['bicycle', 'mtb'], '#7b1fa2', '#c2185b']]];
  const before = map.getLayer('guide-drive') ? 'guide-drive' : undefined;
  map.addLayer({ id: 'osmtrails-casing', type: 'line', source: 'osmtrails', 'source-layer': 'trails', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#fff', 'line-opacity': 0.85, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 2, 14, 5.5, 17, 8] } }, before);
  map.addLayer({ id: 'osmtrails-line', type: 'line', source: 'osmtrails', 'source-layer': 'trails', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': color, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1, 14, 3, 17, 5] } }, before);
  map.addLayer({ id: 'osmtrails-label', type: 'symbol', source: 'osmtrails', 'source-layer': 'trails', minzoom: 13,
    layout: { 'symbol-placement': 'line', 'text-field': ['coalesce', ['get', 'n'], ['get', 'r'], ''], 'text-font': ['Noto Sans Regular'], 'text-size': 12 },
    paint: { 'text-color': '#333', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } }, before);
}
function setTrailsVisible(on) {
  if (on) ensureTrails();
  for (const id of ['osmtrails-casing', 'osmtrails-line', 'osmtrails-label']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}
map.on('moveend', () => idb.kvSet('view', { center: map.getCenter().toArray(), zoom: map.getZoom() }));

const empty = () => ({ type: 'FeatureCollection', features: [] });
map.on('load', () => {
  if (settings.terrain) map.setTerrain({ source: 'dem', exaggeration: 1.3 });
  map.addSource('pois', { type: 'geojson', data: empty() });
  map.addSource('mine', { type: 'geojson', data: empty() });
  map.addSource('guide', { type: 'geojson', data: empty() });
  map.addSource('rec', { type: 'geojson', data: empty() });
  map.addSource('navline', { type: 'geojson', data: empty() });
  map.addSource('accuracy', { type: 'geojson', data: empty() });
  map.addSource('editpts', { type: 'geojson', data: empty() });
  map.addSource('nakeb', { type: 'geojson', data: empty() });
  map.addSource('nakebpois', { type: 'geojson', data: empty() });
  map.addSource('nakebtrack', { type: 'geojson', data: empty() });
  addNakebIcons(map);

  map.addLayer({ id: 'accuracy', type: 'fill', source: 'accuracy', paint: { 'fill-color': '#1a73e8', 'fill-opacity': 0.12 } });
  map.addLayer({ id: 'guide-drive', type: 'line', source: 'guide', filter: ['==', ['get', 'kind'], 'drive'],
    paint: { 'line-color': '#6b6b6b', 'line-width': 3, 'line-dasharray': [2, 2] } });
  map.addLayer({ id: 'guide-walk-casing', type: 'line', source: 'guide', filter: ['==', ['get', 'kind'], 'walk'],
    paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.8 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  map.addLayer({ id: 'guide-walk', type: 'line', source: 'guide', filter: ['==', ['get', 'kind'], 'walk'],
    paint: { 'line-color': '#7d3cff', 'line-width': 5 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  // Walking line traced from a drawn map with a weak fit: dashed and lighter, as a hint only.
  map.addLayer({ id: 'guide-walk-approx', type: 'line', source: 'guide', filter: ['==', ['get', 'kind'], 'walk-approx'],
    paint: { 'line-color': '#7d3cff', 'line-width': 4, 'line-opacity': 0.6, 'line-dasharray': [1.5, 1.5] } });
  // Opened Nakeb route: main line in Nakeb brown with a white casing, alternatives dashed blue (as on the site).
  map.addLayer({ id: 'nakebtrack-casing', type: 'line', source: 'nakebtrack', filter: ['==', ['get', 'main'], true],
    paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.85 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  map.addLayer({ id: 'nakebtrack-main', type: 'line', source: 'nakebtrack', filter: ['==', ['get', 'main'], true],
    paint: { 'line-color': '#a0522d', 'line-width': 5 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  map.addLayer({ id: 'nakebtrack-alt', type: 'line', source: 'nakebtrack', filter: ['==', ['get', 'main'], false],
    paint: { 'line-color': '#0091ea', 'line-width': 4, 'line-dasharray': [2, 2] } });
  map.addLayer({ id: 'mine-lines', type: 'line', source: 'mine', filter: ['==', ['geometry-type'], 'LineString'],
    paint: { 'line-color': ['coalesce', ['get', 'color'], '#d63b2f'], 'line-width': 4 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  map.addLayer({ id: 'rec-line', type: 'line', source: 'rec', paint: { 'line-color': '#d63b2f', 'line-width': 4, 'line-dasharray': [1, 1] } });
  map.addLayer({ id: 'navline', type: 'line', source: 'navline', paint: { 'line-color': '#1a73e8', 'line-width': 3, 'line-dasharray': [2, 1.5] } });
  map.addLayer({ id: 'editpts', type: 'circle', source: 'editpts', paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#7d3cff', 'circle-stroke-width': 2.5 } });
  map.addLayer({ id: 'pois', type: 'circle', source: 'pois',
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3, 14, 7], 'circle-color': ['get', 'color'],
      'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 } });
  map.addLayer({ id: 'mine-points', type: 'circle', source: 'mine', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 8, 'circle-color': ['coalesce', ['get', 'color'], '#7d3cff'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } });

  // Israel Hiking Map (Mapeak) routes and points: lines under my own lines, pins under the Nakeb tags.
  addIhmLayers(map, { points: settings.ihmPoints, routes: settings.ihmRoutes, before: 'mine-lines' });
  if (settings.base === 'osmv') setVectorBaseVisible(true);
  if (settings.osmTrails) setTrailsVisible(true);

  map.addLayer({ id: 'nakeb-pois', type: 'symbol', source: 'nakebpois', minzoom: 12,
    layout: { 'icon-image': 'nakeb-poi', 'icon-allow-overlap': true } });
  map.addLayer({ id: 'nakeb-pts', type: 'symbol', source: 'nakeb',
    layout: { 'icon-image': ['get', 'icon'], 'icon-allow-overlap': true, 'icon-size': ['interpolate', ['linear'], ['zoom'], 7, 0.75, 12, 1] } });
  // Guided reading routes (Tanakh etc.) from my Drive: book tags, on top of everything else.
  map.addSource('books', { type: 'geojson', data: empty() });
  addBookIcons(map);
  map.addLayer({ id: 'book-pts', type: 'symbol', source: 'books',
    layout: { 'icon-image': ['get', 'icon'], 'icon-allow-overlap': true, 'icon-size': ['interpolate', ['linear'], ['zoom'], 7, 0.8, 12, 1.05] } });
  map.on('click', 'book-pts', e => showBookPopup(e.features[0]));
  map.on('mouseenter', 'book-pts', () => map.getCanvas().style.cursor = 'pointer');
  map.on('mouseleave', 'book-pts', () => map.getCanvas().style.cursor = '');
  for (const id of ['nakeb-pts', 'nakeb-pois']) {
    map.on('click', id, e => showNakebPopup(e.features[0]));
    map.on('mouseenter', id, () => map.getCanvas().style.cursor = 'pointer');
    map.on('mouseleave', id, () => map.getCanvas().style.cursor = '');
  }
  for (const id of [...IHM_POINT_LAYERS, ...IHM_ROUTE_LAYERS]) {
    map.on('mouseenter', id, () => map.getCanvas().style.cursor = 'pointer');
    map.on('mouseleave', id, () => map.getCanvas().style.cursor = '');
  }
  map.on('click', onIhmClick);
  for (const id of ['pois', 'mine-points', 'mine-lines']) {
    map.on('click', id, e => showFeaturePopup(e.features[0], e.lngLat));
    map.on('mouseenter', id, () => map.getCanvas().style.cursor = 'pointer');
    map.on('mouseleave', id, () => map.getCanvas().style.cursor = '');
  }
  renderMine();
  refreshPois();
  restoreRecording();
  restoreGuide();
  renderNakeb();
  nakebStartup();
  renderBooks();
});
map.on('moveend', debounce(refreshPois, 800));

// Long-press (touch) or right-click adds a point.
let pressTimer;
map.on('touchstart', e => { if (e.originalEvent.touches.length === 1) pressTimer = setTimeout(() => { if (!editor) editPoint(null, e.lngLat); }, 650); });
['touchend', 'touchmove', 'dragstart', 'zoomstart'].forEach(ev => map.on(ev, () => clearTimeout(pressTimer)));
map.on('contextmenu', e => { if (!editor) editPoint(null, e.lngLat); });

// ---------------------------------------------------------------- user items (synced)
const items = new Map((await idb.all('items')).map(i => [i.id, i]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

async function saveItem(item) {
  item.updatedAt = Date.now();
  items.set(item.id, item);
  await idb.put('items', item);
  renderMine();
  sync.push(item).catch(() => toast('השמירה בענן תושלם כשתחזור הקליטה'));
}
async function deleteItem(id) {
  const it = items.get(id); if (!it) return;
  await saveItem({ ...it, deleted: true, geometry: { type: 'Point', coordinates: [0, 0] } });
}
// Route corrections (kind 'routeEdit') are synced like other items but are not shown as my points or tracks.
// Settings synced between devices (kind 'config', e.g. the Nakeb connection) are not shown either.
function liveItems(kind) { return [...items.values()].filter(i => !i.deleted && (kind ? i.kind === kind : i.kind !== 'routeEdit' && i.kind !== 'config')); }

function renderMine() {
  const src = map.getSource('mine'); if (!src) return;
  src.setData({ type: 'FeatureCollection', features: liveItems().filter(i => !i.hidden).map(i => ({ type: 'Feature', geometry: i.geometry,
    properties: { id: i.id, kind: i.kind, name: i.name, desc: i.desc || '', color: i.color || null, mine: true } })) });
}

sync.onChange(state => {
  const chip = $('#syncChip');
  const label = { off: 'מקומי בלבד', signedout: 'לא מחובר', syncing: 'מסנכרן…', live: 'מסונכרן ✓', offline: 'שמור, יסונכרן', error: 'שגיאת סנכרון', denied: 'חשבון לא מורשה' }[state] || state;
  chip.textContent = label;
  chip.classList.toggle('ok', state === 'live');
  updateBookChip();
});
sync.init(async remote => {
  for (const r of remote) {
    const local = items.get(r.id);
    if (!local || (r.updatedAt || 0) > (local.updatedAt || 0)) { items.set(r.id, r); await idb.put('items', r); }
  }
  renderMine();
  // A correction made on another device applies to the route running here right away.
  if (guide.route && !editor && remote.some(r => r.kind === 'routeEdit' && r.routeId === guide.route.id)) reloadActiveRoute();
  // The Nakeb connection set up on another device.
  const cfg = remote.find(r => r.id === NAKEB_CFG_ID && !r.deleted);
  if (cfg && await nakeb.setConfig(cfg)) refreshNakeb(true);
}).catch(() => toast('הסנכרון לא זמין כרגע'));

// ---------------------------------------------------------------- open data
let poiFeatures = [];
async function refreshPois() {
  const src = map.getSource('pois'); if (!src) return;
  const wanted = POI_LAYERS.filter(l => settings.pois.has(l.id));
  if ((!wanted.length && !settings.wiki) || map.getZoom() < 10) { src.setData(empty()); return; }
  const all = [];
  await Promise.all(wanted.map(async l => {
    try { all.push(...await loadPoiLayer(map, l, { idb })); } catch { toast(`לא ניתן לטעון: ${l.name}`); }
  }));
  if (settings.wiki) all.push(...await loadWikipedia(map, { idb }));
  poiFeatures = all;
  src.setData({ type: 'FeatureCollection', features: all });
}

// ---------------------------------------------------------------- popups
let popup;
function showFeaturePopup(f, lngLat) {
  if (editor) return;
  const p = f.properties;
  const coord = f.geometry.type === 'Point' ? f.geometry.coordinates : [lngLat.lng, lngLat.lat];
  let html = `<div class="popup"><h4>${p.icon ? p.icon + ' ' : ''}${esc(p.name)}</h4>`;
  if (p.desc) html += `<p>${esc(p.desc)}</p>`;
  if (p.kind === 'track') {
    const it = items.get(p.id);
    if (it) html += `<p>אורך: ${fmtDist(lineLength(it.geometry.coordinates))}</p>`;
  }
  html += '<div class="btns">';
  if (f.geometry.type === 'Point') html += `<button class="btn primary" data-act="nav">נווט לכאן</button>`;
  if (p.mine) html += `<button class="btn" data-act="edit">עריכה</button><button class="btn" data-act="gpx">GPX</button><button class="btn danger" data-act="del">מחק</button>`;
  else html += `<button class="btn" data-act="save">שמור אצלי</button>`;
  if (p.url) html += `<a class="btn" href="${esc(p.url)}" target="_blank" rel="noopener">ויקיפדיה</a>`;
  if (p.osm) html += `<a class="btn" href="${esc(p.osm)}" target="_blank" rel="noopener">OSM</a>`;
  html += '</div></div>';
  popup?.remove();
  popup = new maplibregl.Popup({ maxWidth: '290px' }).setLngLat(coord).setHTML(html).addTo(map);
  const el = popup.getElement();
  el.querySelector('[data-act=nav]')?.addEventListener('click', () => { popup.remove(); startNav({ name: p.name, coord }); });
  el.querySelector('[data-act=edit]')?.addEventListener('click', () => { popup.remove(); p.kind === 'track' ? editTrack(items.get(p.id)) : editPoint(items.get(p.id)); });
  el.querySelector('[data-act=del]')?.addEventListener('click', async () => { if (confirm(`למחוק את "${p.name}"?`)) { popup.remove(); await deleteItem(p.id); } });
  el.querySelector('[data-act=gpx]')?.addEventListener('click', () => { const it = items.get(p.id); download(`${it.name}.gpx`, toGPX([it], it.name)); });
  el.querySelector('[data-act=save]')?.addEventListener('click', async () => {
    popup.remove();
    await saveItem({ id: uid(), kind: 'point', name: p.name, desc: [p.desc, p.url || p.osm].filter(Boolean).join('\n'), color: '#1e88e5', geometry: { type: 'Point', coordinates: coord } });
    toast('נשמר בנקודות שלך');
  });
}

// ---------------------------------------------------------------- edit forms
function editPoint(item, lngLat) {
  const isNew = !item;
  item = item || { id: uid(), kind: 'point', name: '', desc: '', color: '#7d3cff', geometry: { type: 'Point', coordinates: [lngLat.lng, lngLat.lat] } };
  let color = item.color || '#7d3cff';
  const [lon, lat] = item.geometry.coordinates;
  openSheet('edit', isNew ? 'נקודה חדשה' : 'עריכת נקודה', `
    <label class="field"><span>שם</span><input id="fName" value="${esc(item.name)}" placeholder="למשל: חניה, מעיין, תצפית"></label>
    <label class="field"><span>תיאור</span><textarea id="fDesc">${esc(item.desc)}</textarea></label>
    <div class="field"><span>צבע</span>${swatches(color)}</div>
    <p class="note">${lat.toFixed(5)}, ${lon.toFixed(5)}</p>
    <div class="btns"><button class="btn primary" id="fSave">שמור</button><button class="btn" id="fCancel">ביטול</button></div>`, root => {
    bindSwatches(root, c => color = c);
    root.querySelector('#fName').focus();
    root.querySelector('#fCancel').onclick = closeSheet;
    root.querySelector('#fSave').onclick = async () => {
      await saveItem({ ...item, name: root.querySelector('#fName').value.trim() || 'נקודה', desc: root.querySelector('#fDesc').value.trim(), color });
      closeSheet(); toast('נשמר');
    };
  });
}

function editTrack(item) {
  let color = item.color || '#d63b2f';
  openSheet('edit', 'עריכת מסלול', `
    <label class="field"><span>שם</span><input id="fName" value="${esc(item.name)}"></label>
    <label class="field"><span>תיאור</span><textarea id="fDesc">${esc(item.desc || '')}</textarea></label>
    <div class="field"><span>צבע</span>${swatches(color)}</div>
    <p class="note">אורך ${fmtDist(lineLength(item.geometry.coordinates))}</p>
    <div class="btns"><button class="btn primary" id="fSave">שמור</button><button class="btn" id="fCancel">ביטול</button></div>`, root => {
    bindSwatches(root, c => color = c);
    root.querySelector('#fCancel').onclick = closeSheet;
    root.querySelector('#fSave').onclick = async () => {
      await saveItem({ ...item, name: root.querySelector('#fName').value.trim() || item.name, desc: root.querySelector('#fDesc').value.trim(), color });
      closeSheet();
    };
  });
}

// ---------------------------------------------------------------- GPS
// Location marker like a phone map: blue dot, a translucent beam toward the direction you face
// (phone compass when standing, GPS course when moving), and an accuracy circle.
// The locate button cycles: off -> follow me -> follow me with the map turned to where I face.
let me = null, meMarker, follow = 0, heading = null, headingSrc = null, watchId = null, compassAt = 0;
function startGps() {
  if (watchId != null) return;
  if (!navigator.geolocation) return toast('אין GPS במכשיר הזה');
  $('#gpsChip').textContent = 'GPS: מחפש…';
  watchId = navigator.geolocation.watchPosition(onFix, err => {
    $('#gpsChip').textContent = err.code === 1 ? 'GPS: אין הרשאה' : 'GPS: אין קליטה';
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
  startCompass();
}
function ensureMarker() {
  if (meMarker) return;
  const el = document.createElement('div'); el.className = 'me';
  el.innerHTML = `<svg class="beam" viewBox="0 0 120 120" width="120" height="120" aria-hidden="true">
    <defs><radialGradient id="beamG" cx="60" cy="60" r="58" gradientUnits="userSpaceOnUse">
      <stop offset="0.15" stop-color="#1a73e8" stop-opacity=".55"/><stop offset="1" stop-color="#1a73e8" stop-opacity="0"/></radialGradient></defs>
    <path d="M60 60 L38 6 A58 58 0 0 1 82 6 Z" fill="url(#beamG)"/></svg><div class="dot"></div>`;
  meMarker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat(me.coord).addTo(map);
}
function onFix(p) {
  const { longitude: lon, latitude: lat, accuracy, altitude, heading: h, speed } = p.coords;
  me = { coord: [lon, lat], accuracy, altitude, speed, t: p.timestamp };
  // Moving faster than a walk: the GPS course is steadier than the compass (which a car can disturb).
  if (h != null && !Number.isNaN(h) && speed > 2.5) setHeading(h, 'gps', true);
  else if (Date.now() - compassAt > 5000 && h != null && !Number.isNaN(h) && speed > 0.7) setHeading(h, 'gps', true);
  $('#gpsChip').textContent = `GPS: ±${Math.round(accuracy)} מ'${altitude != null ? ` · ${Math.round(altitude)} מ' גובה` : ''}`;
  ensureMarker();
  meMarker.setLngLat(me.coord);
  meMarker.getElement().classList.toggle('stale', Date.now() - p.timestamp > 15000);
  map.getSource('accuracy')?.setData(circle(me.coord, accuracy));
  if (follow) map.easeTo({ center: me.coord, bearing: follow === 2 && heading != null ? heading : map.getBearing(), duration: 500 });
  onRecordFix(p);
  updateNav();
  if (!editor) guide.onPosition(me.coord);
}
function circle([lon, lat], r) {
  const pts = [];
  for (let i = 0; i <= 40; i++) {
    const a = i / 40 * 2 * Math.PI;
    pts.push([lon + (r / (111320 * Math.cos(lat * Math.PI / 180))) * Math.cos(a), lat + (r / 110540) * Math.sin(a)]);
  }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [pts] } };
}

// Smoothed heading (handles the 359°→0° wrap), drawn at most once per animation frame.
let drawQueued = false;
function setHeading(deg, src, snap = false) {
  if (heading == null || snap) heading = deg;
  else { let d = ((deg - heading + 540) % 360) - 180; heading = (heading + d * 0.25 + 360) % 360; }
  headingSrc = src;
  if (drawQueued) return; drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    if (meMarker) { meMarker.setRotation(heading); meMarker.getElement().classList.add('has-heading'); }
    if (follow === 2 && me) map.jumpTo({ bearing: heading });
    updateNav();
  });
}
let compassOn = false;
function startCompass() {
  if (compassOn) return;
  const screenAngle = () => (screen.orientation?.angle ?? window.orientation ?? 0);
  const onAbs = e => {
    if (e.alpha == null) return;
    compassAt = Date.now();
    if (me?.speed > 2.5) return;
    setHeading((360 - e.alpha + screenAngle()) % 360, 'compass');
  };
  const onIos = e => {
    if (e.webkitCompassHeading == null) return;
    compassAt = Date.now();
    if (me?.speed > 2.5) return;
    setHeading((e.webkitCompassHeading + screenAngle()) % 360, 'compass');
  };
  const DOE = window.DeviceOrientationEvent;
  if ('ondeviceorientationabsolute' in window) {
    // Android Chrome: compass relative to true north.
    window.addEventListener('deviceorientationabsolute', onAbs, true); compassOn = true;
  } else if (DOE && typeof DOE.requestPermission === 'function') {
    // iPhone: needs a tap (startGps is called again from the locate button).
    DOE.requestPermission().then(r => { if (r === 'granted' && !compassOn) { window.addEventListener('deviceorientation', onIos, true); compassOn = true; } }).catch(() => {});
  } else if (DOE) {
    window.addEventListener('deviceorientation', e => e.absolute ? onAbs(e) : onIos(e), true); compassOn = true;
  }
}

function setFollow(mode) {
  follow = mode;
  const b = $('#btnLocate');
  b.classList.toggle('active', mode > 0);
  b.classList.toggle('compass', mode === 2);
  b.textContent = mode === 2 ? '🧭' : '◎';
  b.title = ['המיקום שלי', 'עוקב אחריי (לחץ שוב: המפה מסתובבת לכיוון שלי)', 'המפה מסתובבת לכיוון שלי'][mode];
}
$('#btnLocate').onclick = () => {
  startGps(); compassOn || startCompass();
  const next = me ? (follow + 1) % 3 : 1;
  setFollow(next);
  if (me && next === 1) map.easeTo({ center: me.coord, zoom: Math.max(map.getZoom(), 15), bearing: 0 });
  if (me && next === 2) map.easeTo({ center: me.coord, zoom: Math.max(map.getZoom(), 16), bearing: heading ?? 0, pitch: 45 });
  if (next === 0) map.easeTo({ bearing: 0, pitch: 0 });
};
map.on('dragstart', () => { if (follow) setFollow(0); });
$('#btnSearch').onclick = () => sheetOpen() === 'search' ? closeSheet() : panels.search();
$('#btnNorth').onclick = () => { if (follow === 2) setFollow(1); map.easeTo({ bearing: 0, pitch: 0 }); };

// ---------------------------------------------------------------- recording
let rec = null; // { coords: [[lon,lat,ele,t]], start }
async function restoreRecording() {
  rec = await idb.kvGet('recording', null);
  if (rec) { startGps(); updateRecUi(); toast('ממשיך את ההקלטה שהתחלת'); }
}
$('#btnRecord').onclick = async () => {
  if (!rec) {
    startGps();
    rec = { coords: [], start: Date.now() };
    await idb.kvSet('recording', rec);
    try { rec.lock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ }
    toast('ההקלטה התחילה. השאר את האפליקציה פתוחה');
  } else {
    const r = rec; rec = null; await idb.kvSet('recording', null);
    if (r.coords.length > 1) {
      const name = `הקלטה ${new Date(r.start).toLocaleDateString('he-IL')} ${new Date(r.start).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })}`;
      const item = { id: uid(), kind: 'track', name, desc: `${fmtDist(lineLength(r.coords))} · ${fmtTime((Date.now() - r.start) / 1000)}`, color: '#d63b2f',
        geometry: { type: 'LineString', coordinates: r.coords } };
      await saveItem(item);
      editTrack(item);
    } else toast('ההקלטה קצרה מדי ולא נשמרה');
    map.getSource('rec')?.setData(empty());
  }
  updateRecUi();
};
function onRecordFix(p) {
  if (!rec) return;
  const { longitude: lon, latitude: lat, accuracy, altitude } = p.coords;
  if (accuracy > 35) return;
  const last = rec.coords[rec.coords.length - 1];
  if (last && distance(last, [lon, lat]) < Math.max(4, accuracy / 3)) return;
  rec.coords.push([+lon.toFixed(6), +lat.toFixed(6), altitude != null ? Math.round(altitude) : null, p.timestamp]);
  idb.kvSet('recording', { coords: rec.coords, start: rec.start });
  map.getSource('rec')?.setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: rec.coords.map(c => [c[0], c[1]]) } });
  updateRecUi();
}
function updateRecUi() {
  $('#btnRecord').classList.toggle('recording', !!rec);
  $('#btnRecord').lastChild.textContent = rec ? 'עצור' : 'הקלטה';
  $('#recChip').classList.toggle('hidden', !rec);
  if (rec) $('#recStats').textContent = `${fmtDist(lineLength(rec.coords))} · ${fmtTime((Date.now() - rec.start) / 1000)}`;
}
setInterval(() => rec && updateRecUi(), 15000);

// ---------------------------------------------------------------- navigate to point
let navTarget = null;
function startNav(t) { navTarget = t; startGps(); $('#navBanner').classList.remove('hidden'); updateNav(); }
$('#navStop').onclick = () => {
  if (guide.route && !navTarget) { if (confirm('לסיים את המסלול המודרך?')) guide.stop(); return; }
  navTarget = null; $('#navBanner').classList.add('hidden'); map.getSource('navline')?.setData(empty()); updateNav();
};
function updateNav() {
  let t = navTarget;
  if (!t && guide.route) {
    const s = guide.nextStation(me?.coord);
    if (s) t = { name: `תחנה ${s.n} · ${s.name}`, coord: [s.lon, s.lat] };
    $('#navBanner').classList.remove('hidden');
    if (!s) { $('#navTitle').textContent = `${guide.route.title}: כל התחנות נקראו`; $('#navSub').textContent = ''; return; }
  }
  if (!t) { map.getSource('navline')?.setData(empty()); return; }
  $('#navTitle').textContent = t.name;
  if (!me) { $('#navSub').textContent = 'מחכה ל-GPS…'; return; }
  const d = distance(me.coord, t.coord), b = bearing(me.coord, t.coord);
  $('#navSub').textContent = `${fmtDist(d)} · כיוון ${Math.round(b)}°`;
  $('#navArrow').style.transform = `rotate(${b - (heading ?? map.getBearing())}deg)`;
  map.getSource('navline')?.setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: [me.coord, t.coord] } });
}

// ---------------------------------------------------------------- guided routes
const stationMarkers = [];
function drawGuide() {
  stationMarkers.splice(0).forEach(m => m.remove());
  const r = guide.route;
  const src = map.getSource('guide'); if (!src) return;
  if (!r) { src.setData(empty()); return updateNav(); }
  const features = [];
  const lineOk = r.fit !== 'failed';
  if (r.line.length > 1 && lineOk) features.push({ type: 'Feature', properties: { kind: r.fit === 'weak' ? 'walk-approx' : 'walk' }, geometry: { type: 'LineString', coordinates: r.line } });
  // Routes split into parts (e.g. a second walking section) carry extra lines.
  if (lineOk) {
    for (const l of r.extraLines || []) if (l.length > 1) features.push({ type: 'Feature', properties: { kind: r.fit === 'weak' ? 'walk-approx' : 'walk' }, geometry: { type: 'LineString', coordinates: l } });
    for (const l of r.extraDriveLines || []) if (l.length > 1) features.push({ type: 'Feature', properties: { kind: 'drive' }, geometry: { type: 'LineString', coordinates: l } });
  }
  if (r.driveLine.length && lineOk) features.push({ type: 'Feature', properties: { kind: 'drive' }, geometry: { type: 'LineString', coordinates: r.driveLine } });
  src.setData({ type: 'FeatureCollection', features });
  for (const s of r.stations.filter(located)) {
    const el = document.createElement('div');
    el.className = 'station-pin' + (guide.visited.has(s.n) ? ' done' : '') + (s.conf === 'low' ? ' approx' : '') + (s.edited ? ' edited' : '')
      + (editor && editor.sel === s.n ? ' sel' : '');
    el.textContent = s.n;
    el.title = s.name;
    const m = new maplibregl.Marker({ element: el, draggable: !!editor }).setLngLat([s.lon, s.lat]).addTo(map);
    if (editor) {
      el.onclick = ev => { ev.stopPropagation(); editor.sel = s.n; editor.mode = 'st'; previewEdit(); };
      m.on('dragend', () => { const ll = m.getLngLat(); editor.st[String(s.n)] = [ll.lng, ll.lat]; editor.sel = s.n; previewEdit(); });
    } else el.onclick = ev => { ev.stopPropagation(); openStation(r, s.n); };
    stationMarkers.push(m);
  }
  updateNav();
}
guide.onUpdate = drawGuide;
async function restoreGuide() {
  const id = await idb.kvGet('activeRoute', null);
  if (id) { const r = await idb.get('routes', id); if (r) { await guide.start(withEdits(r)); startGps(); } }
}
const withEdits = r => applyEdits(r, items.get(editId(r.id)));
async function reloadActiveRoute() {
  if (!guide.route) return;
  const raw = await idb.get('routes', guide.route.id);
  if (raw) { guide.route = withEdits(raw); drawGuide(); }
  if (sheetOpen() === 'library') panels.library();
}
async function startRoute(r) {
  if (editor) exitEdit();
  r = withEdits(r);
  await guide.start(r);
  startGps();
  const all = [...r.line, ...r.driveLine, ...(r.extraLines || []).flat(), ...(r.extraDriveLines || []).flat(), ...r.stations.filter(located).map(s => [s.lon, s.lat]), ...(r.start ? [r.start] : [])];
  if (all.length) map.fitBounds(bboxOf({ type: 'Feature', geometry: { type: 'MultiPoint', coordinates: all } }), { padding: 60, duration: 800 });
  closeSheet();
  if (r.intro?.length) openReader(r.title, r.intro, { route: guide.route, n: null });
  else if (me?.coord) guide.onPosition(me.coord); // already standing at a station
}
// ---------------------------------------------------------------- hand corrections
// Stations: drag a pin, or pick a station (also one with no location) and tap the map or use my GPS position.
// Line: tap along the trail to draw a new walking line, or take one of my recorded tracks.
// Saved as coordinates only in my synced items, so the correction reaches all my devices; the route file stays as it is.
async function startEdit() {
  const raw = guide.route && await idb.get('routes', guide.route.id);
  if (!raw) return toast('המסלול לא שמור במכשיר');
  const saved = items.get(editId(raw.id)), g = saved && !saved.deleted ? saved.geometry || {} : {};
  editor = { raw, st: { ...(g.stations || {}) }, line: g.line ? g.line.map(p => [...p]) : null, sel: null, mode: 'st' };
  closeSheet(); closeReader(); setFollow(0);
  $('#editBar').classList.remove('hidden');
  previewEdit();
}
function previewEdit() {
  if (!editor) return;
  const r = applyEdits(editor.raw, { geometry: { stations: editor.st, line: editor.line } });
  if (editor.line) { r.line = editor.line; r.extraLines = []; r.fit = 'hand'; }
  guide.route = r;
  drawGuide();
  map.getSource('editpts')?.setData({ type: 'FeatureCollection', features: editor.mode === 'line' && editor.line
    ? editor.line.map(c => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c } })) : [] });
  renderEditBar();
}
function exitEdit() {
  const raw = editor?.raw; editor = null;
  $('#editBar').classList.add('hidden');
  map.getSource('editpts')?.setData(empty());
  if (raw && guide.route?.id === raw.id) { guide.route = withEdits(raw); drawGuide(); }
}
async function saveEdit() {
  const { raw } = editor, id = editId(raw.id);
  const geometry = { stations: editor.st };
  if (editor.line?.length > 1) geometry.line = editor.line;
  const empty_ = !Object.keys(geometry.stations).length && !geometry.line;
  if (empty_) { if (items.get(id) && !items.get(id).deleted) await deleteItem(id); }
  else await saveItem({ id, kind: 'routeEdit', routeId: raw.id, name: raw.title, geometry });
  exitEdit();
  toast(empty_ ? 'המסלול חזר למקור' : 'התיקון נשמר ויסונכרן לכל המכשירים שלך');
}
function renderEditBar() {
  const e = editor, r = guide.route, bar = $('#editBar');
  const sel = e.sel != null ? r.stations.find(s => s.n === e.sel) : null;
  const tag = s => s.lat == null ? ' (בלי מיקום)' : s.edited ? ' ✏️' : s.conf === 'low' ? ' (משוער)' : '';
  const tracks = liveItems('track');
  bar.innerHTML = `<div class="edit-head"><b>✏️ תיקון: ${esc(r.title)}</b><span class="grow"></span>
      <button class="btn primary" id="eSave">שמור</button><button class="btn" id="eCancel">ביטול</button></div>
    <div class="seg"><button class="${e.mode === 'st' ? 'on' : ''}" data-mode="st">תחנות</button><button class="${e.mode === 'line' ? 'on' : ''}" data-mode="line">קו המסלול</button></div>
    ${e.mode === 'st' ? `
      <select id="eSel"><option value="">בחר תחנה…</option>${r.stations.map(s => `<option value="${esc(s.n)}" ${s.n === e.sel ? 'selected' : ''}>${esc(s.n)} · ${esc(s.name)}${tag(s)}</option>`).join('')}</select>
      <p class="hint">${sel ? `גע במפה כדי להעביר את תחנה ${esc(sel.n)} לשם, או גרור את הסיכה שלה.` : 'גרור תחנה למקום הנכון, או בחר תחנה מהרשימה ואז גע במפה.'}</p>
      ${sel ? `<div class="btns"><button class="btn" id="eHere">📍 למיקום שלי</button>${sel.lat != null ? '<button class="btn" id="eNone">בלי מיקום</button>' : ''}
        ${String(sel.n) in e.st ? '<button class="btn" id="eOrig">↺ המיקום המקורי</button>' : ''}</div>` : ''}`
    : `
      <p class="hint">${e.line ? `גע במפה לאורך השביל, נקודה אחרי נקודה. ${e.line.length} נקודות${e.line.length > 1 ? `, ${fmtDist(lineLength(e.line))}` : ''}.` : 'הקו המקורי מוצג. "קו חדש" מתחיל ציור מאפס.'}</p>
      <div class="btns">${e.line ? '<button class="btn" id="eUndo">↶ בטל נקודה</button><button class="btn" id="eClear">נקה</button><button class="btn" id="eOrigLine">↺ קו מקורי</button>' : '<button class="btn" id="eNew">קו חדש</button>'}
        ${tracks.length ? `<select id="eTrack"><option value="">קו מהקלטה שלי…</option>${tracks.map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}</select>` : ''}</div>`}`;
  const on = (id, fn) => bar.querySelector(id)?.addEventListener('click', fn);
  on('#eSave', saveEdit);
  on('#eCancel', exitEdit);
  bar.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { e.mode = b.dataset.mode; previewEdit(); });
  bar.querySelector('#eSel')?.addEventListener('change', ev => {
    e.sel = ev.target.value === '' ? null : r.stations.find(s => String(s.n) === ev.target.value)?.n ?? null;
    const s = r.stations.find(x => x.n === e.sel);
    if (s?.lat != null) map.easeTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 15) });
    previewEdit();
  });
  on('#eHere', () => { if (!me?.coord) return toast('מחכה ל-GPS…'); e.st[String(e.sel)] = [...me.coord]; previewEdit(); });
  on('#eNone', () => { e.st[String(e.sel)] = null; previewEdit(); });
  on('#eOrig', () => { delete e.st[String(e.sel)]; previewEdit(); });
  on('#eNew', () => { e.line = []; previewEdit(); });
  on('#eUndo', () => { e.line.pop(); previewEdit(); });
  on('#eClear', () => { e.line = []; previewEdit(); });
  on('#eOrigLine', () => { e.line = null; previewEdit(); });
  bar.querySelector('#eTrack')?.addEventListener('change', ev => {
    const t = items.get(ev.target.value); if (!t) return;
    e.line = t.geometry.coordinates.map(c => [c[0], c[1]]); previewEdit();
    toast('הקו הוחלף בהקלטה. אפשר להמשיך לתקן נקודה אחרי נקודה.');
  });
}
map.on('click', ev => {
  if (!editor) return;
  const c = [ev.lngLat.lng, ev.lngLat.lat];
  if (editor.mode === 'line') { if (!editor.line) editor.line = []; editor.line.push(c); }
  else if (editor.sel != null) editor.st[String(editor.sel)] = c;
  else return toast('בחר קודם תחנה מהרשימה או גע בסיכה שלה');
  previewEdit();
});
async function exportRoute(r) {
  if (!r) return;
  // ASCII file name (some phones drop Hebrew names); the route title travels inside the GPX.
  const name = `maslul-${String(r.id).replace(/[^\w-]+/g, '')}.gpx`;
  const how = await shareOrDownload(name, routeToGPX(r));
  if (how === 'downloaded') toast('הקובץ ירד. באופרואד: ייבוא קובץ ובחר אותו מההורדות', 4000);
}
async function undoAllEdits() {
  if (!confirm('לבטל את כל התיקונים הידניים במסלול הזה ולחזור למקור?')) return;
  await deleteItem(editId(guide.route.id));
  await reloadActiveRoute();
  toast('המסלול חזר למקור');
}

$('#readerClose').onclick = closeReader;
$('#readerSpeak').onclick = toggleSpeak;
$('#readerPrev').onclick = () => stepStation(-1);
$('#readerNext').onclick = () => stepStation(1);
$('#readerSmaller').onclick = () => changeReadSize(-1);
$('#readerBigger').onclick = () => changeReadSize(1);
$('#readerNav').onclick = () => { const s = readerStation(); if (!s) return; closeReader(); closeSheet(); startNav({ name: `${s.n} · ${s.name}`, coord: [s.lon, s.lat] }); };
$('#readerMap').onclick = () => { const s = readerStation(); if (!s) return; closeReader(); closeSheet(); map.flyTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 16) }); };
readerHooks.navTo = t => { closeReader(); closeSheet(); startNav(t); };
readerHooks.onOpen = () => overlayOpened('reader', closeReader);
readerHooks.onClose = () => overlayClosed('reader');
// Swipe sideways on the reading page to move between stations (RTL like a Hebrew book: swipe right = next).
{
  let x0 = null, y0 = 0;
  $('#readerBody').addEventListener('touchstart', e => { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { passive: true });
  $('#readerBody').addEventListener('touchend', e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 90 && Math.abs(dx) > Math.abs(dy) * 2 && !window.getSelection()?.toString()) stepStation(dx > 0 ? 1 : -1);
  }, { passive: true });
}

// ---------------------------------------------------------------- files
$('#fileInput').onchange = async e => {
  let n = 0;
  for (const f of e.target.files) {
    try {
      if (/\.json$/i.test(f.name)) {
        const raw = JSON.parse(await f.text());
        if (raw.stations) { // guided route file
          const r = normalizeRoute(raw, f.name);
          await idb.put('routes', r); toast(`נוסף מסלול מודרך: ${r.title}`); n++;
          if (sheetOpen() === 'library') panels.library(); continue;
        }
      }
      const parsed = await parseFile(f);
      for (const p of parsed) await saveItem({ id: uid(), ...p, color: p.kind === 'track' ? '#d63b2f' : '#7d3cff' });
      n += parsed.length;
      if (parsed.length) map.fitBounds(bboxOf({ type: 'FeatureCollection', features: parsed.map(p => ({ type: 'Feature', geometry: p.geometry })) }), { padding: 60 });
    } catch (err) { toast(`לא הצלחתי לקרוא את ${f.name}`); console.error(err); }
  }
  if (n) toast(`יובאו ${n} פריטים`);
  e.target.value = '';
};

// ---------------------------------------------------------------- Nakeb routes (nakeb.co.il, private copy on the home Pi)

function renderNakeb() {
  const src = map.getSource('nakeb'); if (!src) return;
  const rows = settings.nakeb ? nakeb.filtered() : [];
  src.setData(nakeb.pointsGeoJSON(rows));
  map.getSource('nakebpois').setData(nakeb.poisGeoJSON(rows));
  const fab = $('#btnNakeb');
  fab.classList.toggle('hidden', !nakeb.cfg && !nakeb.rows.length);
  fab.classList.toggle('active', settings.nakeb && nakeb.activeFilterCount() > 0);
}

async function nakebStartup() {
  const fromLink = configFromHash();
  if (fromLink) {
    history.replaceState(null, '', location.pathname + location.search);
    await nakeb.setConfig(fromLink);
    await saveItem({ id: NAKEB_CFG_ID, kind: 'config', name: 'nakeb', u: nakeb.cfg.u, k: nakeb.cfg.k, geometry: { type: 'Point', coordinates: [0, 0] } });
    toast('מסלולי נקב חוברו. טוען…');
  } else if (!nakeb.cfg) {
    const it = items.get(NAKEB_CFG_ID);
    if (it && !it.deleted) await nakeb.setConfig(it);
  }
  renderNakeb();
  refreshNakeb(!!fromLink);
}

// Every time the app opens (and when it comes back to the screen after a while): ask the Pi for new Nakeb routes.
async function refreshNakeb(loud = false) {
  if (!nakeb.cfg || nakebBusy || !navigator.onLine) return;
  nakebBusy = true;
  try {
    const { added, changed } = await nakeb.refresh();
    if (changed) renderNakeb();
    if (added.length) toast(added.length === 1 ? `נקב: מסלול חדש: ${added[0].t}` : `נקב: ${added.length} מסלולים חדשים`, 4500);
    else if (loud) toast(nakeb.rows.length ? `נקב: ${nakeb.rows.length} מסלולים` : 'נקב: הבית עוד מוריד את המסלולים, ננסה שוב בעוד כמה דקות', 4000);
    // Keep every route on this device too (new ones, changed ones, or all of them on a new device), in the background.
    nakeb.syncDevice().then(n => { if (n && (loud || added.length || n > 25)) toast(`נקב: ${n} מסלולים נשמרו במכשיר (עובדים בלי קליטה)`, 4000); }).catch(() => {});
    // The Pi is checking the site right now: look again in a few minutes to pick up what it finds.
    clearTimeout(nakebRecheck);
    if (nakeb.syncing) nakebRecheck = setTimeout(() => refreshNakeb(), 3 * 60e3);
    if (sheetOpen() === 'nakeb') panels.nakeb();
  } catch (e) {
    if (e.key) toast('נקב: המפתח לא מתאים. חבר מחדש מהפאנל "מסלולי נקב" בהום אסיסטנט', 5000);
    else if (loud) toast('נקב: אין חיבור לשרת הבית כרגע. מה שכבר שמור במכשיר עובד.', 4000);
  } finally { nakebBusy = false; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - nakeb.checkedAt > 15 * 60e3) refreshNakeb();
});
window.addEventListener('online', () => refreshNakeb());

const nakebSub = r => [r.l, r.km != null ? `${r.km} ק"מ` : '', r.d, r.r ? `★${r.r}${r.rc ? ` (${r.rc})` : ''}` : ''].filter(Boolean).join(' · ');
const thumb = url => url ? `<img class="nakeb-img" src="${esc(url)}" alt="" loading="lazy" onerror="this.remove()">` : '';

function showNakebPopup(f) {
  if (editor) return;
  const p = f.properties, coord = f.geometry.coordinates;
  popup?.remove();
  if (p.nakebPoi != null) {
    const r = nakeb.row(p.nakebPoi);
    popup = new maplibregl.Popup({ maxWidth: '280px' }).setLngLat(coord).setHTML(`<div class="popup"><h4>◆ ${esc(p.name)}</h4>
      <p>נקודת עניין במסלול נקב: ${esc(r?.t || '')}</p><div class="btns"><button class="btn primary" data-act="nav">נווט לכאן</button>
      <button class="btn" data-act="hike">למסלול</button><button class="btn" data-act="save">שמור אצלי</button></div></div>`).addTo(map);
  } else {
    const r = nakeb.row(p.nakeb); if (!r) return;
    popup = new maplibregl.Popup({ maxWidth: '290px' }).setLngLat(coord).setHTML(`<div class="popup nakeb-pop"><div class="nakeb-tag">נקב${nakeb.isNew(r) ? ' · חדש' : ''}</div>
      <h4>${esc(r.t)}</h4>${thumb(r.img)}${r.p ? `<p>${esc(r.p)}</p>` : ''}
      <p class="nakeb-meta"><span class="lvl" style="background:${levelColor(r.l)}">${esc(r.l || '')}</span> ${esc(nakebSub({ ...r, l: '' }))}</p>
      <div class="btns"><button class="btn primary" data-act="hike">מסלול ותיאור</button><button class="btn" data-act="nav">נווט להתחלה</button></div></div>`).addTo(map);
  }
  const el = popup.getElement();
  const hid = p.nakebPoi ?? p.nakeb;
  el.querySelector('[data-act=hike]').onclick = () => { popup.remove(); openNakebHike(hid); };
  el.querySelector('[data-act=nav]').onclick = () => { popup.remove(); startNav({ name: p.name, coord }); };
  el.querySelector('[data-act=save]')?.addEventListener('click', async () => {
    popup.remove();
    await saveItem({ id: uid(), kind: 'point', name: p.name, desc: `נקב: ${p.hike}\n${NAKEB_SITE}/hike/${hid}`, color: '#00897b', geometry: { type: 'Point', coordinates: coord } });
    toast('נשמר בנקודות שלי');
  });
}

function drawNakebTrack(d) {
  const features = (d.lines || []).map((line, i) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: line.map(c => c.slice(0, 2)) }, properties: { main: i === 0 } }));
  map.getSource('nakebtrack').setData({ type: 'FeatureCollection', features });
  nakebShown = { id: d.id, data: d };
  if (features.length) map.fitBounds(bboxOf({ type: 'FeatureCollection', features }), { padding: { top: 60, bottom: Math.round(innerHeight * 0.45), left: 40, right: 40 }, maxZoom: 15 });
  else if (d.start) map.flyTo({ center: d.start, zoom: 14 });
}
function clearNakebTrack() { map.getSource('nakebtrack')?.setData(empty()); nakebShown = null; }

// Same shape as a guided route, so the existing map download works for a Nakeb route too.
const nakebAsRoute = d => ({ id: `nakeb-${d.id}`, title: d.title, line: (d.lines?.[0] || []).map(c => c.slice(0, 2)), driveLine: [],
  extraLines: (d.lines || []).slice(1).map(l => l.map(c => c.slice(0, 2))), stations: [], start: d.start });

async function openNakebHike(id) {
  const r = nakeb.row(id);
  openSheet('nakebHike', r?.t || 'מסלול נקב', '<p class="note">טוען…</p>');
  let d;
  try { d = await nakeb.hike(id); } catch {
    openSheet('nakebHike', r?.t || 'מסלול נקב', `<p class="note">${navigator.onLine ? 'לא הצלחתי לטעון את המסלול משרת הבית.' : 'אין קליטה, והמסלול הזה עוד לא נשמר במכשיר.'}</p>
      <div class="btns"><a class="btn" href="${NAKEB_SITE}/hike/${+id}" target="_blank" rel="noopener">פתח באתר נקב</a></div>`);
    return;
  }
  drawNakebTrack(d);
  const maps = await idb.kvGet('routeMaps', {});
  const stat = (k, v) => v || v === 0 ? `<div><span>${k}</span><b>${esc(v)}</b></div>` : '';
  const len = d.length_km ?? r?.km;
  openSheet('nakebHike', d.title, `
    <div class="nakeb-tag">מסלול מאתר נקב${r && nakeb.isNew(r) ? ' · חדש' : ''}</div>
    ${d.prolog ? `<p class="nakeb-prolog">${esc(d.prolog)}</p>` : ''}
    ${thumb(d.picture)}
    <div class="nakeb-stats">
      <div><span>רמת קושי</span><b style="color:${levelColor(d.level)}">${esc(d.level || '')}</b></div>
      ${stat('אורך', len != null ? `${len} ק"מ` : '')}${stat('משך', d.duration)}
      ${stat('עלייה מצטברת', d.ascent != null ? `${d.ascent} מ'` : '')}${stat('ירידה מצטברת', d.descent != null ? `${d.descent} מ'` : '')}
      ${stat('דירוג', d.rating ? `★${d.rating} (${d.ratings || 0})` : '')}${stat('אזור', d.area)}${stat('עונה', (d.season || []).join(', '))}
      ${stat('התחלה', d.startName)}${stat('סיום', d.endName)}${stat('סימון', d.color)}${stat('אפשר הפוך', d.reverse)}
    </div>
    ${(d.attributes || []).length ? `<div class="chips">${d.attributes.map(a => `<span class="chipx">${esc(a)}</span>`).join('')}</div>` : ''}
    <div class="btns"><button class="btn primary" id="nkNav">נווט להתחלה</button><button class="btn" id="nkFit">הצג על המפה</button>
      <button class="btn" id="nkSave">שמור אצלי</button><button class="btn" id="nkMaps">${maps[`nakeb-${d.id}`] ? '✓ מפות שמורות' : '⬇ מפות לבלי קליטה'}</button><button class="btn" id="nkGpx">📤 GPX</button></div>
    ${(d.lines || []).length > 1 ? '<p class="note">הקו החום הוא המסלול. קו כחול מקווקו: חלופה או קטע נוסף שמופיע באתר.</p>' : ''}
    ${(d.sections || []).map(s => `<div class="group">${esc(s.h)}</div><div class="nakeb-text">${esc(s.text)}</div>`).join('')}
    ${(d.pois || []).length ? `<div class="group">נקודות עניין במסלול (${d.pois.length})</div>${d.pois.map((p, i) => `<div class="row" data-poi="${i}"><span>◆</span><div class="grow"><div class="title">${esc(p.title)}</div></div><button class="btn" data-poinav="${i}">נווט</button></div>`).join('')}` : ''}
    ${(d.related || []).length ? `<div class="group">מסלולים קשורים</div>${d.related.map(x => x.id ? `<div class="row" data-rel="${x.id}"><span>🥾</span><div class="grow"><div class="title">${esc(x.title)}</div></div></div>` : `<div class="row"><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title)}</a></div>`).join('')}` : ''}
    <div class="group">קישורים</div>
    <div class="btns"><a class="btn" href="${esc(d.link || `${NAKEB_SITE}/hike/${d.id}`)}" target="_blank" rel="noopener">באתר נקב</a>
      ${d.ihm ? `<a class="btn" href="${esc(d.ihm)}" target="_blank" rel="noopener">Israel Hiking Map</a>` : ''}
      ${d.offroad ? `<a class="btn" href="${esc(d.offroad)}" target="_blank" rel="noopener">אופרואד</a>` : ''}</div>
    <p class="note">המידע מאתר נקב (nakeb.co.il), לשימוש אישי. לפני יציאה לשטח בדקו בטיחות, שטחי אש וסגירות מול הגורמים המוסמכים.</p>`, root => {
    const start = d.start || d.lines?.[0]?.[0]?.slice(0, 2);
    root.querySelector('#nkNav').onclick = () => { if (!start) return toast('למסלול אין נקודת התחלה'); closeSheet(); startNav({ name: `תחילת ${d.title}`, coord: start }); };
    root.querySelector('#nkFit').onclick = () => { closeSheet(); drawNakebTrack(d); };
    root.querySelector('#nkSave').onclick = async () => {
      const main = d.lines?.[0];
      if (!main) return toast('למסלול אין קו');
      await saveItem({ id: uid(), kind: 'track', name: d.title, desc: [d.prolog, `נקב: ${d.link || `${NAKEB_SITE}/hike/${d.id}`}`].filter(Boolean).join('\n'), color: '#a0522d',
        geometry: { type: 'LineString', coordinates: main } });
      toast('המסלול נשמר אצלך (ומסתנכרן למכשירים)');
    };
    root.querySelector('#nkMaps').onclick = async () => { await downloadRouteMaps(nakebAsRoute(d)); if (sheetOpen() === 'nakebHike') openNakebHike(d.id); };
    root.querySelector('#nkGpx').onclick = async () => {
      const its = (d.lines || []).map((l, i) => ({ kind: 'track', name: i ? `${d.title} (חלופה ${i})` : d.title, geometry: { type: 'LineString', coordinates: l } }))
        .concat((d.pois || []).map(p => ({ kind: 'point', name: p.title, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } })));
      const how = await shareOrDownload(`nakeb-${d.id}.gpx`, toGPX(its, d.title));
      if (how === 'downloaded') toast('קובץ ה-GPX ירד');
    };
    root.querySelectorAll('[data-poi]').forEach(b => b.onclick = e => { if (e.target.dataset.poinav) return; const p = d.pois[b.dataset.poi]; map.flyTo({ center: [p.lon, p.lat], zoom: 15 }); });
    root.querySelectorAll('[data-poinav]').forEach(b => b.onclick = () => { const p = d.pois[b.dataset.poinav]; closeSheet(); startNav({ name: p.title, coord: [p.lon, p.lat] }); });
    root.querySelectorAll('[data-rel]').forEach(b => b.onclick = () => openNakebHike(b.dataset.rel));
  });
}

// ---------------------------------------------------------------- Israel Hiking Map (Mapeak): routes, shared routes, points
// Tap on the map: my items, open data and Nakeb have their own handlers and win; otherwise the nearest IHM pin, else an IHM route line.
function onIhmClick(e) {
  if (editor || (!settings.ihmPoints && !settings.ihmRoutes)) return;
  const box = r => [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]];
  const mineFirst = ['nakeb-pts', 'nakeb-pois', 'pois', 'mine-points', 'mine-lines'].filter(id => map.getLayer(id));
  if (map.queryRenderedFeatures(box(6), { layers: mineFirst }).length) return;
  const vis = ids => ids.filter(id => map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none');
  const pt = map.queryRenderedFeatures(box(10), { layers: vis(IHM_POINT_LAYERS) })[0];
  if (pt) return pt.layer.id === 'ihm-shared' ? openIhmRoute(ihmId(pt), pt) : showIhmPoint(pt);
  const ln = map.queryRenderedFeatures(box(7), { layers: vis(IHM_ROUTE_LAYERS) })[0];
  if (ln) openIhmRoute(ihmId(ln), ln);
}

const ihmImg = url => url ? `<img class="nakeb-img" src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : '';
const ihmCredit = url => { try { return url ? `<p class="note">תמונה: ${esc(new URL(url).hostname.replace(/^(www|upload)\./, ''))}</p>` : ''; } catch { return ''; } };

function showIhmPoint(f) {
  const p = f.properties, id = ihmId(f), cat = ihmCat(p.poiCategory), name = ihmName(p), desc = ihmDesc(p);
  const coord = f.geometry.coordinates;
  // A point that is the start of a route (hiking/bike/4x4 relation) opens the route sheet.
  if (/^OSM_relation_/.test(id) && ['Hiking', 'Bicycle', '4x4'].includes(p.poiCategory)) return openIhmRoute(id, f);
  const wiki = p.wikidata ? `https://www.wikidata.org/wiki/${encodeURIComponent(p.wikidata)}` : '';
  popup?.remove();
  popup = new maplibregl.Popup({ maxWidth: '300px' }).setLngLat(coord).setHTML(`<div class="popup ihm-pop">
    <div class="ihm-tag" style="color:${cat.color}">${cat.icon} ${esc(cat.he)} · מפת טיולים</div><h4>${esc(name)}</h4>
    ${ihmImg(p.image)}${desc ? `<p class="ihm-desc">${esc(desc)}</p>` : ''}
    <div class="btns"><button class="btn primary" data-act="nav">נווט לכאן</button><button class="btn" data-act="save">שמור אצלי</button>
      <a class="btn" href="${esc(ihmLink(id))}" target="_blank" rel="noopener">עוד מידע</a>
      ${p.website ? `<a class="btn" href="${esc(p.website)}" target="_blank" rel="noopener">אתר</a>` : ''}
      ${wiki ? `<a class="btn" href="${esc(wiki)}" target="_blank" rel="noopener">ויקינתונים</a>` : ''}</div>
    <p class="note ihm-src">© Mapeak / Israel Hiking Map, OpenStreetMap${p.image ? ', תמונה מהמקור שלה' : ''}</p></div>`).addTo(map);
  const el = popup.getElement();
  el.querySelector('[data-act=nav]').onclick = () => { popup.remove(); startNav({ name, coord }); };
  el.querySelector('[data-act=save]').onclick = async () => {
    popup.remove();
    await saveItem({ id: uid(), kind: 'point', name, desc: [desc, ihmLink(id)].filter(Boolean).join('\n'), color: cat.color.startsWith('#') ? cat.color : '#1e88e5', geometry: { type: 'Point', coordinates: coord } });
    toast('נשמר בנקודות שלך');
  };
}

function drawIhmTrack(lines, color, fit = true) {
  const features = lines.filter(l => l.length > 1).map(l => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: l.map(c => c.slice(0, 2)) }, properties: { color } }));
  map.getSource('ihmtrack')?.setData({ type: 'FeatureCollection', features });
  if (fit && features.length) map.fitBounds(bboxOf({ type: 'FeatureCollection', features }), { padding: { top: 60, bottom: Math.round(innerHeight * 0.45), left: 40, right: 40 }, maxZoom: 15 });
}
function clearIhmTrack() { map.getSource('ihmtrack')?.setData(empty()); }
const ihmAsRoute = d => ({ id: `ihm-${d.id}`, title: d.title, line: (d.lines?.[0] || []).map(c => c.slice(0, 2)), driveLine: [],
  extraLines: (d.lines || []).slice(1).map(l => l.map(c => c.slice(0, 2))), stations: [], start: d.start });

// Route sheet: a route someone shared on Israel Hiking Map, or a marked trail (OSM route relation).
async function openIhmRoute(id, f) {
  popup?.remove();
  const p = f?.properties || {}, cat = ihmCat(p.poiCategory || 'Hiking'), shared = id.startsWith('Users_');
  const title0 = f ? ihmName(p) : 'מסלול';
  if (f?.geometry?.type?.includes('LineString')) drawIhmTrack(f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates, cat.color, false);
  openSheet('ihmRoute', title0, '<p class="note">טוען את המסלול…</p>');
  let d = null;
  try { d = await ihmFullRoute(id, { idb }); } catch { /* fall back to what the tile has */ }
  if (sheetOpen() !== 'ihmRoute') return;
  if (d?.lines?.length) drawIhmTrack(d.lines, cat.color);
  else if (f?.geometry?.type === 'Point') map.flyTo({ center: f.geometry.coordinates, zoom: 14 });
  const title = d?.title || title0, desc = d?.desc || ihmDesc(p);
  const km = d?.km ?? (p.poiLength ? p.poiLength / 1000 : null);
  const maps = await idb.kvGet('routeMaps', {});
  const stat = (k, v) => v || v === 0 ? `<div><span>${k}</span><b>${esc(v)}</b></div>` : '';
  const start = d?.start || d?.lines?.[0]?.[0] || (f?.geometry?.type === 'Point' ? f.geometry.coordinates : null);
  openSheet('ihmRoute', title, `
    <div class="ihm-tag" style="color:${cat.color}">${cat.icon} ${shared ? 'מסלול ששיתפו ב-Israel Hiking Map' : `${esc(cat.he)} מסומן (OpenStreetMap)`}</div>
    ${ihmImg(p.image && !p.image.includes('/thumbnail') ? p.image : (shared ? `${IHM_SITE}/api/urls/${id.slice(6)}/thumbnail` : ''))}
    ${desc ? `<p class="ihm-desc">${esc(desc)}</p>` : ''}
    <div class="nakeb-stats">
      ${stat('סוג', cat.he)}${stat('רמת קושי', ihmDiff(d?.difficulty || p.poiDifficulty))}${stat('אורך', km ? `${km.toFixed(1)} ק"מ` : '')}
      ${stat('עלייה מצטברת', d?.gain ? `${Math.round(d.gain)} מ'` : '')}${stat('ירידה מצטברת', d?.loss ? `${Math.round(d.loss)} מ'` : '')}
    </div>
    ${d ? '' : `<p class="note">${navigator.onLine ? 'לא הצלחתי לטעון את הקו המלא. מוצג החלק שעל המפה.' : 'אין קליטה, והמסלול הזה עוד לא נשמר במכשיר.'}</p>`}
    <div class="btns"><button class="btn primary" id="ihNav" ${start ? '' : 'disabled'}>נווט להתחלה</button>
      ${d?.lines?.length ? `<button class="btn" id="ihFit">הצג על המפה</button><button class="btn" id="ihSave">שמור אצלי</button>
      <button class="btn" id="ihMaps">${maps[`ihm-${id}`] ? '✓ מפות שמורות' : '⬇ מפות לבלי קליטה'}</button><button class="btn" id="ihGpx">📤 GPX</button>` : ''}
      <button class="btn" id="ihClear">הסתר קו</button></div>
    <div class="group">קישורים</div>
    <div class="btns"><a class="btn" href="${esc(ihmLink(id))}" target="_blank" rel="noopener">ב-Israel Hiking Map</a>
      ${(d?.website || p.website) ? `<a class="btn" href="${esc(d?.website || p.website)}" target="_blank" rel="noopener">אתר המסלול</a>` : ''}
      ${osmLink(id) ? `<a class="btn" href="${esc(osmLink(id))}" target="_blank" rel="noopener">OSM</a>` : ''}</div>
    <p class="note">${shared ? 'מסלול שמשתמש שיתף בפומבי ב-Israel Hiking Map (Mapeak).' : 'מסלול מסומן מ-OpenStreetMap, כפי שמוצג ב-Israel Hiking Map.'} © Mapeak CC BY-NC-SA 3.0, © OpenStreetMap contributors. לשימוש אישי. לפני יציאה לשטח בדקו בטיחות, שטחי אש וסגירות.</p>`, root => {
    root.querySelector('#ihNav').onclick = () => { closeSheet(); startNav({ name: `תחילת ${title}`, coord: start.slice(0, 2) }); };
    root.querySelector('#ihClear').onclick = () => { clearIhmTrack(); closeSheet(); };
    root.querySelector('#ihFit')?.addEventListener('click', () => { closeSheet(); drawIhmTrack(d.lines, cat.color); });
    root.querySelector('#ihSave')?.addEventListener('click', async () => {
      for (const [i, l] of d.lines.entries()) {
        await saveItem({ id: uid(), kind: 'track', name: i ? `${title} (${i + 1})` : title, desc: [desc, ihmLink(id)].filter(Boolean).join('\n'), color: cat.color,
          geometry: { type: 'LineString', coordinates: l.map(c => c.slice(0, 2)) } });
      }
      toast('המסלול נשמר אצלך (ומסתנכרן למכשירים)');
    });
    root.querySelector('#ihMaps')?.addEventListener('click', async () => { await downloadRouteMaps(ihmAsRoute(d)); if (sheetOpen() === 'ihmRoute') openIhmRoute(id, f); });
    root.querySelector('#ihGpx')?.addEventListener('click', async () => {
      const its = d.lines.map((l, i) => ({ kind: 'track', name: i ? `${title} (${i + 1})` : title, geometry: { type: 'LineString', coordinates: l } }));
      const how = await shareOrDownload(`ihm-${id}.gpx`, toGPX(its, title));
      if (how === 'downloaded') toast('קובץ ה-GPX ירד');
    });
  });
}

// IHM vector tiles for "download area" and route maps, when one of the IHM layers is on.
const ihmOfflineSources = () => settings.ihmPoints || settings.ihmRoutes ? [IHM] : [];

// ---------------------------------------------------------------- guided routes on the map (📖 book tags)
async function renderBooks(saved) {
  const src = map.getSource('books'); if (!src) return;
  if (!settings.books) return src.setData(empty());
  src.setData(bookRoutes.features(saved || await idb.all('routes')));
}

// All guided routes from my Drive onto this device, with their drawn map images: new or changed files only.
// Drive needs a tap to sign in, so a chip in the top bar offers it when the last sync is more than 12 hours old.
const BOOK_SYNC_EVERY = 12 * 3600e3;
let bookSyncing = false;
async function updateBookChip() {
  const due = sync.enabled && sync.user && settings.books && navigator.onLine && Date.now() - await idb.kvGet('booksSyncedAt', 0) > BOOK_SYNC_EVERY;
  $('#bookChip').classList.toggle('hidden', !due && !bookSyncing);
}
async function syncBooks() {
  if (bookSyncing) return;
  bookSyncing = true;
  const chip = $('#bookChip'); chip.disabled = true; chip.textContent = '📖 מתחבר לדרייב…';
  let got = 0, failed = 0;
  try {
    const token = await sync.driveToken();
    const res = await listDriveRoutes(token);
    if (!res.folder) throw new Error('no folder');
    await bookRoutes.store(res);
    const saved = await idb.all('routes');
    const todo = res.files.filter(f => { const o = saved.find(r => r.driveId === f.id); return !o || (f.modifiedTime && (!o.driveModified || o.driveModified < f.modifiedTime)) || (o.mapImage && !o.mapBlob); });
    for (const [i, f] of todo.entries()) {
      chip.textContent = `📖 מוריד ${i + 1}/${todo.length}`;
      try {
        const r = await getDriveRoute(token, f);
        const old = saved.find(x => x.driveId === f.id);
        if (old?.mapBlob && old.mapImage === r.mapImage) r.mapBlob = old.mapBlob;
        else if (r.mapImage) { try { r.mapBlob = await getDriveImage(token, res.folderIds || [], r.mapImage); } catch { /* the map image is optional */ } }
        if (old && old.id !== r.id) await idb.del('routes', old.id);
        await idb.put('routes', r); got++;
        if (guide.route?.id === r.id) { guide.route = withEdits(r); drawGuide(); }
      } catch (e) { if (e.auth) throw e; failed++; }
    }
    await idb.kvSet('booksSyncedAt', Date.now());
    toast(got ? `📖 ${got} מסלולים ירדו למכשיר עם המפות המצוירות${failed ? `, ${failed} נכשלו` : ''}` : `📖 כל ${res.files.length} המסלולים כבר במכשיר ומעודכנים`, 4500);
  } catch (e) {
    toast(e.auth ? 'צריך להתחבר שוב לגוגל' : navigator.onLine ? 'לא הצלחתי להוריד מהדרייב' : 'אין קליטה');
  } finally {
    bookSyncing = false; chip.disabled = false; chip.textContent = '📖 עדכן מסלולי תנ״ך';
    renderBooks(); updateBookChip();
    if (sheetOpen() === 'library') panels.library();
  }
}
$('#bookChip').onclick = syncBooks;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') updateBookChip(); });

async function showBookPopup(f) {
  if (editor) return;
  const p = f.properties, coord = f.geometry.coordinates;
  const row = p.bookId ? bookRoutes.row(p.bookId) : null;
  const saved = p.saved ? await idb.get('routes', p.saved) : null;
  const title = row?.title || saved?.title || p.name;
  const nSt = row?.stations ?? saved?.stations?.length;
  const len = row?.length_km ?? (saved?.line?.length ? +(lineLength(saved.line) / 1000).toFixed(1) : null);
  const sub = [row?.region, len ? `${len} ק"מ` : '', nSt ? `${nSt} תחנות קריאה` : '', saved ? '✓ שמור במכשיר' : ''].filter(Boolean).join(' · ');
  popup?.remove();
  popup = new maplibregl.Popup({ maxWidth: '290px' }).setLngLat(coord).setHTML(`<div class="popup book-pop">
    <div class="book-tag ${isTanakh(p.category) ? 'tanakh' : ''}">📖 ${esc(isTanakh(p.category) ? 'מסלול תנ״ך' : (p.category || 'מסלול מודרך'))}</div>
    <h4>${esc(title)}</h4>${sub ? `<p>${esc(sub)}</p>` : ''}
    <div class="btns"><button class="btn primary" data-act="start">${saved ? 'התחל מסלול' : 'הורד והתחל'}</button>${saved?.mapBlob ? '<button class="btn" data-act="map">🗺️ המפה</button>' : ''}<button class="btn" data-act="nav">נווט להתחלה</button></div></div>`).addTo(map);
  const el = popup.getElement();
  el.querySelector('[data-act=nav]').onclick = () => { popup.remove(); startNav({ name: `תחילת ${title}`, coord }); };
  el.querySelector('[data-act=map]')?.addEventListener('click', () => { popup.remove(); openImage(`🗺️ ${title}`, saved.mapBlob); });
  el.querySelector('[data-act=start]').onclick = async e => {
    if (saved) { popup.remove(); return startRoute(saved); }
    const b = e.target; b.disabled = true; b.textContent = 'מוריד…';
    try {
      const tk = await sync.driveToken();
      const r = await getDriveRoute(tk, row);
      if (r.mapImage) { try { r.mapBlob = await getDriveImage(tk, bookRoutes.folderIds, r.mapImage); } catch { /* the map image is optional */ } }
      await idb.put('routes', r);
      popup.remove(); renderBooks();
      await startRoute(r);
      toast('המסלול נשמר במכשיר, מוריד מפות…');
      downloadRouteMaps(r);
    } catch (err) {
      toast(err.auth ? 'צריך להתחבר שוב לגוגל' : !sync.enabled || !sync.user ? 'צריך להתחבר עם Google (עוד > התחברות)' : 'לא הצלחתי להוריד מהדרייב');
      b.disabled = false; b.textContent = 'הורד והתחל';
    }
  };
}

// ---------------------------------------------------------------- panels
const panels = {
  // Nakeb routes: filters like a hiking app (difficulty, length, duration, area, season, features); the map shows only what passes.
  nakeb() {
    const f = nakeb.filter, rows0 = nakeb.rows;
    const ago = t => { if (!t) return 'עוד לא'; const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'עכשיו' : m < 60 ? `לפני ${m} דק'` : m < 1440 ? `לפני ${Math.round(m / 60)} שע'` : new Date(t).toLocaleDateString('he-IL'); };
    const newCount = rows0.filter(r => nakeb.isNew(r)).length;
    const opt = (list, v) => list.map(x => `<option value="${esc(x)}" ${x === v ? 'selected' : ''}>${esc(x)}</option>`).join('');
    openSheet('nakeb', '🥾 מסלולי נקב', `
      ${nakeb.cfg ? `<p class="note">${rows0.length} מסלולים מאתר נקב · עודכן ${ago(nakeb.checkedAt)}${nakeb.syncing ? ' · הבית בודק עכשיו אם יש חדשים' : ''}${newCount ? ` · <b>${newCount} חדשים</b> (${NEW_DAYS} יום אחרונים)` : ''}</p>`
        : `<p class="note">עוד לא מחובר. בהום אסיסטנט פתח את הפאנל "מסלולי נקב" ולחץ "פתח את אפליקציית הניווט וחבר אותה". מספיק פעם אחת: החיבור עובר לבד לשאר המכשירים שמחוברים לחשבון.</p>
           <label class="field"><span>או הדבק כאן את קישור החיבור</span><input id="nkLink" placeholder="https://oritre.github.io/offroad-nav/#nakeb=…"></label>
           <div class="btns"><button class="btn primary" id="nkConnect">חבר</button></div>`}
      <label class="row"><input type="checkbox" id="nkOn" ${settings.nakeb ? 'checked' : ''}><div class="grow"><div class="title">הצג את מסלולי נקב על המפה</div><div class="sub">סימון "נ" בצבע הקושי, בנקודת ההתחלה. נקודה צהובה = מסלול חדש</div></div></label>
      <input id="nkQ" class="searchq" type="search" placeholder="חיפוש: שם מסלול, נחל, מעיין, אזור…" value="${esc(f.q)}">
      <div class="group">רמת קושי</div>
      <div class="chips">${LEVELS.map(l => `<button class="chipx lvlchip${f.levels.includes(l.name) ? ' on' : ''}" data-lvl="${esc(l.name)}" style="--c:${l.color}">${esc(l.name)} <small>${rows0.filter(r => r.l === l.name).length}</small></button>`).join('')}</div>
      <div class="filters">
        <label>אורך עד (ק"מ)<input id="nkKm" type="number" min="0" step="1" placeholder="ללא הגבלה" value="${esc(f.maxKm)}"></label>
        <label>משך<select id="nkDur"><option value="">הכל</option>${opt(DURATIONS, f.dur)}</select></label>
        <label>אזור<select id="nkArea"><option value="">הכל</option>${opt(nakeb.areas(), f.area)}</select></label>
        <label>עונה מומלצת<select id="nkSeason"><option value="">הכל</option>${opt(SEASONS, f.season)}</select></label>
      </div>
      <div class="chips">${ATTRS.map(a => `<button class="chipx${f.attrs.includes(a) ? ' on' : ''}" data-attr="${esc(a)}">${esc(a)}</button>`).join('')}
        <button class="chipx${f.onlyNew ? ' on' : ''}" id="nkNew">רק חדשים</button></div>
      <div class="filters"><label>מיון<select id="nkSort">${[['near', 'הכי קרוב אליי'], ['name', 'לפי שם'], ['len', 'הכי קצר'], ['rating', 'הכי מדורג'], ['new', 'הכי חדש']].map(([v, t]) => `<option value="${v}" ${f.sort === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <div class="btns" style="align-items:end"><button class="btn" id="nkReset">נקה סינון</button></div></div>
      <p class="note" id="nkCount"></p>
      <div id="nkList"></div>
      ${nakeb.cfg ? `<div class="group">עדכון ושמירה</div>
        <div class="btns"><button class="btn" id="nkRefresh">בדוק עכשיו אם יש חדשים</button><button class="btn" id="nkAll">שמור את כל המסלולים במכשיר</button></div>
        <p class="note">בכל פתיחה האפליקציה בודקת אם יש מסלולים חדשים או מעודכנים, ושומרת לבד במכשיר כל מה שחסר בו, כך שכל המסלולים עובדים בלי קליטה.</p>` : ''}`, root => {
      const list = root.querySelector('#nkList');
      const show = () => {
        const here = me?.coord || map.getCenter().toArray();
        let rows = nakeb.filtered();
        for (const r of rows) r.dist = r.lat != null ? distance(here, [r.lon, r.lat]) : Infinity;
        const by = { near: (a, b) => a.dist - b.dist, name: (a, b) => a.t.localeCompare(b.t, 'he'), len: (a, b) => (a.km ?? 1e9) - (b.km ?? 1e9),
          rating: (a, b) => (b.r || 0) - (a.r || 0) || (b.rc || 0) - (a.rc || 0), new: (a, b) => (b.new || 0) - (a.new || 0) || b.id - a.id }[f.sort] || (() => 0);
        rows.sort(by);
        root.querySelector('#nkCount').textContent = `${rows.length} מתוך ${rows0.length} מסלולים${rows.length > 80 ? ' (מוצגים 80 הראשונים; כולם על המפה)' : ''}`;
        list.innerHTML = rows.slice(0, 80).map(r => `<div class="row" data-hike="${r.id}"><span class="nakeb-badge" style="background:${levelColor(r.l)}">נ</span>
          <div class="grow"><div class="title">${esc(r.t)}${nakeb.isNew(r) ? ' <span class="newtag">חדש</span>' : ''}</div><div class="sub">${esc([nakebSub(r), r.a, r.dist < Infinity ? fmtDist(r.dist) + ' ממך' : ''].filter(Boolean).join(' · '))}</div></div></div>`).join('')
          || `<p class="note">${rows0.length ? 'אין מסלולים שעונים על הסינון.' : nakeb.cfg ? 'עוד אין מסלולים. הבית מוריד אותם בפעם הראשונה (בערך שעה).' : ''}</p>`;
        list.querySelectorAll('[data-hike]').forEach(b => b.onclick = () => openNakebHike(b.dataset.hike));
      };
      const changed = () => { nakeb.saveFilter(); renderNakeb(); show(); };
      root.querySelector('#nkOn').onchange = e => { settings.nakeb = e.target.checked; idb.kvSet('nakebOn', settings.nakeb); if (!settings.nakeb) clearNakebTrack(); renderNakeb(); };
      root.querySelector('#nkQ').oninput = debounce(e => { f.q = e.target.value; changed(); }, 200);
      root.querySelectorAll('[data-lvl]').forEach(b => b.onclick = () => {
        const v = b.dataset.lvl; f.levels = f.levels.includes(v) ? f.levels.filter(x => x !== v) : [...f.levels, v];
        b.classList.toggle('on'); changed();
      });
      root.querySelectorAll('[data-attr]').forEach(b => b.onclick = () => {
        const v = b.dataset.attr; f.attrs = f.attrs.includes(v) ? f.attrs.filter(x => x !== v) : [...f.attrs, v];
        b.classList.toggle('on'); changed();
      });
      root.querySelector('#nkNew').onclick = e => { f.onlyNew = !f.onlyNew; e.target.classList.toggle('on'); changed(); };
      [['#nkKm', 'maxKm'], ['#nkDur', 'dur'], ['#nkArea', 'area'], ['#nkSeason', 'season'], ['#nkSort', 'sort']].forEach(([id, k]) => root.querySelector(id).onchange = e => { f[k] = e.target.value; changed(); });
      root.querySelector('#nkReset').onclick = () => { nakeb.filter = { ...emptyFilter(), sort: f.sort }; nakeb.saveFilter(); renderNakeb(); panels.nakeb(); };
      root.querySelector('#nkConnect')?.addEventListener('click', async () => {
        const cfg = configFromHash(root.querySelector('#nkLink').value.replace(/^[^#]*/, ''));
        if (!cfg) return toast('הקישור לא תקין');
        await nakeb.setConfig(cfg);
        await saveItem({ id: NAKEB_CFG_ID, kind: 'config', name: 'nakeb', u: nakeb.cfg.u, k: nakeb.cfg.k, geometry: { type: 'Point', coordinates: [0, 0] } });
        renderNakeb(); await refreshNakeb(true); panels.nakeb();
      });
      root.querySelector('#nkRefresh')?.addEventListener('click', () => refreshNakeb(true));
      root.querySelector('#nkAll')?.addEventListener('click', async e => {
        const b = e.target; b.disabled = true; b.textContent = 'מוריד…';
        try { const n = await nakeb.downloadAll(k => b.textContent = `שומר… ${k}`); toast(`${n} מסלולי נקב שמורים במכשיר`); b.textContent = '✓ נשמרו'; }
        catch { toast('לא הצלחתי להוריד מהבית כרגע'); b.disabled = false; b.textContent = 'שמור את כל המסלולים במכשיר'; }
      });
      show();
    });
  },

  layers() {
    openSheet('layers', 'מפות ושכבות', `
      <div class="group">מפת בסיס</div>
      ${BASEMAPS.map(b => `<label class="row"><input type="radio" name="base" value="${b.id}" ${b.id === settings.base ? 'checked' : ''}>
        <div class="grow"><div class="title">${b.name}</div><div class="sub">${b.sub}</div></div></label>`).join('')}
      <div class="group">שכבות מעל המפה</div>
      ${RASTER_OVERLAYS.map(o => `<label class="row"><input type="checkbox" data-ov="${o.id}" ${settings.overlays.has(o.id) ? 'checked' : ''}>
        <div class="grow"><div class="title">${o.name}</div><div class="sub">${o.sub}</div></div></label>`).join('')}
      <label class="row"><input type="checkbox" id="bkLayer" ${settings.books ? 'checked' : ''}><div class="grow"><div class="title">📖 מסלולי תנ״ך ומסלולים מודרכים</div><div class="sub">${bookRoutes.rows.length ? `${bookRoutes.rows.length} מסלולים מהדרייב שלך. נקודה ירוקה = שמור במכשיר` : 'נטענים מהדרייב: מסלולים > "הצג מסלולים מהדרייב"'}</div></div></label>
      <label class="row"><input type="checkbox" id="osmTr" ${settings.osmTrails ? 'checked' : ''}><div class="grow"><div class="title">שבילים מסומנים בצבעי הסימון (OSM, כל הארץ)</div><div class="sub">אדום, כחול, ירוק, שחור ושביל ישראל. אחרי הורדה ב"עוד" עובד בלי קליטה</div></div></label>
      <label class="row"><input type="checkbox" id="nkLayer" ${settings.nakeb ? 'checked' : ''}><div class="grow"><div class="title">🥾 מסלולי נקב</div><div class="sub">סינון לפי קושי ועוד: כפתור 🥾 בצד המפה</div></div></label>
      <label class="row"><input type="checkbox" id="hs" ${settings.hillshade ? 'checked' : ''}><div class="grow"><div class="title">הצללת תבליט</div><div class="sub">מדגיש הרים וערוצים</div></div></label>
      <label class="row"><input type="checkbox" id="t3d" ${settings.terrain ? 'checked' : ''}><div class="grow"><div class="title">תלת־ממד</div><div class="sub">הטה את המפה בשתי אצבעות</div></div></label>`, root => {
      root.querySelectorAll('input[name=base]').forEach(i => i.onchange = () => {
        for (const b of BASEMAPS) if (!b.vector) map.setLayoutProperty(b.id, 'visibility', b.id === i.value ? 'visible' : 'none');
        setVectorBaseVisible(i.value === 'osmv');
        settings.base = i.value; idb.kvSet('base', i.value);
      });
      root.querySelectorAll('[data-ov]').forEach(i => i.onchange = () => {
        const id = i.dataset.ov;
        i.checked ? settings.overlays.add(id) : settings.overlays.delete(id);
        map.setLayoutProperty(id, 'visibility', i.checked ? 'visible' : 'none');
        idb.kvSet('overlays', [...settings.overlays]);
      });
      root.querySelector('#bkLayer').onchange = e => { settings.books = e.target.checked; idb.kvSet('booksOn', settings.books); renderBooks(); };
      root.querySelector('#osmTr').onchange = e => { settings.osmTrails = e.target.checked; idb.kvSet('osmTrails', settings.osmTrails); setTrailsVisible(settings.osmTrails); };
      root.querySelector('#nkLayer').onchange = e => { settings.nakeb = e.target.checked; idb.kvSet('nakebOn', settings.nakeb); if (!settings.nakeb) clearNakebTrack(); renderNakeb(); };
      root.querySelector('#hs').onchange = e => { settings.hillshade = e.target.checked; idb.kvSet('hillshade', settings.hillshade);
        map.setLayoutProperty('hillshade', 'visibility', settings.hillshade ? 'visible' : 'none'); };
      root.querySelector('#t3d').onchange = e => { settings.terrain = e.target.checked; idb.kvSet('terrain', settings.terrain);
        map.setTerrain(settings.terrain ? { source: 'dem', exaggeration: 1.3 } : null);
        if (settings.terrain) map.easeTo({ pitch: 55 }); else map.easeTo({ pitch: 0 }); };
    });
  },

  async data() {
    openSheet('data', 'מידע ציבורי פתוח', `
      <p class="note">נטען לאזור שעל המסך (מזום 10 ומעלה) ונשמר לשימוש בלי קליטה. מקורות: OpenStreetMap, ויקיפדיה, Israel Hiking Map, Open-Meteo.</p>
      ${POI_LAYERS.map(l => `<label class="row"><input type="checkbox" data-poi="${l.id}" ${settings.pois.has(l.id) ? 'checked' : ''}>
        <div class="grow"><div class="title">${l.icon} ${l.name}</div></div><span style="width:12px;height:12px;border-radius:50%;background:${l.color}"></span></label>`).join('')}
      <label class="row"><input type="checkbox" id="wiki" ${settings.wiki ? 'checked' : ''}><div class="grow"><div class="title">📚 ערכי ויקיפדיה באזור</div><div class="sub">מקומות עם מאמר, בעברית ובאנגלית</div></div></label>
      <div class="group">Israel Hiking Map (Mapeak)</div>
      <label class="row"><input type="checkbox" id="ihmR" ${settings.ihmRoutes ? 'checked' : ''}><div class="grow"><div class="title">🥾 מסלולי טיול</div><div class="sub">שבילים מסומנים ומסלולים ששיתפו באפליקציה (קו מקווקו, מזום 10). לחיצה: פרטים, קו מלא, ניווט, GPX</div></div></label>
      <label class="row"><input type="checkbox" id="ihmP" ${settings.ihmPoints ? 'checked' : ''}><div class="grow"><div class="title">📍 נקודות עניין</div><div class="sub">מעיינות, תצפיות, עתיקות, מערות, חניונים ועוד, עם תיאור ותמונה (מזום 11)</div></div></label>
      <div class="group">מזג אוויר במרכז המפה</div><div id="wx" class="note">טוען…</div>`, async root => {
      root.querySelectorAll('[data-poi]').forEach(i => i.onchange = () => {
        i.checked ? settings.pois.add(i.dataset.poi) : settings.pois.delete(i.dataset.poi);
        idb.kvSet('pois', [...settings.pois]); refreshPois();
      });
      root.querySelector('#wiki').onchange = e => { settings.wiki = e.target.checked; idb.kvSet('wiki', settings.wiki); refreshPois(); };
      const ihmToggle = () => { setIhmVisible(map, { points: settings.ihmPoints, routes: settings.ihmRoutes }); if (!settings.ihmRoutes) clearIhmTrack(); };
      root.querySelector('#ihmR').onchange = e => { settings.ihmRoutes = e.target.checked; idb.kvSet('ihmRoutes', settings.ihmRoutes); ihmToggle(); };
      root.querySelector('#ihmP').onchange = e => { settings.ihmPoints = e.target.checked; idb.kvSet('ihmPoints', settings.ihmPoints); ihmToggle(); };
      try {
        const c = map.getCenter(); const w = await weatherAt(c.lat.toFixed(3), c.lng.toFixed(3));
        const d = w.daily;
        root.querySelector('#wx').innerHTML = `עכשיו ${Math.round(w.current.temperature_2m)}°, ${WMO[w.current.weather_code] || ''}, רוח ${Math.round(w.current.wind_speed_10m)} קמ"ש<br>`
          + d.time.map((t, i) => `${new Date(t).toLocaleDateString('he-IL', { weekday: 'short' })}: ${Math.round(d.temperature_2m_min[i])}°–${Math.round(d.temperature_2m_max[i])}°, גשם ${d.precipitation_probability_max[i] ?? 0}%`
          + ` · זריחה ${d.sunrise[i].slice(11)} שקיעה ${d.sunset[i].slice(11)}`).join('<br>');
      } catch { root.querySelector('#wx').textContent = 'אין חיבור למזג האוויר כרגע'; }
    });
  },

  async library() {
    const saved = await idb.all('routes');
    renderBooks(saved);
    const maps = await idb.kvGet('routeMaps', {});
    openSheet('library', 'מסלולים מודרכים', `
      <p class="note">מסלול עם תחנות: הקו על המפה, וקטע הקריאה של כל תחנה נפתח לבד כשמגיעים אליה (במרחק ${ARRIVE_M} מ'; בתחנות שמוקמו אוטומטית עד 160 מ', ותחנה עם מיקום משוער נפתחת רק בלחיצה). התוכן פרטי ונטען רק מהדרייב שלך או מקובץ.</p>
      ${sync.enabled && sync.user ? '<div class="btns"><button class="btn" id="bkSync">📖 הורד את כל מסלולי התנ״ך מהדרייב (כולל המפות המצוירות)</button></div>' : ''}
      <div class="btns"><button class="btn primary" id="toNakeb">🥾 מסלולי נקב (${nakeb.rows.length})</button></div>
      ${guide.route ? activeRouteHtml(guide.route, maps) : ''}
      <label class="row"><input type="checkbox" id="autoSpeak" ${guide.autoSpeak ? 'checked' : ''}><div class="grow"><div class="title">🔊 הקראה אוטומטית בהגעה לתחנה</div></div></label>
      <div class="group">שמורים במכשיר (עובדים בלי קליטה)</div>
      ${saved.length ? saved.map(r => `<div class="row"><div class="grow"><div class="title">${esc(r.title)}</div><div class="sub">${r.stations.length} תחנות${r.line.length ? ` · ${fmtDist(lineLength(r.line))}` : ''} · ${maps[r.id] ? '✓ מפות שמורות' : 'מפות לא הורדו'}${items.get(editId(r.id)) && !items.get(editId(r.id)).deleted ? ' · ✏️ תוקן ידנית' : needsFix(r) ? ' · ⚠ צריך בדיקה' : ''}</div></div>
        <button class="btn primary" data-start="${esc(r.id)}">התחל</button><button class="btn" data-maps="${esc(r.id)}" title="הורד מפות">⬇</button><button class="btn" data-gpx="${esc(r.id)}" title="ייצוא GPX לאופרואד">📤</button><button class="btn" data-rm="${esc(r.id)}">✕</button></div>`).join('') : '<p class="note">עדיין אין מסלולים במכשיר.</p>'}
      <div class="group">הדרייב שלי</div>
      <p class="note">קבצי המסלולים בתיקייה "${DRIVE_FOLDER}" בדרייב שלך. רק אתה רואה אותם. "הורד" שומר את המסלול ואת המפות סביבו במכשיר.</p>
      ${sync.enabled ? '<div class="btns"><button class="btn primary" id="drv">הצג מסלולים מהדרייב</button></div>' : '<p class="note">צריך קודם להגדיר את החיבור לגוגל (Firebase).</p>'}
      <div id="libFilters" class="hidden">
        <input id="libQ" class="searchq" type="search" placeholder="חיפוש: שם מסלול, תחנה, אזור…">
        <div class="filters">
          <label>קטגוריה<select id="fCat"><option value="">הכל</option></select></label>
          <label>אזור<select id="fRegion"><option value="">הכל</option></select></label>
          <label>קושי<select id="fDiff"><option value="">הכל</option></select></label>
          <label>אורך עד (ק"מ)<input id="fLen" type="number" min="0" step="1" placeholder="ללא הגבלה"></label>
          <label>מיון<select id="fSort"><option value="near">הכי קרוב אליי</option><option value="name">לפי שם</option><option value="len">לפי אורך</option></select></label>
        </div>
        <label class="row"><input type="checkbox" id="fSt"><div class="grow"><div class="title">רק מסלולים עם תחנות קריאה</div></div></label>
        <label class="row"><input type="checkbox" id="fFix"><div class="grow"><div class="title">רק מסלולים שצריכים תיקון</div><div class="sub">קו משוער או חסר, או תחנות בלי מיקום מדויק</div></div></label>
        <p class="note" id="libCount"></p>
      </div>
      <div id="libList"></div>
      <div class="btns"><button class="btn" id="gImport">ייבוא קובץ מסלול מהטלפון</button></div>`, root => {
      root.querySelector('#toNakeb').onclick = () => panels.nakeb();
      root.querySelector('#bkSync')?.addEventListener('click', syncBooks);
      root.querySelector('#autoSpeak').onchange = e => { guide.autoSpeak = e.target.checked; idb.kvSet('autoSpeak', guide.autoSpeak); };
      root.querySelector('#gStop')?.addEventListener('click', async () => { await guide.stop(); panels.library(); });
      root.querySelector('#gReset')?.addEventListener('click', async () => { await guide.resetProgress(); panels.library(); });
      root.querySelector('#gEdit')?.addEventListener('click', startEdit);
      root.querySelector('#gGpx')?.addEventListener('click', () => exportRoute(guide.route));
      root.querySelectorAll('[data-gpx]').forEach(b => b.onclick = async () => exportRoute(withEdits(await idb.get('routes', b.dataset.gpx))));
      root.querySelector('#gUnedit')?.addEventListener('click', undoAllEdits);
      root.querySelector('#gIntro')?.addEventListener('click', () => openReader(guide.route.title, guide.route.intro, { route: guide.route, n: null }));
      root.querySelector('#gMap')?.addEventListener('click', async () => { const r = await idb.get('routes', guide.route.id); r?.mapBlob ? openImage(`🗺️ ${r.title}`, r.mapBlob) : toast('המפה המצוירת לא הורדה'); });
      root.querySelectorAll('[data-read]').forEach(b => b.onclick = () => openStation(guide.route, b.dataset.read));
      root.querySelectorAll('[data-navto]').forEach(b => b.onclick = () => { const l = guide.route.navLinks[b.dataset.navto]; closeSheet(); startNav({ name: l.label || 'נקודת ניווט', coord: [l.lon, l.lat] }); });
      root.querySelectorAll('[data-start]').forEach(b => b.onclick = async () => startRoute(await idb.get('routes', b.dataset.start)));
      root.querySelectorAll('[data-maps]').forEach(b => b.onclick = async () => downloadRouteMaps(await idb.get('routes', b.dataset.maps)));
      root.querySelectorAll('[data-rm]').forEach(b => b.onclick = async () => { if (confirm('להסיר מהמכשיר?')) { await idb.del('routes', b.dataset.rm); panels.library(); } });
      root.querySelector('#gImport').onclick = () => $('#fileInput').click();
      const list = root.querySelector('#libList');
      let index = [], token = null, folderIds = [];
      const savedIds = new Set(saved.map(r => r.driveId || r.id));
      const val = id => root.querySelector(id).value;
      const show = () => {
        const q = val('#libQ').trim().toLowerCase(), reg = val('#fRegion'), cat = val('#fCat'), dif = val('#fDiff'), maxLen = parseFloat(val('#fLen')), onlySt = root.querySelector('#fSt').checked, onlyFix = root.querySelector('#fFix').checked;
        const here = me?.coord || map.getCenter().toArray();
        let rows = index.filter(f => (!q || f.search.includes(q)) && (!reg || f.region === reg) && (!cat || f.category === cat) && (!dif || f.difficulty === dif)
          && (!(maxLen > 0) || !(f.length_km > maxLen)) && (!onlySt || f.stations > 0) && (!onlyFix || metaNeedsFix(f)));
        for (const f of rows) f.dist = f.lat != null ? distance(here, [f.lon, f.lat]) : Infinity;
        const sort = val('#fSort');
        rows.sort(sort === 'near' ? (x, y) => x.dist - y.dist : sort === 'len' ? (x, y) => (x.length_km ?? 1e9) - (y.length_km ?? 1e9) : (x, y) => x.title.localeCompare(y.title, 'he'));
        root.querySelector('#libCount').textContent = `${rows.length} מסלולים${rows.length > 80 ? ' (מוצגים 80 הראשונים)' : ''}`;
        rows = rows.slice(0, 80);
        // A route already on the device whose Drive file changed since (e.g. texts rebuilt from the archive) gets an update badge.
        const stale = f => { const o = saved.find(x => (x.driveId || x.id) === f.id); return o && f.modifiedTime && (!o.driveModified || o.driveModified < f.modifiedTime); };
        list.innerHTML = rows.map(f => `<div class="row"><div class="grow"><div class="title">${esc(f.title)}</div><div class="sub">${stale(f) ? '🆕 יש עדכון · ' : savedIds.has(f.id) ? '✓ במכשיר · ' : ''}${esc([f.region, f.length_km ? f.length_km + ' ק"מ' : '', f.difficulty, f.stations ? f.stations + ' תחנות' : '', metaNeedsFix(f) ? '⚠ צריך בדיקה' : '', f.dist < Infinity ? fmtDist(f.dist) + ' ממך' : ''].filter(Boolean).join(' · '))}</div></div>
          <button class="btn${stale(f) ? ' primary' : ''}" data-get="${esc(f.id)}">${savedIds.has(f.id) ? 'עדכן' : 'הורד'}</button></div>`).join('') || '<p class="note">לא נמצאו מסלולים.</p>';
        list.querySelectorAll('[data-get]').forEach(b => b.onclick = async () => {
          b.disabled = true; b.textContent = '…';
          try {
            const f = index.find(x => x.id === b.dataset.get);
            const tk = token || await sync.driveToken();
            const r = await getDriveRoute(tk, f);
            if (r.mapImage) { try { r.mapBlob = await getDriveImage(tk, folderIds, r.mapImage); } catch { /* the map image is optional */ } }
            const old = saved.find(x => x.driveId === f.id); if (old && old.id !== r.id) await idb.del('routes', old.id);
            await idb.put('routes', r);
            if (guide.route?.id === r.id) await reloadActiveRoute();
            // An update of a route whose maps are already saved keeps them.
            if (old && maps[r.id]) { toast('המסלול עודכן'); b.textContent = '✓ עודכן'; b.classList.remove('primary'); }
            else { toast('המסלול נשמר במכשיר, מוריד מפות…'); await downloadRouteMaps(r); }
          } catch (e) { toast(e.auth ? 'צריך להתחבר שוב לגוגל' : 'לא הצלחתי להוריד מהדרייב'); b.disabled = false; b.textContent = 'הורד'; }
        });
      };
      // Routes already on the device whose Drive file is newer are refreshed right away (texts and stations; the
      // downloaded maps and drawn map stay), so a rebuilt route reaches the phone without tapping "עדכן" on each.
      const refreshSaved = async () => {
        const todo = index.map(f => [f, saved.find(x => x.driveId === f.id)])
          .filter(([f, o]) => o && f.modifiedTime && (!o.driveModified || o.driveModified < f.modifiedTime));
        let n = 0;
        for (const [f, o] of todo) {
          try {
            const r = await getDriveRoute(token, f);
            if (o.mapBlob) r.mapBlob = o.mapBlob;
            if (o.id !== r.id) await idb.del('routes', o.id);
            await idb.put('routes', r);
            saved[saved.indexOf(o)] = r; n++;
            if (guide.route?.id === r.id) { guide.route = withEdits(r); drawGuide(); }
          } catch { /* stays marked for a manual update */ }
        }
        if (n) { toast(n === 1 ? 'מסלול אחד במכשיר עודכן מהדרייב' : `${n} מסלולים במכשיר עודכנו מהדרייב`, 3500); show(); }
      };
      root.querySelector('#drv')?.addEventListener('click', async () => {
        list.innerHTML = '<p class="note">טוען מהדרייב…</p>';
        try {
          token = await sync.driveToken();
          const res = await listDriveRoutes(token);
          if (res.folder) { await bookRoutes.store(res); renderBooks(); }
          folderIds = res.folderIds || [];
          index = res.files.map(f => ({ ...f, search: [f.title, f.region, f.stationNames].filter(Boolean).join(' ').toLowerCase() }));
          const opts = (id, key) => { const el = root.querySelector(id); [...new Set(index.map(f => f[key]).filter(Boolean))].sort((x, y) => x.localeCompare(y, 'he')).forEach(v => el.add(new Option(v, v))); };
          opts('#fRegion', 'region'); opts('#fDiff', 'difficulty'); opts('#fCat', 'category');
          root.querySelector('#libFilters').classList.toggle('hidden', !index.length);
          if (!res.folder) list.innerHTML = `<p class="note">לא מצאתי בדרייב תיקייה בשם "${DRIVE_FOLDER}".</p>`;
          else if (!index.length) list.innerHTML = '<p class="note">התיקייה ריקה.</p>';
          else { show(); await refreshSaved(); }
        } catch (e) { list.innerHTML = `<p class="note">${navigator.onLine ? 'לא הצלחתי להתחבר לדרייב. נסה שוב.' : 'אין קליטה. מסלולים שכבר במכשיר עובדים כרגיל.'}</p>`; }
      });
      root.querySelector('#libQ').oninput = debounce(show, 200);
      ['#fCat', '#fRegion', '#fDiff', '#fLen', '#fSort', '#fSt', '#fFix'].forEach(id => root.querySelector(id).onchange = show);
    });
  },

  // Search: coordinates, my points and tracks, saved guided routes and their stations, points loaded on the map,
  // and (online, on submit only, per the Nominatim usage policy) place names from OpenStreetMap.
  search() {
    openSheet('search', 'חיפוש', `
      <form id="sForm" class="searchbar"><input id="sQ" type="search" placeholder="מקום, נקודה, מסלול או נ.צ (33.24, 35.75)" autocomplete="off" enterkeyhint="search">
        <button class="btn primary">חפש</button></form>
      <div id="sLocal"></div><div id="sOnline"></div>`, root => {
      const q = root.querySelector('#sQ'); setTimeout(() => q.focus(), 50);
      const loc = root.querySelector('#sLocal'), onl = root.querySelector('#sOnline');
      const here = () => me?.coord || map.getCenter().toArray();
      let results = [], placeRes = [], placeQ = '';
      const row = (r, i) => `<div class="row" data-res="${i}"><span>${r.icon}</span><div class="grow"><div class="title">${esc(r.name)}</div>
        <div class="sub">${esc(r.sub || '')}${r.coord ? ` · ${fmtDist(distance(here(), r.coord))}` : ''}</div></div></div>`;
      const bind = (el, arr) => el.querySelectorAll('[data-res]').forEach(b => b.onclick = () => goTo(arr[b.dataset.res]));
      const local = async () => {
        const t = q.value.trim();
        if (t !== placeQ) onl.innerHTML = '';
        results = [];
        if (!t) { loc.innerHTML = '<p class="note">חיפוש בנקודות ובמסלולים שלך, בתחנות של מסלולים מודרכים, בנקודות שעל המפה, ובשמות מקומות (כשיש קליטה).</p>'; return; }
        const c = t.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
        if (c) {
          let [a, b] = [+c[1], +c[2]]; if (a > b && a > 34 && a < 36.5) [a, b] = [b, a]; // lat,lon or lon,lat in Israel
          results.push({ icon: '📍', name: `${a.toFixed(5)}, ${b.toFixed(5)}`, sub: 'נקודת ציון', coord: [b, a] });
        }
        const has = x => (x || '').toLowerCase().includes(t.toLowerCase());
        for (const i of liveItems()) if (has(i.name) || has(i.desc)) {
          const coord = i.kind === 'point' ? i.geometry.coordinates : i.geometry.coordinates[0];
          results.push({ icon: i.kind === 'point' ? '⭐' : '〰️', name: i.name, sub: i.kind === 'point' ? 'נקודה שלי' : 'מסלול שלי', coord, item: i });
        }
        for (const r of await idb.all('routes')) {
          const first = r.stations.find(located);
          if (has(r.title)) results.push({ icon: '📖', name: r.title, sub: 'מסלול מודרך', coord: r.line[0] || r.start || (first && [first.lon, first.lat]), route: r });
          for (const st of r.stations.filter(located)) if (has(st.name)) results.push({ icon: '📖', name: `${st.n} · ${st.name}`, sub: r.title, coord: [st.lon, st.lat] });
        }
        for (const r of nakeb.rows) {
          if (has(r.t) || has(r.p)) results.push({ icon: '🥾', name: r.t, sub: `נקב · ${r.l || ''}`, coord: r.lat != null ? [r.lon, r.lat] : null, nakeb: r.id });
          for (const [lon, lat, title] of r.pois || []) if (has(title)) results.push({ icon: '◆', name: title, sub: `נקב: ${r.t}`, coord: [lon, lat] });
        }
        for (const f of poiFeatures) if (has(f.properties.name)) results.push({ icon: f.properties.icon || '•', name: f.properties.name, sub: 'על המפה', coord: f.geometry.coordinates });
        results.sort((a, b) => (a.coord && b.coord) ? distance(here(), a.coord) - distance(here(), b.coord) : 0);
        results = results.slice(0, 60);
        loc.innerHTML = results.map(row).join('') || '<p class="note">אין תוצאות אצלך. לחץ "חפש" לחיפוש מקומות.</p>';
        bind(loc, results);
      };
      const online = async () => {
        const t = q.value.trim(); if (!t) return;
        if (!navigator.onLine) { onl.innerHTML = '<p class="note">אין קליטה לחיפוש מקומות.</p>'; return; }
        onl.innerHTML = '<p class="note">מחפש מקומות…</p>';
        try {
          const [lon, lat] = here();
          const u = new URL('https://nominatim.openstreetmap.org/search');
          u.search = new URLSearchParams({ q: t, format: 'jsonv2', limit: 15, 'accept-language': 'he,en', viewbox: `${lon - 1},${lat + 1},${lon + 1},${lat - 1}` });
          const [list, ihmRes] = await Promise.all([fetch(u).then(r => r.json()), ihmSearch(t).catch(() => [])]);
          placeQ = t;
          const fromIhm = ihmRes.slice(0, 15).map(x => ({ icon: /^OSM_relation_|^Users_/.test(x.id) ? '🥾' : '📍', name: x.name, sub: x.sub, coord: x.coord, ihm: x.id }));
          const more = fromIhm.concat(list.map(x => ({ icon: '🗺️', name: x.name || x.display_name.split(',')[0], sub: x.display_name.split(',').slice(1, 3).join(',').trim(), coord: [+x.lon, +x.lat], bbox: x.boundingbox })));
          placeRes = more;
          onl.innerHTML = more.length ? '<div class="group">מקומות</div>' + more.map(row).join('') : '<p class="note">לא נמצאו מקומות.</p>';
          bind(onl, placeRes);
        } catch { onl.innerHTML = '<p class="note">חיפוש המקומות לא זמין כרגע.</p>'; }
      };
      q.oninput = debounce(local, 150);
      root.querySelector('#sForm').onsubmit = e => { e.preventDefault(); q.blur(); local().then(online); };
      local();
    });
  },

  mine() {
    const pts = liveItems('point'), trks = liveItems('track');
    const row = i => `<div class="row"><span style="width:12px;height:12px;border-radius:50%;background:${i.color || '#7d3cff'}"></span>
      <div class="grow"><div class="title">${esc(i.name)}</div><div class="sub">${i.kind === 'track' ? fmtDist(lineLength(i.geometry.coordinates)) : esc(i.desc || '')}</div></div>
      <button class="btn" data-go="${i.id}">הצג</button><button class="btn" data-hide="${i.id}">${i.hidden ? '👁️‍🗨️' : '👁️'}</button></div>`;
    openSheet('mine', 'הנקודות והמסלולים שלי', `
      <p class="note">נשמרים במכשיר ומסתנכרנים בין המכשירים שלך. לחיצה ארוכה על המפה מוסיפה נקודה.</p>
      <div class="btns"><button class="btn" id="imp">ייבוא GPX / KML</button><button class="btn" id="exp">ייצוא הכל ל-GPX</button></div>
      <div class="group">מסלולים (${trks.length})</div>${trks.map(row).join('') || '<p class="note">אין עדיין.</p>'}
      <div class="group">נקודות (${pts.length})</div>${pts.map(row).join('') || '<p class="note">אין עדיין.</p>'}`, root => {
      root.querySelector('#imp').onclick = () => $('#fileInput').click();
      root.querySelector('#exp').onclick = () => download(`offroad-nav-${new Date().toISOString().slice(0, 10)}.gpx`, toGPX(liveItems()));
      root.querySelectorAll('[data-go]').forEach(b => b.onclick = () => {
        const i = items.get(b.dataset.go); closeSheet();
        if (i.kind === 'point') map.flyTo({ center: i.geometry.coordinates, zoom: 15 });
        else map.fitBounds(bboxOf({ type: 'Feature', geometry: i.geometry }), { padding: 60 });
      });
      root.querySelectorAll('[data-hide]').forEach(b => b.onclick = async () => { const i = items.get(b.dataset.hide); await saveItem({ ...i, hidden: !i.hidden }); panels.mine(); });
    });
  },

  async more() {
    const st = await cacheStats();
    const b = map.getBounds(), z = Math.floor(map.getZoom());
    const zMax = Math.min(16, z + 3);
    const base = BASEMAPS.find(x => x.id === settings.base);
    const n = countTiles(b, z, zMax);
    openSheet('more', 'עוד', `
      <div class="group">כל ארץ ישראל בלי קליטה</div>
      <div id="country"><p class="note">בודק…</p></div>
      <div class="group">מפות בלי קליטה: האזור שעל המסך</div>
      <p class="note">מוריד את האזור שעל המסך, מזום ${z} עד ${zMax}, של "${base.name}"${settings.hillshade || settings.terrain ? ' ונתוני גובה' : ''}. בערך ${n} אריחים.
        ${base.vector ? '<br><b>המפה הזו יורדת בשלמותה למעלה ("כל ארץ ישראל").</b>' : base.offline ? '' : '<br><b>המפה הזו לא מאפשרת הורדה. בחר מפת טיולים, טופוגרפית או תצלום אוויר.</b>'}</p>
      <div class="btns"><button class="btn primary" id="dl" ${base.offline && n <= MAX_TILES ? '' : 'disabled'}>הורד את האזור</button><button class="btn" id="clr">מחק מפות שמורות</button></div>
      ${n > MAX_TILES ? `<p class="note">האזור גדול מדי (${n} אריחים, מקסימום ${MAX_TILES}). התקרב קצת.</p>` : ''}
      <p class="note" id="dlProg">שמורים: ${st.tiles} אריחים${st.bytes ? ` · ${(st.bytes / 1048576).toFixed(0)} MB` : ''}</p>
      <div class="group">סנכרון</div>
      <p class="note">${sync.enabled ? (sync.user ? `מחובר כ-${esc(sync.user.email)}` : 'התחבר עם גוגל כדי לסנכרן בין המכשירים.') : 'הסנכרון עוד לא הוגדר (Firebase). בינתיים הכל נשמר במכשיר.'}</p>
      ${sync.enabled ? `<div class="btns">${sync.user ? '<button class="btn" id="so">התנתק</button>' : '<button class="btn primary" id="si">התחברות עם Google</button>'}</div>` : ''}
      <div class="group">אודות ומקורות</div>
      <p class="note">אפליקציה אישית. מפות ומידע: Israel Hiking Map / Mapeak (מפות, מסלולים ונקודות עניין, CC BY-NC-SA), OpenStreetMap (ODbL), OpenTopoMap, Esri, Waymarked Trails, Terrain Tiles (AWS), ויקיפדיה (CC BY-SA), Open-Meteo.
        אין באפליקציה תוכן מאתרים בתשלום. מסלולים מודרכים נטענים רק מהקבצים הפרטיים שלך.</p>`, root => {
      const ctl = new AbortController();
      root.querySelector('#dl').onclick = async e => {
        e.target.disabled = true;
        const srcs = [base, ...RASTER_OVERLAYS.filter(o => settings.overlays.has(o.id) && o.offline), ...ihmOfflineSources()];
        if (settings.hillshade || settings.terrain) srcs.push({ ...DEM, maxzoom: Math.min(DEM.maxzoom, 12) });
        const r = await downloadArea(srcs, b, z, zMax, (d, t, f) => { const el = root.querySelector('#dlProg'); if (el) el.textContent = `מוריד… ${d}/${t}${f ? ` (${f} נכשלו)` : ''}`; }, ctl.signal);
        toast(r.failed ? `הורדה הסתיימה, ${r.failed} אריחים נכשלו` : 'האזור נשמר לשימוש בלי קליטה');
        if (sheetOpen() === 'more') panels.more();
      };
      root.querySelector('#clr').onclick = async () => { if (confirm('למחוק את המפות השמורות לפי אזור (כולל הגבהים)?')) { await clearTiles(); await deleteDem(idb); panels.more(); } };
      renderCountry(root.querySelector('#country'));
      root.querySelector('#si')?.addEventListener('click', () => sync.signIn());
      root.querySelector('#so')?.addEventListener('click', async () => { await sync.signOut(); panels.more(); });
    });
  },
};

// ---------------------------------------------------------------- whole-country download section
// One download at a time; it keeps running when the sheet is closed, and the section shows its progress when reopened.
let countryJob = null; // { name, text, ctl }
const COUNTRY_LAYERS = [
  { id: 'base', icon: '🗺️', name: 'OpenStreetMap לא מקוונת', sub: 'מפה וקטורית מלאה: כבישים, דרכי עפר, שבילים, יישובים ושמות בעברית. עד זום 15, חדה גם בזום גבוה יותר.' },
  { id: 'trails', icon: '🥾', name: 'שבילים מסומנים בצבעי הסימון', sub: 'כל השבילים המסומנים ומסלולי האופניים של OSM, בצבע הסימון.' },
  { id: 'dem', icon: '⛰️', name: 'גבהים: הצללת תבליט ותלת־ממד', sub: `Terrain Tiles של AWS (S3), עד זום ${DEM_MAX_Z}. גם לפרופיל גובה של מסלולים.` },
];
async function renderCountry(el) {
  if (!el?.isConnected) return;
  const [m, saved, st] = await Promise.all([getManifest(idb), savedState(idb), storageInfo()]);
  const size = id => id === 'dem' ? (saved.dem?.size || demEstimate()) : m?.files?.[id]?.size;
  const fresh = id => id === 'dem' || !saved[id]?.done || !m || saved[id].built === m.built;
  const total = COUNTRY_LAYERS.reduce((a, l) => a + (saved[l.id]?.done ? 0 : size(l.id) || 0), 0);
  const day = t => t ? new Date(t).toLocaleDateString('he-IL') : '';
  el.innerHTML = `
    <p class="note">כל הארץ, כולל יהודה ושומרון, הגולן ועזה. מומלץ להוריד ב-Wi-Fi. אחרי ההורדה הכל עובד בלי קליטה.${m ? ` נתוני המפה מ-${day(m.built)}.` : ''}</p>
    ${COUNTRY_LAYERS.map(l => {
      const sv = saved[l.id], busy = countryJob?.name === l.id, sz = size(l.id);
      const status = busy ? countryJob.text : sv?.done ? `✓ שמור במכשיר · ${fmtMB(sv.size || sz || 0)}${fresh(l.id) ? '' : ' · יש עדכון'}` : sv && l.id !== 'dem' ? 'הורדה חלקית: לחץ "המשך"' : sz ? `גודל הורדה: ${l.id === 'dem' ? 'כ-' : ''}${fmtMB(sz)}` : 'הקובץ עוד לא מוכן בשרת';
      return `<div class="row"><span>${l.icon}</span><div class="grow"><div class="title">${l.name}</div><div class="sub">${l.sub}</div><div class="sub" data-cstat="${l.id}"><b>${status}</b></div></div>
        ${busy ? '<button class="btn" data-cstop="1">עצור</button>' : sv?.done ? `${fresh(l.id) ? '' : `<button class="btn primary" data-cdl="${l.id}">עדכן</button>`}<button class="btn" data-cdel="${l.id}">מחק</button>`
          : `<button class="btn primary" data-cdl="${l.id}" ${sz && !countryJob ? '' : 'disabled'}>${sv ? 'המשך' : 'הורד'}</button>`}</div>`;
    }).join('')}
    ${total && !countryJob ? `<div class="btns"><button class="btn primary" id="cAll">הורד הכל (${fmtMB(total)})</button></div>` : ''}
    ${st ? `<p class="note">אחסון האפליקציה בטלפון: ${fmtMB(st.usage)} בשימוש, עד ${fmtMB(st.quota)} זמינים${st.persisted ? ' · שמור קבוע (הדפדפן לא ימחק)' : ''}.</p>` : ''}
    <details class="stations"><summary>מפות שאי אפשר להוריד לכל הארץ (${BLOCKED.length})</summary>
      ${BLOCKED.map(b => `<div class="row"><div class="grow"><div class="title">${esc(b.name)}</div><div class="sub">${esc(b.why)}</div></div></div>`).join('')}
    </details>`;
  el.querySelectorAll('[data-cdl]').forEach(b => b.onclick = () => runCountry([b.dataset.cdl], el));
  el.querySelector('#cAll')?.addEventListener('click', () => runCountry(COUNTRY_LAYERS.map(l => l.id).filter(id => !saved[id]?.done && size(id)), el));
  el.querySelector('[data-cstop]')?.addEventListener('click', () => countryJob?.ctl.abort());
  el.querySelectorAll('[data-cdel]').forEach(b => b.onclick = async () => {
    const l = COUNTRY_LAYERS.find(x => x.id === b.dataset.cdel);
    if (!confirm(`למחוק מהטלפון את "${l.name}"?`)) return;
    if (l.id === 'dem') await deleteDem(idb); else { await deleteLayer(l.id, idb); pmSources[l.id].reset(); }
    renderCountry(el);
  });
}
async function runCountry(ids, el) {
  if (countryJob) return;
  const ctl = new AbortController();
  const show = (name, text) => {
    countryJob = { name, text, ctl };
    const s = document.querySelector(`[data-cstat="${name}"]`);
    if (s) s.innerHTML = `<b>${text}</b>`; else toast(text, 3000);
  };
  try {
    for (const id of ids) {
      show(id, 'מתחיל…'); renderCountry(document.getElementById('country'));
      if (id === 'dem') {
        await downloadDem(idb, (d, t, f) => show(id, `מוריד… ${Math.round(d / t * 100)}% (${d}/${demTileCount()} אריחים${f ? `, ${f} נכשלו` : ''})`), ctl.signal);
      } else {
        await downloadLayer(id, idb, (d, t) => show(id, `מוריד… ${Math.round(d / t * 100)}% (${fmtMB(d)} מתוך ${fmtMB(t)})`), ctl.signal);
        pmSources[id].reset();
      }
    }
    toast('ההורדה הסתיימה. המפות שמורות בטלפון ועובדות בלי קליטה.', 5000);
  } catch (e) {
    toast(ctl.signal.aborted ? 'ההורדה נעצרה. אפשר להמשיך מאותה נקודה.' : `ההורדה נכשלה: ${e.message || e}. אפשר להמשיך מאותה נקודה.`, 5000);
  } finally {
    countryJob = null;
    renderCountry(document.getElementById('country'));
  }
}

document.querySelectorAll('.toolbar button[data-panel]').forEach(b => b.onclick = () => {
  if (sheetOpen() === b.dataset.panel) closeSheet(); else panels[b.dataset.panel]();
});
$('#sheetClose').onclick = closeSheet;
$('#btnNakeb').onclick = () => { if (sheetOpen() === 'nakeb') closeSheet(); else panels.nakeb(); };

// Library index rows carry the fit and per-confidence station counts (when the index has them).
function metaNeedsFix(f) {
  if (f.fit === 'weak' || f.fit === 'failed') return true;
  const c = f.conf || {};
  return (c.low || 0) + (c.null || c.none || 0) > 0;
}
function activeRouteHtml(r) {
  const confTxt = { high: '', medium: ' · מיקום בקירוב', low: ' · מיקום משוער: נפתח רק בלחיצה', hand: ' · ✏️ מוקם ידנית' };
  return `<div class="row"><div class="grow"><div class="title">פעיל: ${esc(r.title)}</div><div class="sub">${guide.visited.size}/${r.stations.length} תחנות נקראו</div></div>
      <button class="btn" id="gReset">מההתחלה</button><button class="btn danger" id="gStop">סיום</button></div>
    <div class="btns">${r.intro?.length ? '<button class="btn" id="gIntro">📖 פתיחה</button>' : ''}${r.mapImage ? '<button class="btn" id="gMap">🗺️ המפה המצוירת</button>' : ''}
      ${(r.navLinks || []).map((l, i) => `<button class="btn" data-navto="${i}">🚗 ${esc(l.label || 'נקודת ניווט')}</button>`).join('')}</div>
    <div class="btns"><button class="btn" id="gEdit">✏️ תיקון ידני</button><button class="btn" id="gGpx">📤 ייצוא לאופרואד (GPX)</button>${r.hasEdits ? '<button class="btn" id="gUnedit">↺ בטל תיקונים</button>' : ''}</div>
    ${needsFix(r) ? `<p class="note">⚠ ${r.fit === 'failed' ? 'למסלול הזה אין קו: אפשר לצייר אותו ב"תיקון ידני".' : r.fit === 'weak' ? 'הקו משוער (מקווקו), וכדאי לבדוק אותו בשטח.' : 'יש תחנות עם מיקום משוער או בלי מיקום.'}</p>` : ''}
    <details class="stations"><summary>כל התחנות (${r.stations.length})</summary>
      ${r.stations.map(s => `<div class="row" data-read="${esc(s.n)}"><span class="station-pin small${guide.visited.has(s.n) ? ' done' : ''}">${esc(s.n)}</span>
        <div class="grow"><div class="title">${esc(s.name)}</div><div class="sub">${located(s) ? (s.role === 'driving access' ? 'גישה ברכב' : 'הליכה') + (confTxt[s.conf] || '') : 'בלי מיקום: לקריאה ידנית'}</div></div></div>`).join('')}
    </details>`;
}

// Downloads the map tiles around a guided route (current basemap if it allows offline use, else the hiking map),
// as deep as fits the tile limit, so the route works with no signal.
async function downloadRouteMaps(route) {
  if (!route) return;
  const pts = [...route.line, ...route.driveLine, ...(route.extraLines || []).flat(), ...(route.extraDriveLines || []).flat(), ...route.stations.filter(located).map(s => [s.lon, s.lat]), ...(route.start ? [route.start] : [])];
  if (!pts.length) return toast('למסלול אין קואורדינטות');
  const lons = pts.map(p => p[0]), lats = pts.map(p => p[1]), pad = 0.01;
  const b = new maplibregl.LngLatBounds([Math.min(...lons) - pad, Math.min(...lats) - pad], [Math.max(...lons) + pad, Math.max(...lats) + pad]);
  let base = BASEMAPS.find(x => x.id === settings.base);
  if (base?.vector && (await savedState(idb)).base?.done) base = null; // the whole-country vector map is already on the device
  else if (!base?.offline) base = BASEMAPS.find(x => x.offline);
  const srcs = [...(base ? [base] : []), ...RASTER_OVERLAYS.filter(o => settings.overlays.has(o.id) && o.offline), ...ihmOfflineSources()];
  if (settings.hillshade || settings.terrain) srcs.push({ ...DEM, maxzoom: Math.min(DEM.maxzoom, 12) });
  let zMax = 16;
  while (zMax > 12 && countTiles(b, 8, zMax) * srcs.length > MAX_TILES) zMax--;
  const r = await downloadArea(srcs, b, 8, zMax, (d, t) => toast(`מוריד מפות למסלול… ${d}/${t}`, 4000));
  const maps = await idb.kvGet('routeMaps', {}); maps[route.id] = { at: Date.now(), zMax, base: base?.id || 'osmv', failed: r.failed };
  await idb.kvSet('routeMaps', maps);
  toast(r.failed ? `המפות נשמרו, ${r.failed} אריחים נכשלו (נסה שוב עם קליטה)` : `המסלול והמפות שמורים (עד זום ${zMax}). עובד בלי קליטה.`, 4000);
  if (sheetOpen() === 'library') panels.library();
}

let searchMarker;
function goTo(r) {
  if (!r) return;
  closeSheet();
  if (r.route) return startRoute(r.route);
  if (r.nakeb != null) return openNakebHike(r.nakeb);
  if (r.ihm && /^OSM_relation_|^Users_/.test(r.ihm)) { map.flyTo({ center: r.coord, zoom: 13 }); return openIhmRoute(r.ihm, { properties: { poiCategory: 'Hiking', name: r.name }, geometry: { type: 'Point', coordinates: r.coord } }); }
  if (r.item && r.item.kind === 'track') return map.fitBounds(bboxOf({ type: 'Feature', geometry: r.item.geometry }), { padding: 60 });
  if (r.bbox) {
    const [s, n, w, e] = r.bbox.map(Number);
    if (n - s > 0.002) { map.fitBounds([[w, s], [e, n]], { padding: 40, maxZoom: 15 }); }
    else map.flyTo({ center: r.coord, zoom: 15 });
  } else map.flyTo({ center: r.coord, zoom: 15 });
  searchMarker?.remove();
  searchMarker = new maplibregl.Marker({ color: '#d63b2f' }).setLngLat(r.coord).addTo(map);
  const pop = new maplibregl.Popup({ offset: 28 }).setHTML(`<div class="popup"><h4>${esc(r.name)}</h4><div class="btns"><button class="btn primary" data-act="nav">נווט לכאן</button><button class="btn" data-act="save">שמור אצלי</button><button class="btn" data-act="clr">הסר</button></div></div>`);
  searchMarker.setPopup(pop); pop.on('open', () => {
    const el = pop.getElement();
    el.querySelector('[data-act=nav]').onclick = () => { pop.remove(); startNav({ name: r.name, coord: r.coord }); };
    el.querySelector('[data-act=save]').onclick = async () => { pop.remove(); await saveItem({ id: uid(), kind: 'point', name: r.name, desc: r.sub || '', color: '#7d3cff', geometry: { type: 'Point', coordinates: r.coord } }); toast('נשמר בנקודות שלי'); };
    el.querySelector('[data-act=clr]').onclick = () => { searchMarker.remove(); searchMarker = null; };
  });
  searchMarker.togglePopup();
}

// ---------------------------------------------------------------- misc
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (navigator.storage?.persist) navigator.storage.persist();
startGps();
