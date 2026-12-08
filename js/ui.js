// Small UI helpers: bottom sheet, toast, safe HTML.
const $ = s => document.querySelector(s);
export { $ };

export const esc = s => String(s ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));

// Android back button: while any overlay (bottom sheet, reading page) is open, one extra history entry sits on top, and
// "back" closes the top overlay instead of leaving the app. Closing from the UI removes that entry again.
const overlays = [];
let guard = false, pendingBack = false;
export function overlayOpened(name, close) {
  if (overlays.some(o => o.name === name)) return;
  overlays.push({ name, close });
  if (!guard && !pendingBack) { history.pushState({ overlay: 1 }, ''); guard = true; }
}
export function overlayClosed(name) {
  const i = overlays.findIndex(o => o.name === name);
  if (i < 0) return;
  overlays.splice(i, 1);
  if (!overlays.length && guard) { guard = false; pendingBack = true; history.back(); }
}
window.addEventListener('popstate', () => {
  if (pendingBack) pendingBack = false; // our own history.back() finished
  else { guard = false; overlays[overlays.length - 1]?.close(); }
  if (overlays.length && !guard) { history.pushState({ overlay: 1 }, ''); guard = true; }
});

let current = null;
export function openSheet(name, title, html, onMount) {
  current = name;
  overlayOpened('sheet', closeSheet);
  $('#sheetTitle').textContent = title;
  $('#sheetBody').innerHTML = html;
  $('#sheet').classList.remove('hidden');
  document.querySelectorAll('.toolbar button[data-panel]').forEach(b => b.classList.toggle('on', b.dataset.panel === name));
  onMount?.($('#sheetBody'));
}
export function closeSheet() {
  current = null;
  overlayClosed('sheet');
  $('#sheet').classList.add('hidden');
  document.querySelectorAll('.toolbar button[data-panel]').forEach(b => b.classList.remove('on'));
}
export const sheetOpen = () => current;

let toastTimer;
export function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

export const COLORS = ['#7d3cff', '#d63b2f', '#1e88e5', '#2e7d32', '#ef6c00', '#212121'];
export function swatches(selected) {
  return `<div class="swatches">${COLORS.map(c => `<button type="button" class="swatch${c === selected ? ' sel' : ''}" data-color="${c}" style="background:${c}" aria-label="צבע"></button>`).join('')}</div>`;
}
export function bindSwatches(root, onPick) {
  root.querySelectorAll('.swatch').forEach(b => b.onclick = () => {
    root.querySelectorAll('.swatch').forEach(x => x.classList.remove('sel'));
    b.classList.add('sel'); onPick(b.dataset.color);
  });
}
