/* JunkSort phone app. Snap it. Price it. Sort it. Sell it or get rid of it. */
'use strict';

const APP_VERSION = '3.0.0-dev';
const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (n == null || isNaN(n) ? '—' : '$' + Math.round(Number(n)).toLocaleString());
const range = (a, b) => (a == null && b == null ? '—' : a != null && b != null && Math.round(a) !== Math.round(b) ? `${money(a)}–${money(b)}` : money(a != null ? a : b));
const pad = (n) => (n == null ? '—' : '#' + String(n).padStart(3, '0'));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
const DAY = 86400000;

let token = localStorage.getItem('js_token') || '';
let S = null;            // last /api/state
let current = null;      // item currently open (full)
let lastScanned = null;  // id of most recently scanned item
let camTarget = null;    // {itemId} when adding photos
let pending = [];        // outbox entries (for display)
let filter = 'active', query = '', sortBy = 'newest';
let selectMode = false; const selected = new Set();
let listingKey = null; // marketplace tab shown on the item page
let pollTimer = null;

const VERDICT = {
  green: { cls: 'v-green', icon: '🟢', label: 'WORTH SELLING' },
  yellow: { cls: 'v-yellow', icon: '🟡', label: 'BORDERLINE' },
  red: { cls: 'v-red', icon: '🔴', label: 'LOW VALUE' },
  blue: { cls: 'v-blue', icon: '🔵', label: 'NEEDS MORE RESEARCH' }
};
const CATS = [
  ['active', 'To deal with'], ['processing', 'Processing'], ['awaiting', 'Awaiting decision'], ['needs_info', 'Needs more photos'],
  ['bundle', 'Worth bundling'], ['sell', 'Selling'], ['listed', 'Listed'], ['overdue', '⏰ Price drop due'],
  ['donate', 'To donate'], ['trash', 'To trash'], ['kept', 'Kept'], ['donated', 'Donated'], ['discarded', 'Discarded'],
  ['sold', 'Sold'], ['archived', 'Archived'], ['all', 'Everything']
];
const CAT_LABEL = Object.fromEntries(CATS.concat([['researching', 'Processing'], ['in_bundle', 'In a lot'], ['ready', 'Selling'], ['keep', 'Kept']]));
const MKT = {
  ebay: { name: 'eBay', ships: true }, facebook: { name: 'Facebook Marketplace', ships: false }, vinted: { name: 'Vinted', ships: true },
  mercari: { name: 'Mercari', ships: true }, poshmark: { name: 'Poshmark', ships: true }, craigslist: { name: 'Craigslist', ships: false }, offerup: { name: 'OfferUp', ships: false }
};
const mktKey = (name) => { const n = String(name || '').toLowerCase(); return Object.keys(MKT).find((k) => n.includes(k === 'facebook' ? 'facebook' : k)) || null; };
const isDonate = (it) => it.status === 'trash' && it.trash_kind === 'donate';
// "Active" = still needs a decision or a physical action. Kept, sold, completed and archived items are done.
const isActive = (it) => !it.archived && it.cat !== 'in_bundle' && !['sold', 'keep'].includes(it.status) && !(it.status === 'trash' && it.done);
function inFilter(it, f) {
  switch (f) {
    case 'all': return it.cat !== 'in_bundle';
    case 'active': return isActive(it);
    case 'processing': return isActive(it) && it.status === 'new' && (['queued', 'running', 'budget', 'failed'].includes(it.research_state));
    case 'sell': return isActive(it) && it.status === 'ready';
    case 'overdue': return isOverdue(it);
    case 'donate': return isActive(it) && isDonate(it);
    case 'trash': return isActive(it) && it.status === 'trash' && !isDonate(it);
    case 'kept': return it.status === 'keep' && it.cat !== 'in_bundle';
    case 'donated': return isDonate(it) && it.done && it.cat !== 'in_bundle' && (!donYear || (it.donated_on || '').startsWith(donYear));
    case 'discarded': return it.status === 'trash' && !isDonate(it) && it.done && it.cat !== 'in_bundle';
    case 'sold': return it.cat === 'sold';
    case 'archived': return it.archived && it.status !== 'sold' && it.status !== 'keep' && !(it.status === 'trash' && it.done) && it.cat !== 'in_bundle';
    default: return isActive(it) && it.cat === f;
  }
}
let donYear = ''; // year filter for Donated
const MARKET_HOME = { ebay: 'https://www.ebay.com/mys/active', facebook: 'https://www.facebook.com/marketplace/you/selling', vinted: 'https://www.vinted.com/member/items', mercari: 'https://www.mercari.com/mypage/listings/', poshmark: 'https://poshmark.com/closet', craigslist: 'https://accounts.craigslist.org/login/home', offerup: 'https://offerup.com/' };
const SEALED = 'New — factory sealed';
const CONDITIONS = [SEALED, 'New — open box', 'Like new', 'Good', 'Fair', 'Poor', 'For parts'];
const ACTIVE_JOB = ['queued', 'submitted', 'finishing', 'blocked'];
// "Update price & listing" is running (research, then the listings that depend on it).
const updatingNow = (it) => ['queued', 'running'].includes(it.research_state) || (it.jobs || []).some((j) => ['research', 'listing'].includes(j.kind) && ['queued', 'submitted', 'finishing'].includes(j.state));
const MARKET_URLS = [
  [/facebook/i, 'https://www.facebook.com/marketplace/create/item'],
  [/ebay/i, 'https://www.ebay.com/sl/sell'],
  [/mercari/i, 'https://www.mercari.com/sell/'],
  [/poshmark/i, 'https://poshmark.com/create-listing'],
  [/vinted/i, 'https://www.vinted.com/items/new'],
  [/craigslist/i, 'https://post.craigslist.org/'],
  [/offerup/i, 'https://offerup.com/']
];

// ---------------- API ----------------
async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (token) headers.Authorization = 'Bearer ' + token;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(opts.json); }
  const r = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body });
  if (r.status === 401 && path !== '/api/login') { token = ''; localStorage.removeItem('js_token'); renderLogin(); throw new Error('Please unlock again'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Request failed (' + r.status + ')');
  return data;
}
const photoSrc = (id) => `/api/photo/${id}?t=${encodeURIComponent(token)}`;
const evSrc = (id) => `/api/evidence/${id}?t=${encodeURIComponent(token)}`;

// <research-url>
// eBay Product Research link. Matches the link the owner verified on his phone: 1095 days
// (eBay's 3-year maximum) ending at today's midnight PACIFIC time, which is how eBay's own
// dates are set even with tz=America/New_York. The start is computed by calendar date, so
// daylight-saving changes can't shift it by an hour.
function laParts(ms) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, s: +o.second };
}
function laMidnight(y, m, d) {
  let t = Date.UTC(y, m - 1, d, 8);
  for (let i = 0; i < 3; i++) {
    const p = laParts(t);
    t -= ((p.h * 60 + p.mi) * 60 + p.s) * 1000 + (Date.UTC(p.y, p.m - 1, p.d) - Date.UTC(y, m - 1, d));
  }
  return t;
}
function productResearchUrl(keywords, nowMs = Date.now()) {
  const p = laParts(nowMs);
  const end = laMidnight(p.y, p.m, p.d);
  const sd = new Date(Date.UTC(p.y, p.m - 1, p.d) - 1095 * 86400000);
  const start = laMidnight(sd.getUTCFullYear(), sd.getUTCMonth() + 1, sd.getUTCDate());
  const q = new URLSearchParams({
    marketplace: 'EBAY-US', keywords: String(keywords).trim(), dayRange: '1095', endDate: String(end), startDate: String(start),
    categoryId: '0', offset: '0', limit: '50', tabName: 'SOLD', tz: 'America/New_York'
  });
  return 'https://www.ebay.com/sh/research?' + q.toString();
}
// </research-url>

// ---------------- offline-safe photo outbox (IndexedDB) ----------------
const idb = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('junksort', 2);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains('outbox')) r.result.createObjectStore('outbox', { keyPath: 'photoId' });
      if (!r.result.objectStoreNames.contains('kv')) r.result.createObjectStore('kv');
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn, store = 'outbox') => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode); const st = t.objectStore(store);
      const out = fn(st);
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    put: (v) => tx('readwrite', (s) => s.put(v)),
    del: (k) => tx('readwrite', (s) => s.delete(k)),
    all: () => tx('readonly', (s) => s.getAll()),
    kvGet: (k) => tx('readonly', (s) => s.get(k), 'kv'),
    kvSet: (k, v) => tx('readwrite', (s) => s.put(v, k), 'kv')
  };
})();

let flushing = false, flushAgain = false;
async function flushOutbox() {
  if (flushing) { flushAgain = true; return; }
  if (!token) return;
  flushing = true;
  try {
    const items = (await idb.all()).sort((a, b) => a.ts - b.ts);
    pending = items;
    for (const e of items) {
      try {
        let r;
        if (e.type === 'release' || e.type === 'intent') {
          // Sent through the same queue, after the item's photos, so the server never
          // identifies a half-photographed item or applies Sell to the wrong item.
          r = await fetch(`/api/items/${e.itemId}/${e.type}`, {
            method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(e.type === 'intent' ? { sell: !!e.sell } : {})
          });
        } else {
          const q = new URLSearchParams();
          if (e.create) q.set('create', '1');
          if (e.purpose) q.set('purpose', e.purpose);
          if (e.batch) q.set('batch', '1');
          if (e.sell) q.set('sell', '1');
          if (e.gen) q.set('gen', String(e.gen));
          r = await fetch(`/api/items/${e.itemId}/photos/${e.photoId}?${q}`, {
            method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' }, body: e.blob
          });
        }
        if (r.status === 401) { renderLogin(); return; }
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          // Permanently invalid (item deleted, photo from before a reset, refused): drop it.
          if ([404, 410, 413, 507].includes(r.status)) {
            if (r.status === 507 || r.status === 413) toast(data.error || 'Upload refused');
            await idb.del(e.photoId);
            continue;
          }
          if (r.status === 409) break; // reset in progress: try again later, keep the order
          continue;
        }
        await idb.del(e.photoId);
        if (current && current.id === e.itemId && data.item) current = data.item;
      } catch (err) { break; } // offline: try again later
    }
    pending = await idb.all();
  } finally {
    flushing = false;
  }
  if (flushAgain) { flushAgain = false; return flushOutbox(); }
  await refresh();
}
window.addEventListener('online', flushOutbox);

// ---------------- camera & compression ----------------
async function compress(file) {
  const MAX = 2000;
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { bmp = await createImageBitmap(file); }
  const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  return new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', 0.82));
}

// Research screenshots keep more detail than item photos so small price text stays readable:
// up to 2048 px (OpenAI's own "high" detail limit, so nothing is lost twice) at JPEG quality 0.92.
async function compressEvidence(file) {
  const MAX = 2048;
  const bmp = await createImageBitmap(file);
  const tall = bmp.height / Math.max(1, bmp.width) > 3;
  const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  const blob = await new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', 0.92));
  return { blob, tall, w, h };
}

// ---------------- batch camera (stays open: shoot item after item) ----------------
let cam = null;
async function openBatchCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return openCamera(null, false);
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } } });
  } catch (e) {
    toast('Camera not available here, opening the phone camera instead');
    return openCamera(null, false);
  }
  const el = document.createElement('div');
  el.className = 'cam';
  el.innerHTML = `<video playsinline autoplay muted></video><div class="flash"></div>
    <div class="camtop"><span id="camCount">Ready</span><button class="camclose" data-act="camclose">Done</button></div>
    <div class="cambar">
      <button class="camsame" data-act="camsame" disabled>+ Add<br>photo</button>
      <div class="shutwrap"><button class="shutter" data-act="shutter" aria-label="New item"></button><div class="shutlabel">New item</div></div>
      <button class="camsell" data-act="camsell" disabled aria-pressed="false">💵 Sell</button>
    </div>`;
  document.body.appendChild(el);
  const video = el.querySelector('video');
  video.srcObject = stream;
  const track = stream.getVideoTracks()[0];
  let imageCapture = null;
  try { if (window.ImageCapture) imageCapture = new ImageCapture(track); } catch (e) { imageCapture = null; }
  cam = { el, stream, video, imageCapture, count: 0, lastItem: null, lastPhotos: 0, sell: false, busy: false };
  document.addEventListener('visibilitychange', camHidden);
}

// The item being photographed is "released" (identified with all its photos) when the next
// item starts, Done is tapped, the camera closes or the app goes to the background.
async function camRelease() {
  if (!cam || !cam.lastItem) return;
  await idb.put({ photoId: 'release-' + cam.lastItem, type: 'release', itemId: cam.lastItem, ts: Date.now() });
}
function camHidden() { if (document.visibilityState === 'hidden' && cam && cam.lastItem) camRelease().then(flushOutbox); }

function camUpdate(msg) {
  if (!cam) return;
  cam.el.querySelector('#camCount').textContent = msg || (cam.lastItem
    ? `Item ${cam.count} · ${cam.lastPhotos} photo${cam.lastPhotos === 1 ? '' : 's'}${cam.sell ? ' · SELL' : ''}`
    : 'Ready');
  const sb = cam.el.querySelector('.camsell');
  sb.disabled = !cam.lastItem;
  sb.classList.toggle('on', !!cam.sell);
  sb.setAttribute('aria-pressed', cam.sell ? 'true' : 'false');
  cam.el.querySelector('.camsame').disabled = !cam.lastItem;
}

// Taps are queued, never ignored: a quick second tap while the previous photo is still being
// saved is processed right after it, in order.
function camShot(same) {
  if (!cam) return;
  const f = cam.el.querySelector('.flash'); f.classList.add('on'); setTimeout(() => f.classList.remove('on'), 120);
  const c = cam;
  if (!same) { c.sell = false; const sb = c.el.querySelector('.camsell'); sb.classList.remove('on'); sb.setAttribute('aria-pressed', 'false'); } // Sell never carries over, shown at once
  c.chain = (c.chain || Promise.resolve()).then(() => (cam === c ? camShotNow(same) : null));
  return c.chain;
}

async function camShotNow(same) {
  if (!cam) return;
  cam.busy = true;
  try {
    let blob = null;
    if (cam.imageCapture) blob = await cam.imageCapture.takePhoto().catch(() => null);
    if (!blob) {
      const v = cam.video, c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
      blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
    }
    const small = await compress(blob);
    const newItem = !(same && cam.lastItem);
    if (newItem) {
      await camRelease();          // finish the previous item first
      cam.sell = false;            // the Sell toggle never carries over to the next item
    }
    const itemId = newItem ? uuid() : cam.lastItem;
    await idb.put({ photoId: uuid(), itemId, create: newItem, batch: true, gen: S && S.gen, blob: small, ts: Date.now() });
    if (newItem) { cam.count++; cam.lastItem = itemId; cam.lastPhotos = 1; lastScanned = itemId; } else cam.lastPhotos++;
    cam.el.querySelector('.camthumb') && (cam.el.querySelector('.camthumb').style.backgroundImage = `url(${URL.createObjectURL(small)})`);
    camUpdate();
    pending = await idb.all();
    flushOutbox();
  } catch (e) { toast('Photo failed: ' + e.message); }
  cam.busy = false;
}

// Sell applies to the item currently being photographed only; tapping again undoes it.
// The latest choice is queued after the item's photos (one queue entry per item, replaced on each tap).
async function camToggleSell() {
  if (!cam) return;
  await cam.chain;
  if (!cam || !cam.lastItem) return;
  cam.sell = !cam.sell;
  camUpdate();
  await idb.put({ photoId: 'intent-' + cam.lastItem, type: 'intent', itemId: cam.lastItem, sell: cam.sell, ts: Date.now() });
  flushOutbox();
}

async function closeBatchCamera() {
  if (!cam) return;
  await cam.chain;
  await camRelease();
  document.removeEventListener('visibilitychange', camHidden);
  cam.stream.getTracks().forEach((t) => t.stop());
  cam.el.remove();
  const n = cam.count; cam = null;
  if (n) toast(`${n} item${n === 1 ? '' : 's'} saved. They are being identified in the background.`);
  pending = await idb.all();
  flushOutbox();
  render();
}

function openCamera(itemId = null, gallery = false, purpose = null) {
  camTarget = itemId ? { itemId, purpose } : null;
  const inp = gallery ? $('#galInput') : $('#camInput');
  inp.value = '';
  inp.click();
}

async function handleFiles(files) {
  if (!files || !files.length) return;
  const target = camTarget; camTarget = null;
  // 3.0: photos picked together are one item (several angles of the same thing).
  // For "Add photos" they all attach to the item being viewed.
  const newId = target ? null : uuid();
  const many = !target && files.length > 1;
  let i = 0;
  for (const f of files) {
    const blob = await compress(f);
    const itemId = target ? target.itemId : newId;
    await idb.put({ photoId: uuid(), itemId, create: !target && i === 0, batch: many || undefined, purpose: target ? target.purpose : null, gen: S && S.gen, blob, ts: Date.now() + i });
    i++;
  }
  if (many) await idb.put({ photoId: 'release-' + newId, type: 'release', itemId: newId, ts: Date.now() + i });
  if (!target) lastScanned = newId;
  toast(target ? 'Photo added' : many ? `1 item with ${files.length} photos saved. Identifying…` : 'Saved. Identifying…');
  pending = await idb.all();
  render();
  flushOutbox();
}
$('#camInput').addEventListener('change', (e) => handleFiles([...e.target.files]));
$('#galInput').addEventListener('change', (e) => handleFiles([...e.target.files]));
$('#evInput').addEventListener('change', (e) => addEvidence([...e.target.files]));

// ---------------- helpers ----------------
function toast(msg, ms = 2600, retry) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  t.classList.toggle('err', !!retry);
  if (retry) { const b = document.createElement('button'); b.className = 'toastbtn'; b.textContent = 'Retry'; b.onclick = (e) => { e.stopPropagation(); t.hidden = true; retry(); }; t.appendChild(b); }
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), retry ? Math.max(ms, 8000) : ms);
}
function sheet(html) {
  const s = $('#sheet');
  if (!html) { s.hidden = true; s.innerHTML = ''; return; }
  s.innerHTML = `<div class="box">${html}</div>`; s.hidden = false;
}
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') sheet(null); });

function researchLine(it) {
  if (it.research_state === 'running') return '<span class="spin">⏳</span> ' + (it.identified ? 'Researching prices online…' : 'Identifying…');
  if (it.research_state === 'queued') return '<span class="spin">⏳</span> In research queue…';
  if (it.research_state === 'budget') return '⏸ Waiting: monthly AI budget reached';
  if (it.research_state === 'failed') return '⚠️ ' + esc(it.research_error || 'Research failed');
  if (it.research_state === 'none') return 'Not researched yet';
  return '';
}

function verdictBadge(v, small) {
  if (!v || !VERDICT[v]) return '';
  const x = VERDICT[v];
  return small ? `<span class="badge ${x.cls}">${x.icon} ${x.label}</span>` : `<div class="verdict ${x.cls}">${x.icon} ${x.label}</div>`;
}

function dropPlan(it) {
  // Suggested price-reduction schedule for listed/ready items.
  const s = S && S.settings;
  if (!s || !s.priceDrops) return null;
  const start = it.listed_at;
  const base = it.ask_price || it.price;
  if (!start || !base) return null;
  const valuable = (base >= 100) || (it.collectible && it.collectible !== 'none');
  const every = s.dropEveryDays * (valuable ? 2 : 1);
  const giveUp = s.giveUpDays * (valuable ? 2 : 1);
  const days = Math.floor((Date.now() - start) / DAY);
  const steps = [];
  for (let d = 0, k = 0; d < giveUp; d += every, k++) {
    steps.push({ day: d, price: Math.max(1, Math.round(base * (1 - (s.dropPercent / 100) * k))) });
  }
  steps.push({ day: giveUp, price: null });
  let now = steps[0];
  for (const st of steps) if (days >= st.day) now = st;
  return { steps, days, now, overdue: now.day > 0 };
}

function isOverdue(it) {
  if (it.cat !== 'listed') return false;
  const p = dropPlan(it);
  return !!(p && p.overdue && (p.now.price == null || p.now.price < (it.ask_price || it.price)));
}

// ---------------- rendering ----------------
function setTab(tab) {
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
}

// Redrawing the same screen (after a save or a background update) never moves it: the scroll
// position and which sections are open or closed are put back exactly. Only switching screens
// (a tap on a link or tab) starts at the top.
let lastRoute = null;
function viewState() {
  const open = new Set(), closed = new Set();
  view.querySelectorAll('details[data-k]').forEach((d) => (d.open ? open : closed).add(d.dataset.k));
  return { y: window.scrollY, open, closed };
}
function restoreView(st) {
  if (st) {
    view.querySelectorAll('details[data-k]').forEach((d) => {
      if (st.open.has(d.dataset.k)) d.open = true; else if (st.closed.has(d.dataset.k)) d.open = false;
    });
    // Keep the page tall enough to return to the same spot while images load.
    view.style.minHeight = (st.y + window.innerHeight) + 'px';
    window.scrollTo(0, st.y);
    clearTimeout(restoreView._t); restoreView._t = setTimeout(() => { view.style.minHeight = ''; }, 1500);
  }
  markBusyButtons();
}
function render() {
  takeEbayHash(); // eBay quick check results coming back from the Chrome bookmark
  if (!token) return renderLogin();
  if (Object.keys(qcRead()).length && !qcBusy) flushEbay();
  $('#tabs').hidden = false;
  const h = location.hash || '#/scan';
  const st = h === lastRoute ? viewState() : null;
  lastRoute = h;
  const m = h.match(/^#\/item\/(.+)$/);
  if (!m) reviewMode = false;
  let r;
  if (m) r = renderItem(m[1]);
  else if (h.startsWith('#/items')) r = renderItems();
  else if (h.startsWith('#/print')) r = renderPrint();
  else if (h.startsWith('#/progress')) r = renderProgress();
  else if (h.startsWith('#/settings')) r = renderSettings();
  else r = renderScan();
  if (r && typeof r.then === 'function') return r.then(() => restoreView(st));
  restoreView(st);
}
window.addEventListener('hashchange', () => { current = null; lastRoute = null; render(); window.scrollTo(0, 0); });

// ---- button feedback: every press shows at once, and the same action can't be sent twice ----
const inflight = new Set();
const BUSY_LABEL = {
  decide: 'Saving…', tkpick: 'Saving…', savename: 'Saving…', savenotes: 'Saving…', savelisting: 'Saving…', savesold: 'Saving…',
  setstatus: 'Saving…', dropped: 'Saving…', listedon: 'Saving…', unlisted: 'Saving…', choosemkt: 'Switching…', archive: 'Saving…',
  undone: 'Saving…', undosale: 'Saving…', toggletest: 'Saving…', run: 'Starting…', genlisting: 'Starting…', researchfirst: 'Starting…',
  itemphotos: 'Saving photos…', exportgo: 'Saving photos…', exportnew: 'Saving photos…', exportyes: 'Saving…',
  sharephotos: 'Preparing…', donego: 'Saving…', markdiscarded: 'Saving…', bulk: 'Working…', bulkdecidego: 'Working…',
  bulkdeletego: 'Deleting…', deletego: 'Deleting…', lotfromsuggest: 'Making lot…', makelot: 'Making lot…', lotadd: 'Saving…',
  lotremove: 'Saving…', lotsplit: 'Splitting…', mainphoto: 'Saving…', move: 'Saving…', delphoto: 'Deleting…', savesettings: 'Saving…',
  backup: 'Preparing…', decideforce: 'Saving…'
};
const busyKey = (el) => [el.dataset.act, el.dataset.id || (current && current.id) || '', el.dataset.st || el.dataset.kind || el.dataset.k || el.dataset.c || el.dataset.w || el.dataset.how || ''].join('|');
function setBusy(el, on) {
  if (!el || el.tagName !== 'BUTTON') return;
  if (on) {
    if (!el.classList.contains('busy')) { el.dataset.label = el.innerHTML; const l = BUSY_LABEL[el.dataset.act]; if (l && !el.classList.contains('chip')) el.innerHTML = `<span class="spin">⏳</span> ${l}`; }
    el.classList.add('busy'); el.setAttribute('aria-busy', 'true');
  } else if (el.classList.contains('busy')) {
    el.classList.remove('busy'); el.removeAttribute('aria-busy');
    if (el.dataset.label != null) { el.innerHTML = el.dataset.label; delete el.dataset.label; }
  }
}
// After a redraw, buttons for actions still in progress stay marked as busy.
function markBusyButtons() {
  if (!inflight.size) return;
  document.querySelectorAll('button[data-act]').forEach((b) => { if (inflight.has(busyKey(b))) setBusy(b, true); });
}

// ---- "Update price & listing": watched until it finishes, even if you leave the item ----
const watching = new Map(); // id -> {num, since}
async function checkWatched() {
  for (const [id, w] of watching) {
    let it;
    try { it = await api('/api/items/' + id); } catch (e) { if (/not found/i.test(e.message)) watching.delete(id); continue; }
    if (current && current.id === id) current = it;
    const jobs = (it.jobs || []).filter((j) => (j.updated_at || j.created_at) >= w.since - 1000 && ['research', 'listing'].includes(j.kind));
    if (updatingNow(it)) continue;
    watching.delete(id);
    if (!jobs.length) continue; // nothing needed doing
    const failed = jobs.some((j) => j.state === 'failed') || it.research_state === 'failed';
    const blocked = jobs.some((j) => j.state === 'blocked');
    if (blocked) toast(`⏸ ${pad(it.num)}: waiting for AI budget. Nothing was charged`, 5000);
    else if (failed) toast(`${pad(it.num)}: the update didn't finish. Open it and tap Update again`, 6000);
    else toast(`✓ ${pad(it.num)} ${it.title}: price & listing updated`, 5000);
  }
}

function renderLogin() {
  $('#tabs').hidden = true;
  view.innerHTML = `
    <h1>JunkSort</h1>
    <p class="muted">Enter your private passcode (the APP_PASSCODE you set in Cloudflare). You only need to do this once on this phone.</p>
    <form id="loginForm" class="stack">
      <input id="pass" type="password" autocomplete="current-password" placeholder="Passcode">
      <button class="primary full" type="submit">Unlock</button>
      <div id="loginErr" class="muted"></div>
    </form>`;
  $('#loginForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/login', { method: 'POST', json: { passcode: $('#pass').value } });
      token = r.token; localStorage.setItem('js_token', token);
      await refresh(); render(); flushOutbox();
    } catch (err) { $('#loginErr').textContent = err.message; }
  };
}

function banners() {
  if (!S) return '';
  let out = '';
  if ((S.schema_version || 1) < 3) out += `<div class="banner bad">JunkSort is being updated. Close the app and reopen it in a few minutes.</div>`;
  if (S.reset_state) out += `<div class="banner bad">An inventory reset didn't finish. <button class="chip" data-act="resetcontinue">Finish reset</button></div>`;
  if (!S.ai_ready) out += `<div class="banner bad">AI is not connected yet: the OPENAI_API_KEY secret is missing in Cloudflare. Photos still save.</div>`;
  const b = S.budget;
  if (b && b.remaining <= 0.05) out += `<div class="banner bad">Monthly AI budget used up (${money(b.spent)} of ${money(b.limit)}). Items still save and will be researched next month or if you raise the limit in Settings.</div>`;
  else if (b && b.warn) out += `<div class="banner warn">Heads up: ${money(b.spent + b.reserved)} of your ${money(b.limit)} AI budget used this month.</div>`;
  if (S.settings.testMode) out += `<div class="banner info"><span class="badge test">TEST MODE</span> New scans are marked as test items.</div>`;
  const used = S.storage ? S.storage.bytes / (S.storage.limitGB * 1024 ** 3) : 0;
  if (used > 0.8) out += `<div class="banner warn">Photo storage ${Math.round(used * 100)}% of the ${S.storage.limitGB} GB safety limit.</div>`;
  return out;
}

function rowHTML(it) {
  const img = it.photo ? `<img loading="lazy" src="${photoSrc(it.photo)}" alt="">` : `<div class="ph">${it.kind === 'bundle' ? '📦' : '📷'}</div>`;
  const st = it.status === 'trash' ? (isDonate(it) ? (it.done ? 'Donated' : 'To donate') : (it.done ? 'Discarded' : 'To trash'))
    : it.status === 'keep' ? 'Kept' : (CAT_LABEL[it.cat] || '');
  let line = researchLine(it) || esc(st);
  if (it.kind === 'bundle') line = `📦 Lot of ${(it.members || []).length} · ${line}`;
  if (it.listed_on && it.listed_on.length && it.status === 'listed') line += ' · on ' + it.listed_on.map((k) => (MKT[k] || {}).name || k).join(', ');
  const sel = selectMode ? `<span class="selbox${selected.has(it.id) ? ' on' : ''}">${selected.has(it.id) ? '✓' : ''}</span>` : '';
  const attrs = selectMode ? `href="#" data-act="toggleselect" data-id="${it.id}"` : `href="#/item/${it.id}"`;
  return `<a class="li${selectMode && selected.has(it.id) ? ' picked' : ''}" ${attrs}>${sel}${img}<div class="t"><b><span class="num">${pad(it.num)}</span> ${esc(it.title)}</b>
    <div class="muted small">${line} ${it.is_test ? '<span class="badge test">TEST</span>' : ''} ${isOverdue(it) ? '<span class="badge v-yellow">⏰ price drop due</span>' : ''}${it.done ? ' ✅ done' : ''}</div></div>
    <div class="p">${it.status === 'sold' ? money(it.sold_price) : (it.low != null || it.high != null ? range(it.low, it.high) : '')}${it.status !== 'sold' && it.ev ? `<div class="small" title="Value from eBay sold evidence">📈 ${it.ev.sales} sold${it.ev.deleted || it.ev.cond_changed ? ' ⚠️' : ''}</div>` : ''}<div>${it.verdict && VERDICT[it.verdict] ? VERDICT[it.verdict].icon : ''}</div></div></a>`;
}

function pendingRows() {
  const groups = {};
  for (const p of pending) if (p.create) groups[p.itemId] = (groups[p.itemId] || 0) + 1;
  return Object.keys(groups).filter((id) => !(S && S.items.some((i) => i.id === id)))
    .map(() => `<div class="li"><div class="ph">⬆️</div><div class="t"><b>New item</b><div class="muted small">Saved on phone, uploading… ${navigator.onLine ? '' : '(offline — will upload when back online)'}</div></div></div>`).join('');
}

function queueCounts() {
  const c = { identifying: 0, researching: 0, review: 0, needs: 0, failed: 0, budget: 0 };
  for (const it of (S ? S.items : [])) {
    if (!isActive(it) || it.kind === 'bundle' && it.status !== 'new') continue;
    if (['queued', 'running'].includes(it.research_state)) it.identified ? c.researching++ : c.identifying++;
    else if (it.research_state === 'budget') c.budget++;
    else if (it.research_state === 'failed' && it.status === 'new') c.failed++;
    else if (it.status === 'new' && it.cat === 'needs_info') c.needs++;
    else if (it.status === 'new' && (it.cat === 'awaiting' || it.cat === 'bundle')) c.review++;
  }
  return c;
}

function sellingPhotosToExport() {
  let n = 0;
  for (const it of (S ? S.items : [])) if (isActive(it) && ['new', 'ready', 'listed'].includes(it.status) && !it.bundle_id && (it.identified || it.kind === 'bundle')) n += it.unexported || 0;
  return n;
}

const SELL_MODE = { ebay: 'eBay', facebook: 'Facebook', both: 'Both' };
const sellModeOf = (it) => (it && it.sell_mode) || (S && S.settings && S.settings.sellMode) || 'ebay';

// ---------------- Home (2.4): two photo buttons, "Sell on", Ready to Review, the four piles ----------------
function renderScan() {
  setTab('scan');
  const items = S ? S.items : [];
  const q = queueCounts();
  const up = new Set(pending.filter((p) => p.create).map((p) => p.itemId)).size;
  const n = (f) => items.filter((i) => inFilter(i, f)).length;
  const mode = (S && S.settings.sellMode) || 'ebay';
  const exp = sellingPhotosToExport();
  const st = (k, label, f) => (k ? `<a class="chip qchip" href="#/items" data-act="gofilter" data-f="${f}"><b>${k}</b> ${label}</a>` : '');
  const tile = (f, ic, label) => `<a class="tile" href="#/items" data-act="gofilter" data-f="${f}"><span class="ic">${ic}</span><b>${n(f)}</b><span>${label}</span></a>`;
  view.innerHTML = `
    ${banners()}
    <div class="homebtns">
      <button class="homebtn" data-act="scan"><span class="big">📷</span>Take Photo</button>
      <button class="homebtn" data-act="gallery"><span class="big">🖼️</span>From Gallery</button>
    </div>
    <button class="primary full reviewbtn" data-act="review"${q.review ? '' : ' disabled'}>▶ Ready to Review (${q.review})</button>
    <div class="tiles">${tile('sell', '💵', 'Sell')}${tile('kept', '🏠', 'Keep')}${tile('donate', '🎁', 'Donate')}${tile('trash', '🗑️', 'Trash')}</div>
    ${up || q.identifying || q.researching || q.needs || q.failed || q.budget ? `<div class="chips">
      ${up ? `<span class="chip qchip"><b>${up}</b> uploading</span>` : ''}${st(q.identifying, 'identifying', 'processing')}${st(q.researching, 'researching', 'processing')}
      ${st(q.needs, 'need photos', 'needs_info')}${st(q.failed, 'failed: retry', 'processing')}${st(q.budget, 'waiting for budget', 'processing')}</div>` : ''}
    <div class="row scanlinks"><a class="btn" href="#/progress">📈 Progress</a><button data-act="exportnew"${exp ? '' : ' disabled'}>📁 ${exp ? `Save ${exp} photo${exp === 1 ? '' : 's'}` : 'Photos saved'}</button></div>
    ${!items.length && !pending.length ? '<p class="muted">Take one or more photos of an item. JunkSort saves them to Pictures/Selling, identifies the item and writes eBay and Facebook listings on request. Then sort it.</p>' : ''}`;
}

// ---------------- Ready to Review: one item after another, oldest first ----------------
let reviewMode = false;
const reviewSkip = new Set();
function reviewQueue() {
  return (S ? S.items : []).filter((it) => isActive(it) && it.status === 'new' && (it.cat === 'awaiting' || it.cat === 'bundle')
    && !['queued', 'running', 'budget', 'failed'].includes(it.research_state) && !reviewSkip.has(it.id))
    .sort((a, b) => a.created_at - b.created_at);
}
function nextReview() {
  const next = reviewQueue()[0];
  if (!next) { reviewMode = false; reviewSkip.clear(); toast('Nothing left to review', 3000); location.hash = '#/scan'; return; }
  reviewMode = true; current = null; location.hash = '#/item/' + next.id;
}

function latestCard(it) {
  return `<div class="card">
    <a class="row" style="align-items:center;text-decoration:none;color:inherit" href="#/item/${it.id}">
      ${it.photo ? `<img src="${photoSrc(it.photo)}" style="flex:none;width:84px;height:84px;object-fit:cover;border-radius:12px" alt="">` : ''}
      <div><div class="num">${pad(it.num)} ${it.is_test ? '<span class="badge test">TEST</span>' : ''}</div><div class="big-title">${esc(it.title)}</div>
      <div class="muted small">${researchLine(it) || summaryLine(it)}</div></div>
    </a>
    ${decideButtons(it)}
  </div>`;
}

// One short line: value, where to sell, verdict. Details live further down, collapsed.
function summaryLine(it) {
  if (it.low == null && it.high == null) return it.verdict && VERDICT[it.verdict] ? `${VERDICT[it.verdict].icon} ${VERDICT[it.verdict].label}` : '';
  return `${it.verdict && VERDICT[it.verdict] ? VERDICT[it.verdict].icon + ' ' : ''}${range(it.low, it.high)}${it.platform ? ' · ' + esc(shortPlatform(it.platform).replace('FACEBOOK', 'Facebook').replace('EBAY', 'eBay')) : ''}${it.net != null ? ` · ~${money(it.net)} to you (est.)` : ''}`;
}

function decideButtons(it) {
  if (it.bundle_id) {
    return `<div class="banner info">📦 This item is part of a lot${it.bundle ? ` (${pad(it.bundle.num)})` : ''}. Decide from the lot's page so nothing is sold or counted twice.
      ${it.bundle ? `<a class="btn full" style="margin-top:8px" href="#/item/${it.bundle.id}">Open the lot</a>` : ''}</div>`;
  }
  const on = (x) => (x ? ' on' : '');
  const don = isDonate(it), tr = it.status === 'trash' && !don;
  return `<div class="grid4">
    <button class="d-sell${on(['ready', 'listed', 'sold'].includes(it.status))}" data-act="decide" data-st="ready" data-id="${it.id}"><span class="ic">💵</span>SELL</button>
    <button class="d-keep${on(it.status === 'keep')}" data-act="decide" data-st="keep" data-id="${it.id}"><span class="ic">🏠</span>KEEP</button>
    <button class="d-donate${on(don)}" data-act="decide" data-st="donate" data-id="${it.id}"><span class="ic">🎁</span>DONATE</button>
    <button class="d-trash${on(tr)}" data-act="decide" data-st="trash" data-id="${it.id}"><span class="ic">🗑️</span>TRASH</button>
  </div>`;
}

function itemValue(it) { return it.status === 'sold' ? (it.sold_price || 0) : (it.price ?? it.high ?? it.low ?? 0); }

function filteredItems() {
  const q = query.trim().toLowerCase().replace(/^#/, '');
  const list = (S ? S.items : []).filter((it) => {
    if (!inFilter(it, filter)) return false;
    if (!q) return true;
    if (/^\d+$/.test(q) && it.num === parseInt(q, 10)) return true;
    return [it.title, pad(it.num), it.model, it.location, it.platform, it.category].filter(Boolean).join(' ').toLowerCase().includes(q);
  });
  const by = {
    newest: (a, b) => b.created_at - a.created_at, oldest: (a, b) => a.created_at - b.created_at,
    number: (a, b) => a.num - b.num, high: (a, b) => itemValue(b) - itemValue(a), low: (a, b) => itemValue(a) - itemValue(b)
  }[sortBy] || ((a, b) => b.num - a.num);
  return list.sort(by);
}

function renderItems() {
  setTab('items');
  const items = S ? S.items : [];
  const counts = {};
  for (const [k] of CATS) counts[k] = items.filter((it) => inFilter(it, k)).length;
  const shown = filteredItems();
  const years = [...new Set(items.filter((it) => isDonate(it) && it.done && it.donated_on).map((it) => it.donated_on.slice(0, 4)))].sort().reverse();
  view.innerHTML = `
    <div class="row" style="align-items:center"><h1 style="flex:1">My Items</h1><a class="smallbtn btn" href="#/progress" style="flex:none">📈 Progress</a></div>
    <input id="q" type="search" placeholder="Search name, model or #number" value="${esc(query)}">
    <div class="chips hscroll">${CATS.filter(([k]) => k === 'active' || k === filter || counts[k]).map(([k, l]) => `<button class="chip${filter === k ? ' on' : ''}" data-act="filter" data-f="${k}">${l} ${counts[k] || 0}</button>`).join('')}</div>
    ${filter === 'donated' && years.length ? `<div class="chips">${['', ...years].map((y) => `<button class="chip${donYear === y ? ' on' : ''}" data-act="donyear" data-y="${y}">${y || 'All years'}</button>`).join('')}</div>` : ''}
    <div class="row toolbar">
      <select id="sortSel" aria-label="Sort">
        ${[['newest', 'Newest first'], ['oldest', 'Oldest first'], ['number', 'Item number'], ['high', 'Highest value'], ['low', 'Lowest value']].map(([k, l]) => `<option value="${k}"${sortBy === k ? ' selected' : ''}>${l}</option>`).join('')}
      </select>
      <button class="smallbtn" data-act="selectmode">${selectMode ? 'Cancel' : 'Select'}</button>
      <button class="smallbtn" data-act="listmenu">⋯</button>
    </div>
    ${selectMode ? `<div class="row" style="margin:6px 0"><button class="smallbtn" data-act="selectall">Select all ${shown.length}</button><button class="smallbtn" data-act="selectnone">Clear</button></div>` : ''}
    <div class="list">${shown.map(rowHTML).join('') || '<p class="muted">Nothing here.</p>'}</div>
    ${selectMode ? bulkBar() : ''}`;
  const qi = $('#q');
  qi.oninput = () => { query = qi.value; const pos = qi.selectionStart; renderItems(); const n = $('#q'); n.focus(); n.setSelectionRange(pos, pos); };
  $('#sortSel').onchange = (e) => { sortBy = e.target.value; renderItems(); };
}

function bulkBar() {
  const n = selected.size, dis = n ? '' : 'disabled';
  return `<div class="bulkbar"><div class="muted small">${n} selected</div><div class="bulkbtns">
    <button data-act="bulkdecide" data-st="ready" ${dis}>💵 Sell</button>
    <button data-act="bulkdecide" data-st="keep" ${dis}>🏠 Keep</button>
    <button data-act="bulkdecide" data-st="donate" ${dis}>🎁 Donate</button>
    <button data-act="bulkdecide" data-st="trash" ${dis}>🗑️ Trash</button>
    <button data-act="bulkdone" ${dis}>✅ Donated / discarded</button>
    <button data-act="makelot" ${n >= 2 ? '' : 'disabled'}>📦 Make lot</button>
    <button data-act="exportsel" ${dis}>📁 Photos</button>
    <button data-act="bulk" data-a="archive" ${dis}>🗄️ Archive</button>
    <button data-act="bulk" data-a="restore" ${dis}>↩️ Restore</button>
    <button data-act="bulkdelete" ${dis} style="color:var(--red)">Delete</button>
  </div></div>`;
}

// One line for verified Product Research evidence (the owner's own screenshots), when there is any.
function evidenceOneLine(it) {
  if (it.source === 'ebay_evidence' && it.ev) return `<div class="small evline">✓ Verified eBay evidence (your Product Research screenshots): <b>${it.ev.low === it.ev.high ? money2c(it.ev.low) : money2c(it.ev.low) + '–' + money2c(it.ev.high)}</b> · ${it.ev.sales} sale${it.ev.sales === 1 ? '' : 's'} <span class="muted">(item price)</span></div>`;
  const r = latestResult(it);
  if (r && r.result.level !== 'none') { const o = r.result.observed; return `<div class="small evline">✓ Verified eBay evidence (your Product Research screenshots): <b>${range(o.low, o.high)}</b> · ${o.exact_sales} sale${o.exact_sales === 1 ? '' : 's'} <span class="muted">(item price)</span></div>`; }
  return '';
}
// Shown just above the four sort buttons, so an unchecked or uncertain eBay result is obvious before sorting.
function qcStatusLine(it, mode) {
  if (mode === 'facebook' || it.kind === 'bundle' || it.bundle_id) return '';
  const done = (it.ebay_checks || []).find((c) => c.state === 'done');
  if (!done) return `<div class="qcout small qc-none">eBay: not checked yet</div>`;
  const o = QC_OUT[done.outcome] || QC_OUT.uncertain, top = (done.results || [])[0];
  return `<div class="qcout small qc-${esc(done.outcome)}">eBay: ${o[0]} ${o[1]}${top ? ` · highest displayed ${money2c(top.tot)}` : ''}</div>`;
}
function fbLink(it) {
  const q = (it.user_title || (it.ai_id && it.ai_id.short_name) || it.title || '').replace(/["“”]/g, '').trim();
  return `<div class="card fb"><a class="btn full" href="https://www.facebook.com/marketplace/search/?query=${encodeURIComponent(q)}" target="_blank" rel="noopener">🔎 Look on Facebook Marketplace</a>
    <div class="muted small">Manual research: you look; JunkSort saves nothing and shows no Facebook prices.</div></div>`;
}

async function renderItem(id) {
  setTab('items');
  if (!current || current.id !== id) {
    view.innerHTML = '<p class="muted">Loading…</p>';
    try { current = await api('/api/items/' + id); } catch (e) { view.innerHTML = `<p>${esc(e.message)}</p><a href="#/items">Back</a>`; return; }
    listingKey = null;
  }
  const it = current;
  const idr = it.ai_id || {}, val = it.ai_val;
  const mo = it.main_option;
  const photos = it.photo_list || [];
  const plan = dropPlan(it);
  const needs = (idr.needs_photos || []);
  const lot = it.kind === 'bundle';
  const selling = ['ready', 'listed', 'sold'].includes(it.status);
  const decidedOther = ['keep', 'trash'].includes(it.status);
  const showListings = selling && !it.bundle_id;
  const canWork = it.has_function !== false;
  const net = mo ? mo.net : it.net;
  const where = it.platform || (mo && mo.platform);
  const mode = sellModeOf(it);
  const left = reviewMode ? reviewQueue().filter((x) => x.id !== it.id).length : 0;

  view.innerHTML = `
    <div class="row" style="align-items:center">${reviewMode
      ? `<a href="#/scan" class="linkbtn" style="flex:none">‹ Home</a><div class="muted small" style="flex:1;text-align:center">Reviewing · ${left} more</div><button class="linkbtn" style="flex:none" data-act="skip">Skip ›</button>`
      : `<a href="#/items" class="linkbtn" style="flex:none">‹ Back</a>`}
      <div class="right num" style="flex:none">${pad(it.num)} ${it.is_test ? '<span class="badge test">TEST</span>' : ''} ${it.archived ? '<span class="badge">ARCHIVED</span>' : ''}</div></div>

    <div class="idhead">
      ${photos.length ? `<img class="hero compact" src="${photoSrc(photos[0].id)}" data-act="view" data-pid="${photos[0].id}" alt="">` : ''}
      <div class="idtext">
        <div class="big-title">${esc(it.title)}</div>
        ${idr.brand || idr.model || idr.model_number || idr.approx_age ? `<div class="muted small">${esc([idr.brand, idr.model, idr.model_number && ('Model ' + idr.model_number), idr.approx_age].filter(Boolean).join(' · '))}</div>` : ''}
      </div>
    </div>
    <div class="row smallrow"><button data-act="rename">✏️ Edit identification</button><button data-act="addphoto" data-id="${it.id}">📷 Add photos</button></div>
    ${researchLine(it) ? `<div class="muted small" style="margin-top:4px">${researchLine(it)} ${it.research_state === 'failed' ? `<button class="chip" data-act="run" data-kind="${it.ai_id || lot ? 'research' : 'identify'}">Retry</button>` : ''}</div>` : ''}
    ${needs.length && it.needs_info ? `<div class="needs"><b>📸 The AI needs more photos:</b><ul>${needs.map((n) => `<li><b>${esc(n.what)}</b></li>`).join('')}</ul>
      <button class="primary full" data-act="addphoto" data-id="${it.id}">📷 Take these photos</button></div>` : ''}
    ${it.bundle_id ? '' : listingCard(it)}
    ${decideButtons(it)}
    ${doneButtons(it)}

    ${lot ? lotSection(it) : ''}
    ${showListings ? afterPostingCard(it, plan) : ''}

    <details data-k="more">
      <summary>More details</summary>
      ${it.source !== 'ebay_evidence' && (it.low != null || it.high != null || it.verdict) ? `<div class="summary"><div class="muted small">AI estimate (not marketplace research)</div>${verdictBadge(it.verdict, true)}
        ${it.low != null || it.high != null ? `<div class="sumline"><b>${range(it.low, it.high)}</b>${where ? ` · ${it.chosen_platform ? '' : 'best: '}${esc(where)}` : ''}</div>` : ''}
        ${net != null ? `<div class="small">≈ <b>${money(net)}</b> to you <span class="muted">(estimate)</span></div>` : ''}
        ${val && val.explanation ? `<div class="muted small">${esc(val.explanation)}</div>` : (idr.summary ? `<div class="muted small">${esc(idr.summary)}</div>` : '')}</div>` : ''}
      ${!lot && !it.bundle_id && (it.bundle_hint || (val && val.sell_mode === 'bundle')) && it.status === 'new' ? '<div class="banner info">💡 Probably worth bundling with similar items (see "Bundle ideas").</div>' : ''}
      ${!lot && !it.bundle_id ? `<details data-k="cond"><summary>Condition</summary>${conditionBlock(it, canWork)}</details>` : ''}
      ${!decidedOther && !it.bundle_id ? updateBlock(it) : ''}
      ${!lot && !it.bundle_id && it.suggestions && it.suggestions.length && ['new', 'ready'].includes(it.status) ? `<details data-k="bundle"><summary>Bundle ideas (${it.suggestions.length})</summary>${suggestSection(it)}</details>` : ''}
      <details data-k="photos">
        <summary>Photos (${photos.length})</summary>
        ${photos.length ? `<div class="strip">${photos.map((p, i) => `<div class="thumb${i === 0 ? ' sel' : ''}"><img src="${photoSrc(p.id)}" data-act="${p.own === false ? 'view' : 'photomenu'}" data-pid="${p.id}" data-i="${i}" alt="">${p.from_num ? `<span class="thumbnum">${pad(p.from_num)}</span>` : ''}${p.exported_at ? '<span class="thumbsaved">📁</span>' : ''}</div>`).join('')}</div>` : ''}
        <div class="stack">
          <div class="row"><button data-act="addphoto" data-id="${it.id}">📷 Add photos</button><button data-act="addgallery" data-id="${it.id}">🖼️ From gallery</button></div>
          <button class="full" data-act="itemphotos">📁 Save photos to Pictures/Selling</button>
          <button class="full" data-act="exportitem">More ways to save (download, ZIP, save all again)</button>
          <button class="full" data-act="sharephotos">↗️ Share photos (send to an app, not saved to the folder)</button>
          <div class="muted small">📁 = already saved to Pictures/Selling. Photos stay inside JunkSort unless you save or share them.</div>
        </div>
      </details>
      <details data-k="notes">
        <summary>Original price, notes &amp; more</summary>
        ${!lot ? retailBlock(it) : ''}
        <label>Storage location (optional)</label><input id="loc" type="text" value="${esc(it.location || '')}" placeholder="e.g. Garage shelf 2">
        <label>Notes for the AI (optional)</label><textarea id="notes" placeholder="e.g. Has original box, small chip on lid">${esc(it.user_notes || '')}</textarea>
        <button class="full" data-act="savenotes" style="margin-top:8px">Save</button>
        <div class="row" style="margin-top:8px">${lot ? '' : '<button data-act="run" data-kind="identify">🔁 Re-identify</button>'}</div>
        <div class="row" style="margin-top:8px"><button data-act="setstatus" data-st="new">↩️ Undecide</button><button data-act="toggletest">${it.is_test ? 'Unmark test' : 'Mark as test'}</button></div>
        <button class="full" data-act="archive" style="margin-top:8px">${it.archived ? '↩️ Restore to active' : '🗄️ Archive (hide from lists)'}</button>
        <p class="muted small">Scanned ${new Date(it.created_at).toLocaleDateString()} · AI cost so far ${money2(it.cost_total)}</p>
      </details>
      <button class="full deletebtn" data-act="delete">🗑 Delete ${lot ? 'lot' : 'item'} permanently</button>
    </details>`;
  bindListingBoxes(it);
}

// Condition comes from the owner and always wins over what the AI guessed from the photos.
// "Works?" only shows for things that can work or fail, and never for a factory-sealed product
// (nobody should open a sealed item just to test it).
function conditionBlock(it, canWork) {
  const legacy = it.condition && !CONDITIONS.includes(it.condition) ? it.condition : null; // older items: "New", "Untested"
  const showWorks = canWork && it.condition !== SEALED;
  return `<div class="card condcard" id="condcard"><b>Condition</b> <span class="muted small">(you know best: this replaces the AI's guess)</span>
    <div class="chips">${CONDITIONS.filter((c) => canWork || c !== 'For parts').map((c) => `<button class="chip${it.condition === c ? ' on' : ''}" data-act="cond" data-c="${c}">${c}</button>`).join('')}</div>
    ${legacy ? `<div class="muted small">Currently "${esc(legacy)}" (older setting). Tap one above to update it.</div>` : ''}
    ${showWorks ? `<div class="small" style="margin-top:6px">Does it work?</div><div class="chips">
      <button class="chip${it.works === 'yes' ? ' on' : ''}" data-act="works" data-w="yes">✅ Works</button>
      <button class="chip${it.works === 'no' ? ' on' : ''}" data-act="works" data-w="no">❌ Doesn't work</button>
      <button class="chip${!it.works || it.works === 'unknown' ? ' on' : ''}" data-act="works" data-w="unknown">❔ Not tested</button>
    </div>` : ''}
    ${it.condition === SEALED ? '<div class="muted small">Sealed: listed as new and unopened. No testing needed.</div>' : ''}
  </div>`;
}

// One update action for everything that depends on the details (price, comparison, listings).
function updateBlock(it) {
  if (it.kind !== 'bundle' && !it.identified && !it.ai_id) return '';
  if (updatingNow(it)) {
    return `<div class="banner info updating" id="updating"><span class="spin">⏳</span> <b>Updating price &amp; listing…</b>
      <div class="small">Usually under a minute. You can keep scanning; JunkSort tells you when it's done.</div></div>`;
  }
  const staleListings = Object.values(it.listings || {}).filter((l) => l.stale && l.title && !l.edited);
  if (!(it.val_stale || staleListings.length)) return '';
  const hasListing = Object.values(it.listings || {}).some((l) => l.title);
  return `<div class="banner warn" id="updatebox">Details changed since the price${hasListing ? ' and listing were' : ' was'} worked out.
    <button class="full primary" data-act="run" data-kind="refresh" style="margin-top:8px">🔄 Update price${hasListing ? ' &amp; listing' : ''}</button>
    <div class="muted small">One AI request (a few cents, within your budget).${Object.values(it.listings || {}).some((l) => l.edited) ? ' Listing text you edited yourself is kept.' : ''}</div></div>`;
}

function retailBlock(it) {
  const idr = it.ai_id || {};
  const ai = idr.retail_low != null || idr.retail_high != null;
  return `<div class="card" style="margin-top:0">
    <b>Original retail price</b>
    <div class="small">${ai ? `AI estimate of what it cost new: <b>${range(idr.retail_low, idr.retail_high)}</b>${idr.retail_basis ? ` <span class="muted">(${esc(idr.retail_basis)})</span>` : ''}` : '<span class="muted">AI estimate: unknown</span>'}</div>
    <label>What you paid, if you know (optional)</label>
    <input id="origp" type="number" inputmode="decimal" placeholder="e.g. 60" value="${it.original_price ?? ''}">
    <div class="muted small">Used for the "original value cleared" figure on Progress. Your amount replaces the AI estimate. Not a current value or a donation value.</div>
  </div>`;
}

function comparisonCard(it) {
  const val = it.ai_val, cmp = val.comparison || [];
  const chosen = it.chosen_platform || val.recommended;
  const rows = cmp.map((o) => `
    <div class="cmp${o.key === chosen ? ' chosen' : ''}${o.viable ? '' : ' dim'}">
      <div class="cmphead"><b>${esc(o.platform)}</b>
        ${o.key === val.recommended ? '<span class="badge v-green">Recommended</span>' : ''}
        ${o.key === it.chosen_platform && o.key !== val.recommended ? '<span class="badge v-blue">Your choice</span>' : ''}
        ${!o.viable ? '<span class="badge">Not a good fit</span>' : ''}
        ${o.evidence ? `<span class="badge v-blue">📈 ${o.evidence.sales} eBay sale${o.evidence.sales === 1 ? '' : 's'}</span>` : ''}
        ${o.unsupported ? '<span class="badge">AI estimate, no sold evidence</span>' : ''}
        ${o.fragile_note && o.viable ? `<div class="muted small">📦 ${esc(o.fragile_note)}</div>` : ''}
        ${o.ship_note && o.viable ? `<div class="muted small">🚚 ${esc(o.ship_note)}</div>` : ''}
        ${o.evidence && o.evidence.unknown ? `<div class="muted small">${o.evidence.unknown} of the sales show no shipping: possibly local pickup (fulfillment unknown).</div>` : ''}</div>
      <div class="cmpgrid">
        <span>Suggested ask</span><b>${money(o.list_price)}</b>
        <span>Sells for</span><b>${range(o.range_low, o.range_high)}</b>
        <span>Expected sale</span><b>${o.expected != null ? '~' + money(o.expected) : '—'}</b>
        <span>Est. fees</span><b>${o.fees == null ? '—' : '~' + money2c(o.fees)}</b>
        <span>Shipping</span><b>${o.local_only ? 'Local pickup only' : `${o.shipping_cost != null ? '~' + money(o.shipping_cost) : 'unknown'} · ${o.shipping_paid_by === 'seller' ? 'you pay' : 'buyer pays'}`}</b>
        ${o.local_only ? '' : `<span>Packaging</span><b>~${money2c(o.packaging)}</b>`}
        ${!o.local_only && o.buyer_total != null && o.shipping_paid_by === 'buyer' && o.shipping_cost != null ? `<span>Buyer pays</span><b>~${money(o.buyer_total)} <span class="muted small">(expected price + shipping)</span></b>` : ''}
        <span>Est. net to you</span><b class="net">${money(o.net)} <span class="muted small">(at expected price)</span></b>
      </div>
      <div class="muted small">${o.viable ? '' : '<b>Not a good fit:</b> '}${esc(o.why)} ${o.viable && o.demand ? `· demand: ${esc(o.demand)}` : ''}${o.fee_note ? ` · ${esc(o.fee_note)}` : ''}</div>
      ${o.key !== chosen ? `<button class="smallbtn" data-act="choosemkt" data-k="${o.key}">${o.viable ? 'Use' : 'Use anyway:'} ${esc(o.platform)}</button>` : ''}
    </div>`).join('');
  return `<details class="cmpwrap" data-k="cmp" open><summary>Compare marketplaces (${cmp.length})</summary>${rows}
    <p class="muted small">All rough estimates to help you decide, not accounting: buyers pay shipping (eBay's fee also applies to the shipping they pay), so postage is not taken out of your money. Fees: eBay ~13.6% + $0.30–0.40; Facebook local pickup $0; Vinted $0 for sellers; Mercari 10%; Poshmark 20%. <b>Fees, "buyer pays" and net are worked out at the expected sale price (the middle of the "sells for" range), not at the asking price.</b> No selling-time guarantees.</p>
    <button class="smallbtn" data-act="run" data-kind="research">🔄 Update comparison</button></details>`;
}
function money2c(n) { return n == null ? '—' : '$' + Number(n).toFixed(2); }

function doneButtons(it) {
  if (it.bundle_id || it.status !== 'trash') return '';
  if (it.done) return `<div class="banner info">✅ ${isDonate(it) ? `Donated${it.donated_on ? ' ' + esc(it.donated_on) : ''}${it.charity ? ' to ' + esc(it.charity) : ''}` : 'Discarded'}. <button class="chip" data-act="undone">Undo</button></div>`;
  return isDonate(it) ? `<button class="full primary" data-act="markdonated">✅ Mark as donated</button>` : `<button class="full primary" data-act="markdiscarded">✅ Mark as discarded</button>`;
}

function suggestSection(it) {
  return `<div class="card"><b>📦 Bundle with similar items?</b>
    <div class="muted small">These items in your inventory could sell together as one lot. Pick any to combine:</div>
    <div class="list" style="margin-top:8px">${it.suggestions.map((x) => `<label class="pick"><input type="checkbox" class="lotpick" value="${x.id}"> <span class="num">${pad(x.num)}</span> ${esc(x.title)} <span class="muted small">${x.high != null ? range(x.low, x.high) : ''}</span></label>`).join('')}</div>
    <button class="full" data-act="lotfromsuggest" style="margin-top:8px">📦 Make a lot with ${esc(it.title)} + selected</button>
    <div class="muted small">Nothing is combined without your OK. A lot is priced with one AI request (realistic lot price, not the sum of the parts).</div></div>`;
}

function lotSection(it) {
  const m = it.members || [];
  return `<div class="card"><b>📦 Lot of ${m.length} items</b>
    <div class="list" style="margin-top:8px">${m.map((x) => `<div class="li small-li"><a href="#/item/${x.id}" class="t" style="text-decoration:none;color:inherit"><b><span class="num">${pad(x.num)}</span> ${esc(x.title)}</b>
      <span class="muted small">${x.high != null ? 'alone: ' + range(x.low, x.high) : ''}</span></a>
      ${['sold', 'listed'].includes(it.status) ? '' : `<button class="smallbtn" data-act="lotremove" data-id="${x.id}">Remove</button>`}</div>`).join('')}</div>
    ${!['sold', 'listed'].includes(it.status) && it.suggestions && it.suggestions.length ? `<details style="margin-top:8px"><summary>Add similar items</summary>${it.suggestions.map((x) => `<label class="pick"><input type="checkbox" class="lotpick" value="${x.id}"> <span class="num">${pad(x.num)}</span> ${esc(x.title)}</label>`).join('')}
      <button class="full" data-act="lotadd">Add selected to this lot</button></details>` : ''}
    ${it.status !== 'sold' ? `<button class="full" data-act="lotsplit" style="margin-top:8px">✂️ Split lot (items become individual again)</button>` : ''}
    <div class="muted small">Selling the lot marks all its items as sold. Money is recorded once, on the lot.</div></div>`;
}

function money2(n) { return '$' + (Number(n) || 0).toFixed(3); }

function listingTabs(it) {
  // Marketplaces worth writing a listing for: those in the comparison (viable), plus any already written.
  const keys = [];
  const cmp = (it.ai_val && it.ai_val.comparison) || [];
  for (const o of cmp) if (o.viable && !keys.includes(o.key)) keys.push(o.key);
  for (const k of Object.keys(it.listings || {})) if (!keys.includes(k)) keys.push(k);
  const main = it.chosen_platform || (it.ai_val && it.ai_val.recommended) || mktKey(it.platform) || 'ebay';
  if (!keys.includes(main)) keys.unshift(main);
  return { keys, main };
}

function listingSection(it, plan) {
  const { keys, main } = listingTabs(it);
  if (!listingKey || !keys.includes(listingKey)) listingKey = main;
  const k = listingKey;
  const name = (MKT[k] || {}).name || k;
  const l = (it.listings || {})[k];
  const opt = ((it.ai_val && it.ai_val.comparison) || []).find((o) => o.key === k);
  const price = k === main ? (it.ask_price ?? (l && l.price) ?? (opt && opt.list_price) ?? it.price) : ((l && l.price) ?? (opt && opt.list_price));
  const working = (it.jobs || []).some((j) => j.kind === 'listing' && (j.platform === k || !j.platform) && ['queued', 'submitted', 'finishing', 'blocked'].includes(j.state));
  const researching = ['queued', 'running'].includes(it.research_state);
  const listedHere = (it.listed_on || []).includes(k);
  const own = (it.photo_list || []).filter((p) => p.own !== false);
  const saved = own.filter((p) => p.exported_at).length;
  let h = `<h2>Sell it</h2>
    <div class="chips hscroll">${keys.map((x) => `<button class="chip${x === k ? ' on' : ''}" data-act="ltab" data-k="${x}">${esc((MKT[x] || {}).name || x)}${(it.listed_on || []).includes(x) ? ' ✓' : ''}${x === main ? ' ★' : ''}</button>`).join('')}</div>
    ${it.status !== 'sold' ? `<div class="sellrow">
      <button class="primary" data-act="itemphotos">📁 Save photos to phone</button>
      <button class="primary" data-act="openmarket">🛒 Open ${esc(shortPlatform(name).replace('FACEBOOK', 'Facebook').replace('EBAY', 'eBay'))}</button>
    </div>
    <div class="muted small">${own.length ? (saved >= own.length ? `✓ All ${own.length} photos are in Pictures/Selling${it.export_folder ? '/' + esc(it.export_folder) : ''}` : saved ? `${saved} of ${own.length} photos saved · ${own.length - saved} new to save` : `${own.length} photos not saved to the phone yet`) : 'No photos yet'}</div>` : ''}`;
  if (!l || !l.title) h += `<div class="card">${working ? `<span class="spin">⏳</span> ${researching ? 'Waiting for the price research, then writing your listing…' : 'Writing your listing…'}` : `<button class="full" data-act="genlisting" data-k="${k}">✍️ Write ${esc(name)} listing</button><div class="muted small">Uses the existing research (no new web search).</div>`}</div>`;
  else h += `<div class="card">
      ${l.stale && l.edited ? `<div class="banner info">You edited this listing yourself, so it was kept as is. Check it still matches the condition and details. <button class="chip" data-act="genlisting" data-k="${k}">Replace with a new one</button></div>` : ''}
      ${working ? '<div class="small"><span class="spin">⏳</span> Rewriting this listing…</div>' : ''}
      ${l.warnings && l.warnings.length ? `<div class="banner warn"><b>Check before posting:</b><ul style="margin:4px 0 0 18px;padding:0">${l.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
      <div class="muted small">For ${esc(l.platform)}${MKT[k] && !MKT[k].ships ? ' · local pickup only' : ''}${l.edited ? ' · edited by you' : ''}</div>
      <label>Title</label><pre class="listing">${esc(l.title)}</pre>
      <label>Description</label><pre class="listing">${esc(l.description)}</pre>
      ${l.keywords && l.keywords.length ? `<div class="muted small">Keywords: ${esc(l.keywords.join(', '))}</div>` : ''}
      ${l.category ? `<div class="muted small">Category: ${esc(l.category)}</div>` : ''}
      <div class="stack">
        <div class="row"><button data-act="copy" data-what="title">📋 COPY TITLE</button><button data-act="copy" data-what="desc">📋 COPY DESCRIPTION</button></div>
        <button class="full" data-act="copy" data-what="all">📋 COPY COMPLETE LISTING</button>
        <div class="row"><button data-act="editlisting">✏️ Edit</button><button data-act="genlisting" data-k="${k}">🔁 Rewrite</button></div>
      </div></div>`;
  h += `<div class="card">
    <label>Asking price on ${esc(name)} ($)</label><input id="ask" data-k="${k}" data-main="${k === main ? 1 : 0}" type="number" inputmode="decimal" value="${price != null ? price : ''}">
    ${opt && opt.expected != null ? `<div class="muted small">Expected to sell for about ${money(opt.expected)}${opt.net != null ? `, about ${money(opt.net)} to you` : ''}. Estimates use the expected sale price, not your asking price.</div>` : ''}
    <div class="stack">
    ${it.status !== 'sold' ? (listedHere ? `<button class="full" data-act="unlisted" data-k="${k}">✓ Listed on ${esc(name)} (tap to undo)</button>`
      : `<button class="primary full" data-act="listedon" data-k="${k}">✅ I posted it on ${esc(name)}</button>`) : ''}
    ${it.status === 'listed' && it.listed_at ? `<div class="muted small">Listed ${new Date(it.listed_at).toLocaleDateString()} (${plan ? plan.days : 0} days ago)${(it.listed_on || []).length ? ' on ' + it.listed_on.map((x) => (MKT[x] || {}).name || x).join(', ') : ''}</div>` : ''}
    ${plan && it.status === 'listed' ? `<div class="muted small">Price plan: ${plan.steps.map((st) => st.price == null ? `day ${st.day}: consider donating` : `day ${st.day}: ${money(st.price)}`).join(' → ')}</div>
       ${isOverdue(it) ? `<div class="banner warn">⏰ ${plan.now.price == null ? 'This has been listed a while. Consider donating or a final low price.' : `Time to drop the price to ${money(plan.now.price)}.`}
       ${plan.now.price != null ? `<button class="chip" data-act="dropped" data-p="${plan.now.price}">I lowered it to ${money(plan.now.price)}</button>` : ''}</div>` : ''}` : ''}
    ${['listed', 'ready'].includes(it.status) ? `<button class="full d-sell" data-act="sold">💰 Record sale</button>` : ''}
    ${it.status === 'sold' ? `<div><b>Sold for ${money(it.sold_price)}</b>${it.sold_expenses ? ` (expenses ${money(it.sold_expenses)})` : ''} <button class="chip" data-act="sold">Edit amount</button></div>
      <button class="full" data-act="undosale">↩️ Undo sale (recorded by mistake)</button>` : ''}
    </div></div>`;
  return h;
}

// ---------------- 3.0 listing card: eBay / Facebook title + description, editable, one-tap copy ----------------
const TITLE_LIMIT = { ebay: 80, facebook: 100 };
function listingCard(it) {
  if (!['ebay', 'facebook'].includes(listingKey)) listingKey = (S && S.settings && S.settings.sellMode === 'facebook') ? 'facebook' : 'ebay';
  const k = listingKey, name = k === 'ebay' ? 'eBay' : 'Facebook';
  const l = (it.listings || {})[k];
  const working = (it.jobs || []).some((j) => j.kind === 'listing' && (j.platform === k || !j.platform) && ['queued', 'submitted', 'finishing', 'blocked'].includes(j.state));
  const est = it.low != null || it.high != null ? `<div class="muted small">AI rough estimate: <b>${range(it.low, it.high)}</b> (a guess from the photos, not sold prices)</div>` : '';
  let h = `<div class="card lcard">
    <div class="seg">${['ebay', 'facebook'].map((x) => `<button class="segb${x === k ? ' on' : ''}" data-act="ltab" data-k="${x}">${x === 'ebay' ? 'eBay' : 'Facebook'}${(it.listings || {})[x] && it.listings[x].title ? ' ✓' : ''}</button>`).join('')}</div>`;
  if (!l || !l.title) {
    h += working ? `<div class="small"><span class="spin">⏳</span> ${it.identified ? `Writing your ${name} title and description…` : 'Identifying first, then writing…'}</div>`
      : `<button class="primary full" data-act="genlisting" data-k="${k}">✍️ Write ${name} title &amp; description</button>`;
  } else {
    const max = TITLE_LIMIT[k], n = l.title.length;
    h += `${working ? '<div class="small"><span class="spin">⏳</span> Rewriting…</div>' : ''}
      ${l.warnings && l.warnings.length ? `<div class="banner warn small">${l.warnings.map(esc).join(' ')}</div>` : ''}
      <div class="row lhead"><label>Title</label><span class="small muted" id="ltn">${n}/${max}</span></div>
      <textarea id="lt" class="ltitle" rows="2" data-k="${k}">${esc(l.title)}</textarea>
      <button class="full" data-act="copy" data-what="title">📋 Copy title</button>
      <label>Description</label>
      <textarea id="ld" class="ldesc" data-k="${k}">${esc(l.description)}</textarea>
      <button class="full" data-act="copy" data-what="desc">📋 Copy description</button>
      <div class="muted small">Tap in the boxes to fix or add anything the AI can't see. Changes save automatically.${k === 'facebook' ? ' Key words are in the first 60 characters, where Facebook cuts titles off.' : ''}</div>
      <button class="smallbtn" data-act="genlisting" data-k="${k}" style="margin-top:6px">🔁 Rewrite from scratch</button>`;
  }
  return h + est + '</div>';
}

function bindListingBoxes(it) {
  const t = $('#lt'), d = $('#ld');
  if (!t || !d) return;
  const k = t.dataset.k, max = TITLE_LIMIT[k];
  const grow = (el) => { el.style.height = 'auto'; el.style.height = el.scrollHeight + 2 + 'px'; };
  const count = () => { const c = $('#ltn'); if (c) { c.textContent = `${t.value.length}/${max}`; c.classList.toggle('over', t.value.length > max); } };
  t.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); }); // a title is one line
  t.addEventListener('input', () => { t.value = t.value.replace(/\n/g, ' '); count(); grow(t); });
  d.addEventListener('input', () => grow(d));
  const save = async () => {
    const l = (it.listings || {})[k] || {};
    if (t.value === l.title && d.value === l.description) return;
    try { await patch(it.id, { listing: { key: k, title: t.value.trim(), description: d.value } }); toast('Saved'); } catch (e) { toast('Not saved: ' + e.message); }
  };
  t.addEventListener('change', save); d.addEventListener('change', save);
  count(); grow(t); grow(d);
}

// After posting: asking price, "I posted it", record sale (moved off the main screen in 3.0).
function afterPostingCard(it, plan) {
  const k = ['ebay', 'facebook'].includes(listingKey) ? listingKey : 'ebay';
  const name = (MKT[k] || {}).name || k;
  const l = (it.listings || {})[k];
  const listedHere = (it.listed_on || []).includes(k);
  const price = (l && l.price) ?? it.ask_price ?? '';
  return `<details data-k="posted"><summary>After posting on ${esc(name)}</summary><div class="card">
    <label>Your asking price on ${esc(name)} ($, optional)</label><input id="ask" data-k="${k}" data-main="1" type="number" inputmode="decimal" value="${price}">
    <div class="stack">
    ${it.status !== 'sold' ? (listedHere ? `<button class="full" data-act="unlisted" data-k="${k}">✓ Listed on ${esc(name)} (tap to undo)</button>`
      : `<button class="full" data-act="listedon" data-k="${k}">✅ I posted it on ${esc(name)}</button>`) : ''}
    ${['listed', 'ready'].includes(it.status) ? `<button class="full d-sell" data-act="sold">💰 Record sale</button>` : ''}
    ${it.status === 'sold' ? `<div><b>Sold for ${money(it.sold_price)}</b> <button class="chip" data-act="sold">Edit amount</button></div>
      <button class="full" data-act="undosale">↩️ Undo sale (recorded by mistake)</button>` : ''}
    </div></div></details>`;
}

function shortPlatform(p) {
  p = p || '';
  if (/facebook/i.test(p)) return 'FACEBOOK';
  const w = p.split(/[\s/(]/)[0];
  return (w || 'MARKETPLACE').toUpperCase();
}

// ---------------- eBay Product Research evidence ----------------
// Observed sales (from the owner's screenshots) and the AI's recommendation are shown apart,
// and never replace the preliminary estimate or the online research above.
const latestResult = (it) => (it.research_sessions || []).find((x) => x.result) || null;
function ebayCount(it) {
  const r = latestResult(it);
  if (!r) return '';
  return r.result.level === 'none' ? ' · no exact sale' : ` · ${r.result.observed.exact_sales} sale${r.result.observed.exact_sales === 1 ? '' : 's'}`;
}
function evCaveats(it) {
  const e = it.ev, c = [];
  if (!e) return c;
  if (e.deleted) c.push('A screenshot behind this value was deleted. Tap <b>Analyze again</b> in eBay sold research to revalidate it.');
  if (e.cond_changed) c.push(`The suggested prices were worked out when condition was “${esc(e.cond_at || 'not specified')}”; you changed it to “${esc(it.condition || 'not specified')}”. Tap <b>Analyze again</b> for current suggestions.`);
  if (e.level === 'limited') c.push('Only one exact sale: limited evidence, not an established market value.');
  if (it.ai_id && it.ai_id.fragile) c.push('Fragile: pack it carefully (padding and a sturdy box).');
  c.push('Sold items may have been in better or worse condition than yours.');
  return c;
}
function evidenceValueBox(it, mo) {
  const e = it.ev, o = it.orig || {};
  const stale = e.deleted || e.cond_changed;
  const where = it.platform || (mo && mo.platform);
  return `<div class="summary">${verdictBadge(it.verdict, true)}
    <div class="banner ${stale || e.level === 'limited' ? 'warn' : 'info'}" style="margin:4px 0">📈 <b>${e.level === 'limited' ? 'eBay sold evidence: 1 exact sale' : `eBay sold evidence: ${e.sales} exact sales`}</b><br>
      Sold for <b>${e.low === e.high ? money2c(e.low) : `${money2c(e.low)}–${money2c(e.high)}`}</b> <span class="muted">(item price; shipping separate)</span>
      ${e.shipped != null ? `<br><span class="small">${e.shipped ? `${e.shipped} shipped (buyer paid shipping)` : ''}${e.shipped && e.unknown ? ' · ' : ''}${e.unknown ? `${e.unknown} with unknown delivery (maybe local pickup)` : ''}</span>` : ''}</div>
    ${mo ? `<div class="sumline">Suggested${stale ? ' <span class="muted">(may be out of date)</span>' : ''}: list <b>${money(mo.list_price)}</b>${mo.quick_sale != null ? ` · quick sale <b>${money(mo.quick_sale)}</b>` : ''}${mo.expected != null ? ` · expect ~<b>${money(mo.expected)}</b>` : ''}${where ? ` · ${esc(where)}` : ''}</div>
    ${mo.net != null ? `<div class="small">≈ <b>${money(mo.net)}</b> to you <span class="muted">(estimate at the expected price, after fees)</span></div>` : ''}` : ''}
    ${evCaveats(it).map((t) => `<div class="muted small">⚠️ ${t}</div>`).join('')}
    ${o.low != null || o.high != null ? `<div class="muted small">Original AI estimate: ${range(o.low, o.high)}${o.platform ? ' · ' + esc(o.platform) : ''} <i>(replaced by the sold evidence)</i></div>` : ''}</div>`;
}
// ---------------- eBay quick check (2.3) ----------------
// "Research on eBay" opens an eBay SOLD search in Chrome, tagged with this item and a check ID.
// On eBay the owner taps the JunkSort Chrome bookmark; it reads the results on his screen and
// opens JunkSort again with them in the address fragment (#…), which browsers never send to a
// server. JunkSort then saves them with the item in its own Cloudflare database (never to the AI).
const QC_BOOKMARK = String.raw`javascript:(()=>{try{let P=new URL(location.href).searchParams,item=P.get('jsitem'),check=P.get('jscheck'),back=P.get('jsback')||'';if(!item||!check)return alert('JunkSort: open this eBay search from JunkSort (Research on eBay) first.');if(!/^https:\/\/[\w.-]+\.workers\.dev$/.test(back))return alert('JunkSort: unknown return address.');let n=s=>parseFloat(s.replace(/,/g,'')),seen=new Set(),R=[];document.querySelectorAll('li').forEach(l=>{let a=l.querySelector('a[href*="/itm/"]');if(!a)return;let m=a.href.match(/itm\/(\d{9,15})/);if(!m||seen.has(m[1]))return;let x=l.innerText.replace(/\s+/g,' ').trim(),dm=x.match(/Sold (\w{3} \d{1,2}, \d{4})/);if(x.length>1500||!dm)return;seen.add(m[1]);let t=x.slice(x.indexOf(dm[0])+dm[0].length).split(' Opens in a new window')[0].trim().slice(0,200),p=x.match(/\$([\d,]+\.\d{2})/),s=x.match(/\+\s?\$([\d,]+\.\d{2})/);R.push([m[1],t,dm[1],p?n(p[1]):null,s?n(s[1]):/free (delivery|shipping)/i.test(x)?0:null])});location.href=back+'/'+String.fromCharCode(35)+'/ebay?d='+encodeURIComponent(JSON.stringify({v:2,item,check,q:P.get('_nkw')||'',sop:P.get('_sop')||'',sold:P.get('LH_Sold')=='1',complete:P.get('LH_Complete')=='1',rows:R.slice(0,240)}))}catch(e){alert('JunkSort bookmark error: '+e.message)}})()`;
const QC_KEY = 'js_qc_pending';
const QC_OUT = { selling: ['🟢', 'Selling potential'], below: ['🔴', 'Below threshold'], uncertain: ['🟡', 'Uncertain'] };
const qcRead = () => { try { return JSON.parse(localStorage.getItem(QC_KEY) || '{}') || {}; } catch { return {}; } };
const qcWrite = (o) => { try { Object.keys(o).length ? localStorage.setItem(QC_KEY, JSON.stringify(o)) : localStorage.removeItem(QC_KEY); } catch { /* storage unavailable */ } };
const QCID = /^[A-Za-z0-9-]{8,64}$/;

// Called before routing: takes eBay results out of the address so they are never shown,
// bookmarked or sent anywhere by accident, and parks them on this phone until saved.
function takeEbayHash() {
  const h = location.hash || '';
  if (!h.startsWith('#/ebay?d=')) return false;
  let p = null;
  try { p = JSON.parse(decodeURIComponent(h.slice(9))); } catch { p = null; }
  const ok = p && p.v === 2 && QCID.test(p.item || '') && QCID.test(p.check || '') && Array.isArray(p.rows);
  history.replaceState(null, '', ok ? '#/item/' + p.item : '#/items');
  if (!ok) { setTimeout(() => toast('These eBay results could not be read. Copy the bookmark again (Settings → eBay quick check).', 9000), 300); return true; }
  const all = qcRead(); all[p.check] = { ...p, at: Date.now() }; qcWrite(all);
  return true;
}

let qcBusy = false;
async function flushEbay() {
  if (qcBusy || !token) return;
  const all = qcRead(); const ids = Object.keys(all);
  if (!ids.length) return;
  qcBusy = true;
  try {
    for (const cid of ids) {
      const p = all[cid];
      let r, data;
      try {
        r = await fetch(`/api/ebay-check/${encodeURIComponent(cid)}/import`, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
        data = await r.json().catch(() => ({}));
      } catch { toast('eBay results are saved on this phone and will be sent when you are online.', 6000); break; }
      if (r.status === 401) break; // after unlocking again
      if (r.status >= 500) { toast('Could not save the eBay results yet. JunkSort will try again.', 6000); break; }
      const cur = qcRead(); delete cur[cid]; qcWrite(cur);
      if (!r.ok) { toast(data.error || 'eBay results not saved', 9000); continue; }
      if (current && data.item && current.id === data.item.id) current = data.item;
      if (data.duplicate) toast('These eBay results were already saved.');
      else { const o = QC_OUT[data.outcome] || ['', '']; toast(`eBay check saved: ${o[0]} ${o[1]}`, 5000); }
    }
  } finally { qcBusy = false; }
  if ((location.hash || '').startsWith('#/item/')) render();
}

function qcRow(r) {
  const ship = r.s == null ? 'shipping not shown' : r.s === 0 ? 'free shipping' : '+' + money2c(r.s) + ' shipping';
  return `<div class="ev small"><b>${money2c(r.p)}</b> ${ship} · <b>${money2c(r.tot)} total</b>${r.d ? ' · sold ' + esc(r.d) : ''}<br>
    <a href="https://www.ebay.com/itm/${esc(r.id)}" target="_blank" rel="noopener">${esc(r.t)}</a></div>`;
}

function quickCheckCard(it) {
  if (it.kind === 'bundle') return '';
  const cks = it.ebay_checks || [], last = cks[0] || null, done = cks.find((c) => c.state === 'done') || null;
  const th = (S && S.settings && S.settings.ebayThreshold) || 30;
  const waiting = qcRead();
  const parked = cks.some((c) => waiting[c.id]) || Object.values(waiting).some((p) => p.item === it.id);
  let h = `<div class="card qc">`;
  if (done) {
    const o = QC_OUT[done.outcome] || QC_OUT.uncertain, top = (done.results || [])[0];
    h += `<div class="qcout qc-${esc(done.outcome)}">${o[0]} ${o[1]}</div>
      ${top ? `<div class="small">Highest displayed sold total <b>${money2c(top.tot)}</b> (item + shipping) · ${done.matched_count} matching</div>` : ''}
      <div class="muted small">${esc(done.reason || '')}</div>
      <div class="small">Threshold $${done.threshold} <button class="chip" data-act="qcth">change</button>${th !== done.threshold ? ` <span class="muted">now $${th}: tap Research on eBay to re-check</span>` : ''}</div>
      ${(done.results || []).length ? `<details><summary class="small">Matching sales shown on eBay (${done.matched_count})</summary>
        <div class="muted small">Displayed sold totals from eBay's results page, not verified transaction prices. Search: ${esc(done.query)} · ${new Date(done.imported_at).toLocaleDateString()}</div>
        ${(done.results || []).map(qcRow).join('')}</details>` : ''}`;
  } else h += `<div class="qcout">eBay: not checked yet</div><div class="small">Threshold $${th} <button class="chip" data-act="qcth">change</button></div>`;
  if (parked) h += `<div class="banner info small">eBay results are waiting on this phone and will be saved when JunkSort can reach your database.</div>`;
  else if (last && last.state === 'open') h += `<div class="banner info small">Waiting for eBay results: in Chrome, tap the address bar, type <b>j</b>, tap <b>JSR</b>. <button class="chip" data-act="qcdel" data-cid="${last.id}">Cancel</button></div>`;
  h += `<input id="qckw" type="text" value="${esc(last ? last.query : defaultKeywords(it))}" placeholder='"exact phrase" "another phrase"' style="margin-top:8px">
    <button class="primary full" data-act="qcopen" style="margin-top:8px">🔎 Research on eBay</button>
    <div class="muted small">Put exact phrases in "quotes". Results are saved with this item; never sent to the AI.</div></div>`;
  return h;
}

function qcOpen(it) {
  const q = ($('#qckw') && $('#qckw').value || '').trim();
  if (!q) return toast('Enter what to search for first');
  const cid = uuid();
  const url = 'https://www.ebay.com/sch/i.html?' + new URLSearchParams({ _nkw: q, LH_Sold: '1', LH_Complete: '1', _sop: '16', jsitem: it.id, jscheck: cid, jsback: location.origin });
  // In the installed app, links open in a mini browser without an address bar (no bookmarks).
  // On Android, ask for the full Chrome app instead, where the bookmark can run.
  const standalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
  if (standalone && /Android/i.test(navigator.userAgent)) {
    location.href = 'intent://' + url.slice('https://'.length) + '#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=' + encodeURIComponent(url) + ';end';
  } else window.open(url, '_blank', 'noopener');
  return api(`/api/items/${it.id}/ebay-check`, { method: 'POST', json: { id: cid, query: q, url } })
    .then((r) => { current = r.item; render(); })
    .catch(() => { /* still works: the check is registered when the results come back */ });
}

function ebayLine(it) {
  if (it.source === 'ebay_evidence') return ''; // shown in the value box instead
  const r = latestResult(it);
  if (!r) return '';
  const o = r.result.observed;
  if (r.result.level === 'none') return `<div class="banner warn small">📈 eBay sold evidence: <b>no exact sale found</b> (${esc(r.keywords)}). No eBay-based value.</div>`;
  return `<div class="banner info small">📈 eBay sold evidence: <b>${o.exact_sales} exact sale${o.exact_sales === 1 ? '' : 's'}, ${range(o.low, o.high)}</b>${r.result.level === 'limited' ? ' · limited evidence' : ''} <span class="muted">(item price, shipping separate)</span></div>`;
}
function defaultKeywords(it) {
  const ss = it.research_sessions || [];
  if (ss.length) return ss[0].keywords;
  const idr = it.ai_id || {};
  const t = it.user_title || idr.short_name || (it.identified ? it.title : '') || '';
  return t.replace(/["“”]/g, '').trim();
}
function sesState(x) {
  const n = x.shots.length;
  switch (x.state) {
    case 'queued': case 'analyzing': return '<span class="spin">⏳</span> Reading your screenshots…';
    case 'budget': return '⏸ Waiting: this month\'s AI budget is used up (Settings).';
    case 'failed': return `⚠️ ${esc(x.error || 'Analysis failed')} <button class="chip" data-act="evanalyze" data-sid="${x.id}">Retry</button>`;
    case 'done': return n > x.analyzed_shots ? `${n - x.analyzed_shots} new screenshot(s) since the analysis. <button class="chip" data-act="evanalyze" data-sid="${x.id}">Analyze again</button>` : '';
    default: return n ? `${n} screenshot(s) ready. <button class="chip" data-act="evanalyze" data-sid="${x.id}">Analyze</button>` : 'Take screenshots of the Sold results, then tap <b>Add screenshots</b>.';
  }
}
function evRow(r, kind) {
  const n = r.total_sold && r.total_sold > 1 ? ` · <b>${r.total_sold} sold</b> (avg)` : '';
  const ship = r.shipping == null ? 'shipping not shown' : r.shipping === 0 ? 'free shipping' : `+${money2c(r.shipping)} shipping`;
  return `<div class="ev"><b>${r.price == null ? 'price unreadable' : money2c(r.price)}</b>${n} · <span class="muted">${ship}${r.format ? ' · ' + esc(r.format) : ''}${r.last_sold ? ' · ' + esc(r.last_sold) : ''}${r.condition ? ' · ' + esc(r.condition) : ''}</span><br>
    ${esc(r.title)} <span class="muted">(screenshot ${r.shot})</span>
    ${kind !== 'exact' && r.reason ? `<div class="muted">${kind === 'near' ? 'Different: ' : ''}${esc(r.reason)}</div>` : ''}
    ${r.flag ? `<div class="muted">⚠️ ${esc(r.flag)}</div>` : ''}</div>`;
}
function evResult(x) {
  const r = x.result, o = r.observed;
  let h = `<div class="muted small">Search: <b>${esc(x.keywords)}</b> · analyzed ${new Date(x.result_at).toLocaleString()} · ${r.shots} screenshot(s)</div>`;
  if (r.page_check && r.page_check.looks_like_product_research_sold === false) h += `<div class="banner warn small">These screenshots may not be the Product Research <b>Sold</b> tab. Check them before relying on this.</div>`;
  if (r.level === 'none') h += `<div class="banner warn"><b>Insufficient evidence:</b> no exact sale of this item in the screenshots. JunkSort gives no eBay-based value.</div>`;
  else h += `<div class="banner ${r.level === 'limited' ? 'warn' : 'info'}"><b>${r.level === 'limited' ? 'Limited evidence: 1 verified sale' : `${o.exact_sales} exact sales`}</b> (${o.exact_rows} result row${o.exact_rows === 1 ? '' : 's'})<br>
    Sold for <b>${range(o.low, o.high)}</b>${o.exact_rows > 1 ? ` · median ${money(o.median)}` : ''} <span class="muted">(item price)</span><br>
    <span class="small">Shipping, separate: ${o.shipping_low == null ? 'not shown' : o.shipping_low === o.shipping_high ? money2c(o.shipping_low) : `${money2c(o.shipping_low)}–${money2c(o.shipping_high)}`}</span></div>`;
  if (r.exact.length) h += `<b class="small">Observed exact sales</b>${r.exact.map((e) => evRow(e, 'exact')).join('')}`;
  if (r.exact_unreadable.length) h += `<b class="small">Exact matches with unreadable prices (not counted)</b>${r.exact_unreadable.map((e) => evRow(e, 'exact')).join('')}`;
  if (r.recommendation) {
    const rc = r.recommendation;
    h += `<div class="summary" style="border:1px dashed var(--line);border-radius:12px;padding:8px 10px"><b>AI recommendation</b> <span class="muted small">(an opinion based on the sales above, not a sale)</span>
      <div>Quick sale <b>${money(rc.quick_sale)}</b> · List at <b>${money(rc.list_price)}</b> · ${esc(rc.confidence)} confidence</div>
      <div class="muted small">${esc(rc.reasoning)}</div></div>`;
  } else if (r.ai_recommendation_withheld) h += `<p class="muted small">The AI suggested a price, but with no exact sale JunkSort does not show one.</p>`;
  if (r.near.length) h += `<b class="small">Similar but not the same (not counted)</b>${r.near.map((e) => evRow(e, 'near')).join('')}`;
  if (r.unrelated.length) h += `<details><summary class="small">Unrelated results ignored (${r.unrelated.length})</summary>${r.unrelated.map((e) => evRow(e, 'unrelated')).join('')}</details>`;
  if (r.overlaps_removed) h += `<p class="muted small">${r.overlaps_removed} row(s) appeared twice because screenshots overlapped and were counted once.</p>`;
  if (r.page_average && r.page_average.avg_sold_price != null) h += `<p class="muted small">eBay's page average ${money2c(r.page_average.avg_sold_price)} is not used: it mixes in other items.</p>`;
  if (r.notes) h += `<p class="small">📝 ${esc(r.notes)}</p>`;
  if (r.suggested_keywords) h += `<button class="full" data-act="ebaykw" data-kw="${esc(r.suggested_keywords)}">🔎 Search again with: ${esc(r.suggested_keywords)}</button>`;
  return h;
}
function ebaySection(it) {
  const ss = it.research_sessions || [];
  const cur = ss[0] || null;
  const shown = latestResult(it);
  let h = '';
  const used = it.ev && it.ev.session;
  if (used) {
    const u = ss.find((x) => x.id === used);
    if (u) h += `<div class="small" style="margin:4px 0">✓ <b>This item's value uses the search “${esc(u.keywords)}”</b> (${u.result.observed.exact_sales} exact sale${u.result.observed.exact_sales === 1 ? '' : 's'}). Searches are never added together, so a sale found twice is never counted twice.</div>`;
    if (u && u !== shown) h += evResult(u) + '<hr>';
  }
  if (shown) h += (used && shown.id !== used ? '<div class="small"><b>Most recent search (not used for the value):</b></div>' : '') + evResult(shown);
  if (cur && cur !== shown) h += `<div class="small" style="margin-top:8px"><b>Latest search:</b> ${esc(cur.keywords)}</div>`;
  if (cur) {
    if (cur.shots.length) h += `<div class="strip">${cur.shots.map((p) => `<div class="thumb"><img src="${evSrc(p.id)}" data-act="evshot" data-eid="${p.id}" alt=""></div>`).join('')}</div>`;
    const st = sesState(cur);
    if (st) h += `<div class="small" style="margin:6px 0">${st}</div>`;
  }
  h += `<label>Search keywords</label><input id="ebkw" type="text" value="${esc(defaultKeywords(it))}" placeholder="e.g. Wonder Woman Weather Wizard coloring book">
    <div class="muted small">Short and exact works best: every word must be in the eBay title. Put a minus in front of a word to exclude it, e.g. <i>-lot -reprint</i>.</div>
    <button class="primary full" data-act="ebayopen" style="margin-top:8px">🔎 Open eBay Product Research</button>
    ${cur ? `<button class="full" data-act="evadd" data-sid="${cur.id}" style="margin-top:8px">📎 Add screenshots${cur.shots.length ? ` (${cur.shots.length} so far)` : ''}</button>` : ''}
    <div class="muted small">Opens eBay in your browser, where you're signed in. Take 1–3 normal screenshots of the <b>Sold</b> results (up to 8), then add them here. JunkSort never signs in to eBay or reads it by itself.</div>`;
  if (ss.length > 1) {
    h += `<details><summary class="small">All searches for this item (${ss.length})</summary>${ss.map((x) => `<div class="ev small"><b>${esc(x.keywords)}</b> · ${new Date(x.created_at).toLocaleDateString()} · ${x.shots.length} screenshot(s)${x.result ? ` · ${x.result.level === 'none' ? 'no exact sale' : x.result.observed.exact_sales + ' sale(s) ' + range(x.result.observed.low, x.result.observed.high)}` : ''}
      <button class="chip" data-act="evdelses" data-sid="${x.id}">Delete</button></div>`).join('')}</details>`;
  } else if (cur) h += `<button class="full" data-act="evdelses" data-sid="${cur.id}" style="margin-top:8px;color:var(--red)">Delete this search and its screenshots</button>`;
  return h;
}

let evTarget = null; // research session receiving the next screenshots
async function addEvidence(files) {
  const it = current, sid = evTarget; evTarget = null;
  if (!it || !sid || !files.length) return;
  const ses = (it.research_sessions || []).find((x) => x.id === sid);
  const room = 8 - (ses ? ses.shots.length : 0);
  if (room <= 0) return toast('This search already has 8 screenshots. Delete some first.');
  if (files.length > room) { toast(`Only the first ${room} screenshot(s) were added (max 8).`); files = files.slice(0, room); }
  let ok = 0, tall = false; const failed = [];
  for (let i = 0; i < files.length; i++) {
    toast(`Uploading screenshot ${i + 1} of ${files.length}…`, 20000);
    try {
      const c = await compressEvidence(files[i]); tall = tall || c.tall;
      const r = await fetch(`/api/items/${it.id}/evidence/${uuid()}?session=${encodeURIComponent(sid)}`, {
        method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' }, body: c.blob
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'HTTP ' + r.status);
      ok++;
    } catch (e) { failed.push(e.message); }
  }
  if (ok) {
    try { const r = await api(`/api/research/${sid}/analyze`, { method: 'POST' }); current = r.item; } catch (e) { toast(e.message); }
  }
  if (failed.length) toast(`${failed.length} screenshot(s) did not upload (${failed[0]}). They are still in your Gallery; add them again.`, 9000);
  else if (tall) toast('Added. Very tall (scrolling) screenshots may be too small to read; normal screenshots work best.', 7000);
  else toast(ok === 1 ? 'Screenshot added. Reading it…' : `${ok} screenshots added. Reading them…`);
  await refresh(true); render(); schedule();
}

function researchDetails(it) {
  const val = it.ai_val_research !== undefined ? it.ai_val_research : it.ai_val, idr = it.ai_id;
  let h = '';
  if (idr) {
    h += `<div class="small"><b>Identification</b> (${esc(idr.id_confidence)} confidence): ${esc(idr.item_type)}${idr.materials ? ' · ' + esc(idr.materials) : ''}<br>
      Visible condition: ${esc(idr.visible_condition)}<br>
      ${idr.accessories_seen && idr.accessories_seen.length ? 'Accessories seen: ' + esc(idr.accessories_seen.join(', ')) + '<br>' : ''}
      ${idr.missing_components && idr.missing_components.length ? 'Possibly missing: ' + esc(idr.missing_components.join(', ')) + '<br>' : ''}
      Collectible potential: ${esc(idr.collectible_potential)} · Size: ${esc(idr.size_class)}${idr.fragile ? ' · fragile' : ''}<br>
      <span class="muted">Preliminary value basis: ${esc(idr.prelim_basis)}</span></div>`;
  }
  if (!val) return h + `<p class="muted small">No online research yet.</p><button class="full" data-act="run" data-kind="research">🔎 Research online now</button>`;
  h += `<p class="small"><b>Research confidence:</b> ${esc(val.confidence)} · researched ${new Date(val.researched_at || it.ai_val_at).toLocaleString()}</p>`;
  h += `<p class="small">Est. fees ${money(val.est_fees)} · est. shipping ${val.ship_recommended ? money(val.est_shipping) : 'n/a (local pickup)'} · est. net ${money(val.est_net)}</p>`;
  if (val.caveats) h += `<p class="small muted">${esc(val.caveats)}</p>`;
  const label = { sold: 'REPORTED SOLD', asking: 'ASKING', retail: 'RETAIL', comparable: 'COMPARABLE' };
  h += `<b class="small">Evidence</b>`;
  if (!val.evidence.length) h += `<p class="small muted">No reliable price evidence was found. Values are an AI estimate.</p>`;
  for (const e of val.evidence) {
    const unsupported = e.unsupported || (e.kind === 'sold' && !e.url);
    h += `<div class="ev"><span class="kind ${unsupported ? 'k-comparable' : 'k-' + e.kind}">${unsupported ? 'SOLD? NO SOURCE' : (label[e.kind] || e.kind)}</span><b>${money(e.price)}</b> · ${esc(e.platform)}<br>
      ${e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.title)}</a>` : `${esc(e.title)} <span class="muted">(no source link, so treat it as unconfirmed)</span>`}
      ${e.date ? `<span class="muted"> · ${esc(e.date)}</span>` : ''}${e.note ? `<div class="muted">${esc(e.note)}</div>` : ''}</div>`;
  }
  if (val.alternatives && val.alternatives.length) {
    h += `<b class="small">Other marketplaces</b>`;
    for (const a of val.alternatives) h += `<div class="ev">${esc(a.platform)}: ${range(a.price_low, a.price_high)} · net ≈ ${money(a.est_net)}${a.note ? `<div class="muted">${esc(a.note)}</div>` : ''}</div>`;
  }
  h += `<p class="muted small">How to read this: "Reported sold" means the AI found a page it says shows a completed sale. JunkSort only checks that the link came from the AI's own search. It does not check the price or that the sale happened, so open the link to confirm. "Asking" is a listing price, not a sale. All values are estimates, not guarantees.</p>
    <button class="full" data-act="run" data-kind="research">🔁 Research again</button>`;
  return h;
}

// ---------------- settings ----------------
function renderSettings() {
  setTab('settings');
  if (!S) { view.innerHTML = '<p class="muted">Loading…</p>'; return; }
  const s = S.settings, b = S.budget;
  if (!S.storage) S.storage = { bytes: 0, photos: 0, limitGB: 8 };
  const gb = (S.storage.bytes / 1024 ** 3);
  view.innerHTML = `
    <h1>Settings</h1>
    <div class="card">
      <b>AI spending this month (${esc(b.month)})</b>
      <div class="prices">
        <div><small>Spent (estimated)</small><b>${money2(b.spent)}</b></div>
        <div><small>Remaining</small><b>${money2(b.remaining)}</b></div>
        <div><small>Running jobs (reserved)</small><b>${money2(b.reserved)}</b></div>
        <div><small>Avg cost per item</small><b>${b.perItem != null ? money2(b.perItem) : '—'}</b></div>
      </div>
      <div class="muted small">${b.perItem ? `At this rate your ${money(b.limit)} budget covers about ${Math.floor(b.limit / b.perItem)} items a month. ` : ''}These are JunkSort's own estimates from token counts; your OpenAI billing page shows exact charges.</div>
      <label>Monthly AI budget limit ($)</label><input id="s_budget" type="number" inputmode="decimal" value="${s.budget}">
    </div>
    <div class="card">
      <b>Selling</b>
      <label>ZIP code</label><input id="s_zip" type="text" inputmode="numeric" value="${esc(s.zip)}">
      <div class="row"><div><label>City</label><input id="s_city" type="text" value="${esc(s.city)}"></div><div><label>State</label><input id="s_region" type="text" value="${esc(s.region)}"></div></div>
      <label>Minimum worth selling (net $)</label><input id="s_min" type="number" inputmode="decimal" value="${s.minNet}">
      <label>Marketplace preference</label>
      <select id="s_mpref">
        <option value="ebay"${s.marketPref === 'ebay' ? ' selected' : ''}>Prefer eBay for shippable items</option>
        <option value="balanced"${s.marketPref === 'balanced' ? ' selected' : ''}>Balanced</option>
        <option value="local"${s.marketPref === 'local' ? ' selected' : ''}>Prefer local pickup</option>
      </select>
      <label>Marketplaces I use</label>
      <div class="chips">${Object.entries(MKT).map(([k, m]) => `<label class="chip mchk"><input type="checkbox" class="s_mkt" value="${k}"${s.markets && s.markets[k] ? ' checked' : ''}> ${esc(m.name)}${m.ships ? '' : ' (local)'}</label>`).join('')}</div>
      <div class="muted small">Facebook Marketplace, Craigslist and OfferUp are always treated as local pickup only.</div>
      <label><input id="s_free" type="checkbox"${s.freeShipping ? ' checked' : ''}> I offer free shipping (I pay postage). Default off: buyers pay shipping.</label>
    </div>
    <div class="card">
      <b>Scanning</b>
      <label>Take Photo opens</label>
      <select id="s_cam">
        <option value="phone"${s.camera !== 'batch' ? ' selected' : ''}>Phone's camera app (default)</option>
        <option value="batch"${s.camera === 'batch' ? ' selected' : ''}>JunkSort batch camera (shoot many items in a row)</option>
      </select>
    </div>
    <div class="card">
      <b>AI research</b>
      <label>Identification quality</label>
      <select id="s_q">
        <option value="best"${s.idQuality === 'best' ? ' selected' : ''}>Best (about 1¢ per item)</option>
        <option value="economy"${s.idQuality === 'economy' ? ' selected' : ''}>Economy (cheaper, less accurate)</option>
      </select>
      <label><input id="s_auto" type="checkbox"${s.autoResearch ? ' checked' : ''}> Automatic AI price research (costs a few cents per item; off by default). Identification always runs.</label>
    </div>
    <div class="card">
      <b>eBay quick check</b>
      <label>Worth selling at (item + shipping, $)</label><input id="s_ebth" type="number" inputmode="decimal" value="${s.ebayThreshold || 30}">
      <div class="muted small">One matching eBay sold result at or above this amount = selling potential.</div>
      <div class="small" style="margin-top:8px"><b>One-time bookmark setup (Chrome):</b> 1. Tap <b>Copy bookmark code</b>. 2. In Chrome, bookmark any page, then edit that bookmark: name it <b>JSR</b> and replace its URL with the copied code. On an eBay search opened with <b>Research on eBay</b>, tap the address bar, type <b>JSR</b> and tap the bookmark.</div>
      <button class="full" data-act="copybm" style="margin-top:8px">📋 Copy bookmark code</button>
    </div>
    <div class="card">
      <b>Price drops for unsold items</b>
      <label><input id="s_drops" type="checkbox"${s.priceDrops ? ' checked' : ''}> Suggest price reductions</label>
      <div class="row"><div><label>Every (days)</label><input id="s_every" type="number" value="${s.dropEveryDays}"></div><div><label>Drop (%)</label><input id="s_pct" type="number" value="${s.dropPercent}"></div></div>
      <label>Suggest donating after (days)</label><input id="s_give" type="number" value="${s.giveUpDays}">
      <div class="muted small">Valuable or collectible items get twice as long.</div>
    </div>
    <button class="primary full" data-act="savesettings">Save settings</button>

    <div class="card stack">
      <b>Backup &amp; restore</b>
      <div class="muted small">${S.items.length} items · ${S.storage.photos} photos${S.storage.screenshots ? ` · ${S.storage.screenshots} research screenshots` : ''} · ${gb.toFixed(2)} GB of ${S.storage.limitGB} GB safety limit. Your data lives in your private Cloudflare database and photo storage; a backup is a ZIP with everything (inventory + photos) you can keep on your phone or Google Drive.</div>
      <button class="full" data-act="backup">⬇️ Download backup ZIP</button>
      <button class="full" data-act="restore">⬆️ Restore from backup ZIP</button>
      <div id="bk" class="muted small"></div>
    </div>
    <div class="card stack">
      <b>Testing</b>
      <label><input id="s_test" type="checkbox"${s.testMode ? ' checked' : ''}> Test mode (mark new scans as TEST)</label>
      <button class="full" data-act="deltest">Delete all TEST items</button>
    </div>
    <div class="card stack">
      <b>Photo folder</b>
      <div class="muted small">Photos are saved to Pictures/Selling/001 - Item name/ so the eBay and Facebook apps can pick them.</div>
      <button class="full" data-act="folderpick">📁 Choose or change folder</button>
    </div>
    <button class="full" data-act="logout">Lock this phone (log out)</button>
    <details class="danger">
      <summary>Reset inventory</summary>
      <p class="small">Permanently deletes <b>every item</b>: photos stored in JunkSort, lots, listings, sales and donation records. Item numbers start again at #001.</p>
      <p class="small">Kept: your settings, passcode, marketplace choices, minimum selling value, AI budget and spending history.</p>
      <p class="small muted">Photos you already saved to your phone are not deleted. Rename the old Pictures/JunkSort folder (e.g. "JunkSort old") or delete it if you want a fresh start; JunkSort never overwrites files either way. Restoring an older backup later would bring the old items back.</p>
      <button class="full" data-act="backup">⬇️ Download a backup first</button>
      <label>Type RESET to confirm</label><input id="resetword" type="text" autocomplete="off" autocapitalize="characters">
      <button class="full dangerbtn" data-act="resetgo" style="margin-top:8px">Reset inventory</button>
      <div id="resetmsg" class="muted small"></div>
    </details>
    <p class="muted small">JunkSort ${APP_VERSION} · data format v${S.schema_version}</p>`;
}

// ---------------- actions ----------------
async function patch(id, body) {
  const r = await api('/api/items/' + id, { method: 'PATCH', json: body });
  if (current && current.id === id) current = r.item;
  await refresh(true);
  return r.item;
}

// eBay sold evidence that the item is worth selling (2.2.1).
function evidenceRisk(it) {
  if (!it || !it.ev || it.source !== 'ebay_evidence') return null;
  const min = (S && S.settings && S.settings.minNet) || 20;
  if (it.ev.low >= 0.75 * min || (it.net != null && it.net >= min)) {
    return `eBay sold evidence: ${it.ev.sales} exact sale${it.ev.sales === 1 ? '' : 's'} at ${it.ev.low === it.ev.high ? money2c(it.ev.low) : money2c(it.ev.low) + '–' + money2c(it.ev.high)}${it.net != null ? `, about ${money(it.net)} to you on eBay` : ''}.`;
  }
  return null;
}
function disposalRisk(it) {
  if (!it) return null;
  const ev = evidenceRisk(it);
  if (ev) return ev;
  if (!it.identified) return 'This item has not been identified yet.';
  if (['queued', 'running'].includes(it.research_state)) return 'Research on this item is still running.';
  if (it.verdict === 'blue') return 'The AI says this item needs more research.';
  if (it.idconf === 'low') return 'The AI is not sure what this item is.';
  if (it.collectible && it.collectible !== 'none') return 'The AI thinks this item could be collectible.';
  return null;
}

const DECIDE = { ready: { status: 'ready' }, keep: { status: 'keep' }, donate: { status: 'trash', trash_kind: 'donate' }, trash: { status: 'trash', trash_kind: 'trash' } };
const DECIDE_LABEL = { ready: 'SELL', keep: 'KEEP', donate: 'DONATE', trash: 'TRASH' };

async function decide(id, st, force) {
  const it = (current && current.id === id) ? current : S.items.find((i) => i.id === id);
  if (!force && (st === 'donate' || st === 'trash')) {
    const risk = disposalRisk(it);
    if (risk) {
      const evr = evidenceRisk(it);
      sheet(`<h2>${st === 'donate' ? 'Donate' : 'Trash'} ${pad(it.num)}?</h2>${evr
        ? `<div class="banner bad">⚠️ <b>${esc(evr)}</b> ${st === 'donate' ? 'Donating' : 'Trashing'} it may give that money away.</div>`
        : `<div class="banner warn">⚠️ ${esc(risk)} It might be worth more than it looks.</div>`}<div class="stack">
        ${evr ? `<button class="full primary" data-act="sellinstead" data-id="${id}">💵 Sell it instead</button>` : ''}
        ${evr ? '' : `<button class="full primary" data-act="researchfirst" data-id="${id}">🔎 Check its value first</button>`}
        <button class="full" data-act="decideforce" data-id="${id}" data-st="${st}">${st === 'donate' ? '🎁 Donate anyway' : '🗑️ Trash anyway'}</button>
        <button class="full" data-act="closesheet">Cancel</button></div>`);
      return;
    }
  }
  if (st === 'ready') watching.set(id, { num: it && it.num, since: Date.now() });
  await patch(id, DECIDE[st]);
  afterDecision(`Saved: ${DECIDE_LABEL[st]}${st === 'ready' ? '. Price and listing on the way' : ''}`);
}

// Bulk decisions: one consolidated warning instead of one per item.
async function bulkDecide(st, skipRisky) {
  const list = S.items.filter((x) => selected.has(x.id));
  let ids = list.map((x) => x.id);
  if (skipRisky === undefined && (st === 'donate' || st === 'trash')) {
    const risky = list.filter((x) => disposalRisk(x));
    if (risky.length) {
      sheet(`<h2>${DECIDE_LABEL[st]} ${list.length} items?</h2>
        ${list.filter((x) => evidenceRisk(x)).length ? `<div class="banner bad">⚠️ <b>${list.filter((x) => evidenceRisk(x)).length} have eBay sold evidence that they are worth selling:</b> ${list.filter((x) => evidenceRisk(x)).slice(0, 12).map((x) => `${pad(x.num)} (${x.ev.sales} sold ${money(x.ev.low)}${x.ev.high !== x.ev.low ? '–' + money(x.ev.high) : ''})`).join(', ')}</div>` : ''}
        <div class="banner warn">⚠️ ${risky.length} of them might be worth checking first (eBay sold evidence, not identified yet, still being priced, possibly collectible or flagged): ${risky.slice(0, 12).map((x) => pad(x.num)).join(', ')}${risky.length > 12 ? '…' : ''}</div>
        <div class="stack"><button class="full primary" data-act="bulkdecidego" data-st="${st}" data-skip="1">${DECIDE_LABEL[st]} the other ${list.length - risky.length}</button>
        <button class="full" data-act="bulkdecidego" data-st="${st}" data-skip="0">${DECIDE_LABEL[st]} all ${list.length}</button>
        <button class="full" data-act="closesheet">Cancel</button></div>`);
      return;
    }
  }
  if (skipRisky) ids = list.filter((x) => !disposalRisk(x)).map((x) => x.id);
  if (!ids.length) return toast('Nothing to change');
  let changed = 0, skipped = 0;
  for (let i = 0; i < ids.length; i += 25) {
    const r = await api('/api/bulk', { method: 'POST', json: { ids: ids.slice(i, i + 25), action: 'decide', ...DECIDE[st] } });
    changed += r.changed; skipped += r.skipped;
  }
  toast(`${changed} marked ${DECIDE_LABEL[st]}${skipped ? ` · ${skipped} skipped (listed, sold or in a lot)` : ''}`);
  selected.clear(); selectMode = false; await refresh('full'); renderItems();
}

function doneSheet(ids, kind) {
  // kind: donate | trash | mixed
  const last = localStorage.getItem('js_charity') || '';
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  if (kind === 'trash') return markDone(ids, {});
  sheet(`<h2>Mark ${ids.length > 1 ? ids.length + ' items' : 'item'} as donated</h2>
    <label>Donation date</label><input id="ddate" type="date" value="${today}">
    <label>Charity or place (optional)</label><input id="dchar" type="text" value="${esc(last)}" placeholder="e.g. Amvets">
    <div class="row" style="margin-top:10px"><button data-act="closesheet">Cancel</button><button class="primary" data-act="donego" data-ids="${ids.join(',')}">✅ Donated</button></div>`);
}

async function markDone(ids, extra) {
  let changed = 0;
  for (let i = 0; i < ids.length; i += 25) {
    const r = await api('/api/bulk', { method: 'POST', json: { ids: ids.slice(i, i + 25), action: 'done', ...extra } });
    changed += r.changed;
  }
  toast(`✅ ${changed} item${changed === 1 ? '' : 's'} done. Nice work.`);
  selected.clear(); selectMode = false;
  if (current && ids.includes(current.id)) current = await api('/api/items/' + current.id);
  await refresh('full'); render();
}

function deleteWarning(list) {
  const listed = list.filter((x) => (x.listed_on || []).length);
  const sold = list.filter((x) => x.status === 'sold');
  const lots = list.filter((x) => x.kind === 'bundle');
  let w = '';
  if (listed.length) w += `<div class="banner warn">Still posted on a marketplace: ${listed.map((x) => `${pad(x.num)} (${x.listed_on.map((k) => (MKT[k] || {}).name || k).join(', ')})`).join('; ')}. JunkSort can't remove those listings. Take them down in the marketplace app.</div>`;
  if (sold.length) w += `<div class="banner warn">${sold.length} sold item${sold.length > 1 ? 's' : ''}: the recorded sale${sold.length > 1 ? 's' : ''} will disappear from Progress.</div>`;
  if (lots.length) w += `<div class="banner info">Deleting a lot keeps its items (they become individual again).</div>`;
  return w;
}

function afterDecision(msg) {
  toast(msg);
  if (reviewMode) return nextReview(); // Ready to Review: straight on to the next item
  render(); // stay where you are; "‹ Back" returns to the list
}

async function runReset() {
  const msg = $('#resetmsg');
  try {
    let r;
    do {
      r = await api('/api/reset/step', { method: 'POST' });
      if (msg) msg.textContent = r.remaining ? `Deleting… ${r.remaining} items left` : '';
      toast(r.remaining ? `Resetting… ${r.remaining} left` : 'Reset finished', 1500);
    } while (!r.done);
    await refresh('full');
    toast('Inventory reset. Next item will be #001', 4000);
    location.hash = '#/scan'; render();
  } catch (e) {
    toast('Reset paused: ' + e.message + '. Tap "Finish reset" to continue.', 6000);
    await refresh('full'); render();
  }
}

// Remove anything still waiting to upload for items that no longer exist.
async function dropQueued(itemIds) {
  const set = new Set(itemIds);
  for (const e of await idb.all()) if (set.has(e.itemId)) await idb.del(e.photoId);
  pending = await idb.all();
}

async function copyText(text, label) {
  try { await navigator.clipboard.writeText(text); toast(label + ' copied'); }
  catch { sheet(`<h2>Copy</h2><textarea style="min-height:200px">${esc(text)}</textarea><button class="full" data-act="closesheet">Done</button>`); }
}

async function sharePhotos(it) {
  const photos = it.photo_list || [];
  if (!photos.length) return toast('No photos');
  toast('Preparing photos…');
  const files = [];
  try {
    for (let i = 0; i < photos.length; i++) {
      const b = await photoBlob(photos[i].id);
      files.push(new File([b], `JunkSort ${photoName(it, i).replace('.jpg', '')} ${safeName(it.title)}.jpg`, { type: 'image/jpeg' }));
    }
  } catch (e) {
    return toast('Couldn\'t load the photos (' + e.message + '). Nothing was shared. Try again.', 5000);
  }
  if (navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files, title: it.title }); } catch (e) { /* cancelled */ }
  } else {
    for (const f of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
  }
}

// ---------------- photo exports ----------------
// Android Chrome can't create gallery albums directly. What it can do:
//  1. "Save to a folder": the File System Access folder picker (supported on recent Chrome for
//     Android). You pick a folder once (e.g. Pictures), JunkSort writes JunkSort/002 - Name/002-01.jpg.
//  2. Downloads with clear names (JunkSort 002-01 Name.jpg) that land in the Download album.
//  3. A ZIP with the same folder layout (Samsung My Files can extract it into real folders).
//  4. The existing Share button (send straight to the eBay/Facebook/Vinted app).
const safeName = (t) => String(t || 'Item').replace(/[\\/:*?"<>|#%]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
const folderName = (it) => `${String(it.num).padStart(3, '0')} - ${safeName(it.title)}`;
const photoName = (it, i) => `${String(it.num).padStart(3, '0')}-${String(i + 1).padStart(2, '0')}.jpg`;

async function photoIdsFor(it) {
  if (it.photo_list) return it.photo_list.map((p) => p.id);
  const full = await api('/api/items/' + it.id);
  return (full.photo_list || []).map((p) => p.id);
}

// Exports are tracked per photo (by its ID), never by file name.
//  - Folder save (tested on the owner's S25: eBay and Facebook pickers see the folder): a
//    successful write proves the export, so photos are marked automatically.
//  - Download / ZIP / Share can't be verified: JunkSort asks "Did the photos save?" first.
// Fetch a stored photo; anything other than a real image (error page, missing photo,
// expired session) throws, so it can never be saved as a .jpg or marked as exported.
async function photoBlob(id) {
  const r = await fetch(photoSrc(id));
  if (!r.ok) throw new Error(`photo not available (HTTP ${r.status})`);
  const b = await r.blob();
  if (!b.size || !/^image\//.test(b.type || r.headers.get('Content-Type') || '')) throw new Error('photo not available');
  return b;
}

async function sha256(blob) {
  const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(d)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function exportPlan(mode, ids, onlyNew) {
  return api('/api/export/plan', { method: 'POST', json: { mode, ids, only_new: !!onlyNew } });
}

function exportPhotosSheet(list, label) {
  if (!list.length) return toast('Nothing selected');
  const ids = list.map((x) => x.id).join(',');
  const fs = 'showDirectoryPicker' in window;
  sheet(`<h2>${esc(label || `Save photos of ${list.length} item${list.length > 1 ? 's' : ''}`)}</h2><div class="stack">
    ${fs ? `<button class="full primary" data-act="exportgo" data-how="folder" data-ids="${ids}">📁 Save to phone folder</button>` : ''}
    <button class="full" data-act="exportgo" data-how="download" data-ids="${ids}">⬇️ Download photos</button>
    <button class="full" data-act="exportgo" data-how="zip" data-ids="${ids}">🗜️ One ZIP file</button>
    <button class="full" data-act="closesheet">Cancel</button></div>
    <p class="muted small">All photos of these items, including ones saved before. Your photos in JunkSort are never changed.</p>`);
}

let folderHandle = null; // remembered for this session; also stored on the phone for next time
async function getPhotoFolder(forcePick) {
  let root = forcePick ? null : (folderHandle || await idb.kvGet('sellingDir').catch(() => null));
  if (root && typeof root.queryPermission !== 'function') root = null;
  if (root) {
    let perm = await root.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
    if (perm !== 'granted') perm = await root.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
    if (perm !== 'granted') root = null;
  }
  if (!root) {
    root = await window.showDirectoryPicker({ id: 'junksort-photos', mode: 'readwrite', startIn: 'pictures' });
    await idb.kvSet('sellingDir', root).catch(() => {});
  }
  folderHandle = root;
  // 3.0: photos go to Pictures/Selling. Pick the Selling folder itself (or Pictures: Selling is used/made inside it).
  return root.name.toLowerCase() === 'selling' ? root : root.getDirectoryHandle('Selling', { create: true });
}

// 3.0: photos go to the Selling folder on their own, as soon as the item is identified (so its
// folder gets a real name). Only when the phone already allows it: never pops up a permission prompt.
let autoSaveAt = 0;
async function autoSavePhotos() {
  if (exporting || !('showDirectoryPicker' in window) || Date.now() - autoSaveAt < 15000) return;
  if (!sellingPhotosToExport()) return;
  const root = folderHandle || await idb.kvGet('sellingDir').catch(() => null);
  if (!root || typeof root.queryPermission !== 'function') return;
  if (await root.queryPermission({ mode: 'readwrite' }).catch(() => 'denied') !== 'granted') return;
  autoSaveAt = Date.now();
  folderHandle = root;
  exportPhotos('new', null, 'folder', { quiet: true });
}

function folderSetupSheet(then) {
  sheet(`<h2>📁 Choose your Selling folder (one time)</h2>
    <ol class="steps"><li>Tap <b>Choose folder</b>.</li><li>Open <b>Pictures</b>, then <b>Selling</b>.</li><li>Tap <b>Use this folder</b>, then <b>Allow</b>.</li></ol>
    <p class="small">Each item gets its own folder: <b>Pictures/Selling/001 - Item name/</b>. eBay and Facebook can pick photos from them. After this, photos save there automatically.</p>
    <p class="muted small">Why Android asks: a web app may only write to a folder you choose. JunkSort can't see any other files. Your phone may ask to allow it again after a restart.</p>
    <div class="row"><button data-act="closesheet">Cancel</button><button class="primary" data-act="folderpick" data-then="${esc(then || '')}">Choose folder</button></div>`);
}

async function fileExists(dir, name) {
  try { return await (await dir.getFileHandle(name)).getFile(); } catch (e) { return null; }
}

// Write one photo without ever overwriting a different file:
//  - same file name holds the SAME photo (hash matches) → nothing to write;
//  - name free → write it;  - name taken by something else → next free name "001-01 (2).jpg".
async function writePhoto(dir, baseName, blob, hash) {
  const stem = baseName.replace(/\.jpg$/i, '');
  for (let n = 1; n < 50; n++) {
    const name = n === 1 ? `${stem}.jpg` : `${stem} (${n}).jpg`;
    const existing = await fileExists(dir, name);
    if (existing) {
      if (existing.size === blob.size && (await sha256(existing)) === hash) return name; // already there
      continue;
    }
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable(); await w.write(blob); await w.close();
    return name;
  }
  throw new Error('Too many files with the same name');
}

let exporting = false;
async function exportPhotos(mode, ids, how, opts = {}) {
  if (exporting) return;
  if (how === 'folder' && !('showDirectoryPicker' in window)) how = 'download';
  if (how === 'folder' && !folderHandle && !(await idb.kvGet('sellingDir').catch(() => null)) && !exportPhotos.setupShown) {
    exportPhotos.setupShown = true;
    exportPhotos.pending = { mode, ids, how, opts };
    return folderSetupSheet('resume');
  }
  exporting = true;
  const marks = [], folders = {};
  let done = 0, failed = 0, total = 0;
  const flushMarks = async () => {
    if (!marks.length && !Object.keys(folders).length) return;
    await api('/api/export/done', { method: 'POST', json: { photos: marks.splice(0), folders: { ...folders } } });
  };
  try {
    const plan = await exportPlan(mode, ids, opts.onlyNew);
    total = plan.items.reduce((a, x) => a + x.photos.length, 0);
    if (!total && opts.item) {
      const it = opts.item, n = (it.photo_list || []).filter((p) => p.own !== false).length;
      if (!n) { toast('This item has no photos yet'); return; }
      sheet(`<h2>Photos of ${pad(it.num)} are already saved</h2>
        <p class="small">All ${n} photo${n === 1 ? ' is' : 's are'} in <b>Pictures/Selling${it.export_folder ? '/' + esc(it.export_folder) : ''}</b>. eBay and Facebook can pick them from there.</p>
        <div class="stack"><button class="full" data-act="exportgo" data-how="folder" data-ids="${it.id}">📁 Save them again (if you deleted them from the phone)</button>
        <button class="full" data-act="closesheet">OK</button></div>
        <p class="muted small">Saving again never makes duplicates: a photo already in the folder is left as is.</p>`);
      return;
    }
    if (!total) {
      if (opts.quiet) return;
      toast(plan.waiting ? `${plan.waiting} selling item${plan.waiting > 1 ? 's are' : ' is'} still being identified. Export them a little later.` : 'No new photos to save', 4000);
      return;
    }
    if (how === 'folder') {
      const base = await getPhotoFolder(false);
      for (const it of plan.items) {
        const folderName = it.folder || `${String(it.num).padStart(3, '0')} - ${safeName(it.title)}`;
        const dir = await base.getDirectoryHandle(folderName, { create: true });
        folders[it.id] = folderName;
        const used = it.photos.length;
        for (let i = 0; i < used; i++) {
          const p = it.photos[i];
          try {
            const blob = await photoBlob(p.id);
            const hash = await sha256(blob);
            const want = p.export_name && p.export_hash === hash ? p.export_name.split('/').pop() : `${String(it.num).padStart(3, '0')}-${String((p.pos ?? i) + 1).padStart(2, '0')}.jpg`;
            const name = await writePhoto(dir, want, blob, hash);
            marks.push({ id: p.id, item_id: p.item_id, name: `${folderName}/${name}`, hash });
            done++;
          } catch (e) { failed++; }
          if (marks.length >= 10) await flushMarks();
          if (!opts.quiet) toast(`Saved ${done} of ${total}…`, 1200);
        }
      }
      await flushMarks();
      toast(`📁 Saved ${done} photo${done === 1 ? '' : 's'} to Pictures/Selling${failed ? ` · ${failed} failed (not marked, try again)` : ''}`, 5000);
    } else {
      // Download / ZIP: can't confirm the phone kept them, so ask before marking.
      const files = [];
      for (const it of plan.items) {
        const folderName = it.folder || `${String(it.num).padStart(3, '0')} - ${safeName(it.title)}`;
        it.photos.forEach((p, i) => files.push({ p, it, folderName, n: `${String(it.num).padStart(3, '0')}-${String((p.pos ?? i) + 1).padStart(2, '0')}` }));
      }
      if (how === 'zip') {
        const zw = new JSZipLite.ZipWriter();
        for (const f of files) { await zw.add(`JunkSort/${f.folderName}/${f.n}.jpg`, await photoBlob(f.p.id)); done++; }
        const a = document.createElement('a'); a.href = URL.createObjectURL(zw.finish());
        a.download = `JunkSort-photos-${new Date().toISOString().slice(0, 10)}.zip`; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      } else {
        for (const f of files) {
          const blob = await photoBlob(f.p.id);
          const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
          a.download = `JunkSort ${f.n} ${safeName(f.it.title)}.jpg`; a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 10000);
          done++; await new Promise((r) => setTimeout(r, 350));
        }
      }
      exportPhotos.confirm = { files: files.map((f) => ({ id: f.p.id, item_id: f.p.item_id })), folders: Object.fromEntries(files.map((f) => [f.it.id, f.folderName])) };
      sheet(`<h2>Did the ${done} photo${done === 1 ? '' : 's'} save?</h2><p class="small">${how === 'zip' ? 'Check Downloads for the ZIP file.' : 'Check the Download album in your Gallery.'} Answer <b>Yes</b> only if they're there; otherwise they'll be offered again next time.</p>
        <div class="row"><button data-act="exportno">No</button><button class="primary" data-act="exportyes">Yes, they saved</button></div>`);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') toast('Cancelled. Nothing was marked as saved');
    else if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) {
      folderHandle = null;
      sheet(`<h2>The phone didn't allow saving</h2><p class="small">Android asks permission for each folder an app can write to, and may ask again after a restart. Nothing was marked as saved${done ? ` (except the ${done} photo${done === 1 ? '' : 's'} written before it stopped)` : ''}.</p>
        <ol class="steps"><li>Tap <b>Choose folder</b>.</li><li>Open <b>Pictures</b>, then <b>Selling</b>.</li><li>Tap <b>Use this folder</b>, then <b>Allow</b>.</li></ol>
        <div class="row"><button data-act="closesheet">Not now</button><button class="primary" data-act="folderpick">Choose folder</button></div>`);
    }
    else toast('Saving photos stopped: ' + (e.message || e) + '. Photos not saved are offered again next time', 5000);
    try { await flushMarks(); } catch (x) { /* only successful writes were queued */ }
  } finally {
    exporting = false;
    await refresh(true);
    if (location.hash.startsWith('#/item/') && current) { current = await api('/api/items/' + current.id).catch(() => current); render(); }
  }
}

// ---------------- Progress (from inventory records only, no AI) ----------------
// Physical counts use real items (a lot's items count individually); money from a lot
// sale is counted once, on the lot. Test items and deleted items are left out.
function progressNumbers() {
  const all = (S ? S.items : []).filter((x) => !x.is_test);
  const lots = new Map(all.filter((x) => x.kind === 'bundle').map((x) => [x.id, x]));
  const things = all.filter((x) => x.kind !== 'bundle');
  const eff = (x) => (x.bundle_id && lots.get(x.bundle_id)) || x;   // a lot's decision applies to its items
  const n = { scanned: things.length, awaiting: 0, toSell: 0, toDonate: 0, toTrash: 0, kept: 0, donated: 0, discarded: 0, sold: 0 };
  let rLow = 0, rHigh = 0, rKnown = 0, rUnknown = 0;
  for (const x of things) {
    const e = eff(x);
    let cleared = false;
    if (e.status === 'sold') { n.sold++; cleared = true; }
    else if (e.status === 'keep') n.kept++;
    else if (e.status === 'trash' && e.done) { isDonate(e) ? n.donated++ : n.discarded++; cleared = true; }
    else if (e.status === 'trash') isDonate(e) ? n.toDonate++ : n.toTrash++;
    else if (['ready', 'listed'].includes(e.status)) n.toSell++;
    else n.awaiting++;
    if (cleared) {
      const lo = x.original_price ?? x.retail_low, hi = x.original_price ?? x.retail_high ?? x.retail_low;
      if (lo != null) { rLow += lo; rHigh += hi; rKnown++; } else rUnknown++;
    }
  }
  n.cleared = n.sold + n.donated + n.discarded;
  // Money: lots and loose items only (never a lot's items), so nothing is counted twice.
  const sellers = all.filter((x) => !x.bundle_id);
  const potential = sellers.filter((x) => ['ready', 'listed'].includes(x.status) && !x.archived).reduce((a, x) => a + (x.net != null ? x.net : (x.price || 0)), 0);
  const soldOnes = sellers.filter((x) => x.status === 'sold');
  const gross = soldOnes.reduce((a, x) => a + (x.sold_price || 0), 0);
  const expenses = soldOnes.reduce((a, x) => a + (x.sold_expenses || 0), 0);
  return { n, retail: { low: rLow, high: rHigh, known: rKnown, unknown: rUnknown }, potential, gross, expenses };
}

const roundMoney = (v) => { const r = v >= 1000 ? 50 : 10; return '$' + (Math.round(v / r) * r).toLocaleString(); };

function renderProgress() {
  setTab('scan');
  const { n, retail, potential, gross, expenses } = progressNumbers();
  // Only show lines that have something in them (less to read).
  const row = (label, val, f, always) => (val || always ? `<a class="prow" href="#/items" data-act="gofilter" data-f="${f}"><span>${label}</span><b>${val}</b></a>` : '');
  view.innerHTML = `
    <div class="row" style="align-items:center"><a href="#/scan" class="linkbtn" style="flex:none">‹ Back</a><h1 style="flex:1;margin:0">Progress</h1></div>
    <div class="bigstat"><b>${n.cleared}</b> item${n.cleared === 1 ? '' : 's'} cleared out<div class="muted small">sold, donated or discarded</div></div>
    <div class="card plist">
      ${row('Scanned', n.scanned, 'all', true)}
      ${row('Waiting for a decision', n.awaiting, 'awaiting', true)}
      ${row('To sell', n.toSell, 'sell')}${row('To donate', n.toDonate, 'donate')}${row('To trash', n.toTrash, 'trash')}
      ${row('Kept', n.kept, 'kept')}${row('Donated', n.donated, 'donated')}${row('Discarded', n.discarded, 'discarded')}${row('Sold', n.sold, 'sold')}
    </div>
    <div class="card">
      <b>Original value of what you've cleared</b>
      <div class="bigmoney">${retail.known ? (Math.abs(retail.high - retail.low) < 1 ? `about ${roundMoney(retail.low)}` : `about ${roundMoney(retail.low)}–${roundMoney(retail.high)}`) : '—'}</div>
      <div class="muted small">Rough estimate of what these things cost new (your own amounts where you entered them, otherwise AI estimates)${retail.unknown ? `; ${retail.unknown} item${retail.unknown === 1 ? '' : 's'} with unknown value not included` : ''}. Not what you actually spent, not money you can get back, not a donation value.</div>
    </div>
    <div class="card">
      <div class="prow"><span>Sales recorded</span><b>${money(gross)}</b></div>
      ${expenses ? `<div class="prow"><span>After the expenses you entered</span><b>${money(gross - expenses)}</b></div>` : '<div class="muted small">Before any fees or costs you haven\'t entered.</div>'}
      <div class="prow" style="margin-top:6px"><span>Still to sell (estimate)</span><b>~${money(potential)}</b></div>
      <div class="muted small">Estimated money from items you're selling. Not earned until they sell.</div>
    </div>
    <p class="muted small">Test items aren't counted. Items in a lot are counted one by one; a lot's sale is counted once.</p>`;
}

// ---------------- printable lists & CSV (no AI) ----------------
function listRows(list) {
  return list.map((it) => ({
    num: pad(it.num), name: it.title + (it.kind === 'bundle' && it.members ? ` (lot: ${it.members.map(pad).join(', ')})` : ''),
    status: it.status === 'trash' ? (it.trash_kind === 'donate' ? 'Donate' : it.trash_kind === 'trash' ? 'Trash' : 'Trash/Donate') + (it.done ? ' ✓' : '')
      : it.status === 'keep' ? 'Keep' + (it.done ? ' ✓' : '') : (CAT_LABEL[it.cat] || it.status),
    market: it.platform || '', price: it.status === 'sold' ? it.sold_price : (it.price ?? it.high ?? null),
    net: it.status === 'sold' ? (it.sold_price || 0) - (it.sold_expenses || 0) : it.net, location: it.location || '', photo: it.photo
  }));
}

const DONATION_DISCLAIMER = 'These records are provided for personal organization and reference only. They are not tax advice, do not establish deductible donation values, and are not sufficient on their own for tax filing. Retain applicable receipts and supporting documentation, and consult a qualified tax professional regarding your individual circumstances.';

function renderPrint() {
  const list = filteredItems(); // items inside a lot are never in these lists, so nothing is counted twice
  $('#tabs').hidden = true;
  if (filter === 'donated') {
    // Donation list: no prices, no retail estimates (see disclaimer).
    view.innerHTML = `<div class="printpage">
      <div class="noprint row" style="margin-bottom:10px"><a class="btn" href="#/items">‹ Back</a><button class="primary" data-act="doprint">🖨️ Print / Save PDF</button><button data-act="csv">CSV</button></div>
      <h1>Donation record${donYear ? ' ' + donYear : ''}</h1>
      <div class="muted small">Printed ${new Date().toLocaleDateString()} · ${list.length} item${list.length === 1 ? '' : 's'}</div>
      <p class="disclaimer"><b>Donation recordkeeping disclaimer.</b> ${DONATION_DISCLAIMER}</p>
      <table class="ptable"><thead><tr><th>#</th><th></th><th>Item</th><th>Condition</th><th>Date donated</th><th>Charity</th></tr></thead>
      <tbody>${list.map((it) => `<tr><td>${pad(it.num)}</td><td>${it.photo ? `<img src="${photoSrc(it.photo)}" alt="">` : ''}</td><td>${esc(it.title)}</td><td>${esc(it.condition || '')}</td><td>${esc(it.donated_on || '')}</td><td>${esc(it.charity || '')}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="6"><b>${list.length} item${list.length === 1 ? '' : 's'}</b></td></tr></tfoot></table></div>`;
    return;
  }
  const rows = listRows(list);
  const totPrice = rows.reduce((a, r) => a + (Number(r.price) || 0), 0), totNet = rows.reduce((a, r) => a + (Number(r.net) || 0), 0);
  view.innerHTML = `<div class="printpage">
    <div class="noprint row" style="margin-bottom:10px"><a class="btn" href="#/items">‹ Back</a><button class="primary" data-act="doprint">🖨️ Print / Save PDF</button><button data-act="csv">CSV</button></div>
    <h1>JunkSort: ${esc(CAT_LABEL[filter] || 'Items')}</h1>
    <div class="muted small">${new Date().toLocaleDateString()} · ${rows.length} item${rows.length === 1 ? '' : 's'}${query ? ` · search "${esc(query)}"` : ''}</div>
    <table class="ptable"><thead><tr><th>✓</th><th>#</th><th></th><th>Item</th><th>Status</th><th>Marketplace</th><th class="r">Price / value</th><th class="r">Est. net</th><th>Location</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td><span class="pbox"></span></td><td>${r.num}</td><td>${r.photo ? `<img src="${photoSrc(r.photo)}" alt="">` : ''}</td><td>${esc(r.name)}</td><td>${esc(r.status)}</td><td>${esc(r.market)}</td><td class="r">${r.price != null ? money(r.price) : '—'}</td><td class="r">${r.net != null ? money(r.net) : '—'}</td><td>${esc(r.location)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td colspan="6"><b>Total: ${rows.length} item${rows.length === 1 ? '' : 's'}</b></td><td class="r"><b>${money(totPrice)}</b></td><td class="r"><b>${money(totNet)}</b></td><td></td></tr></tfoot></table>
    <p class="muted small">Values are estimates unless sold. Items inside a lot are listed only as the lot.</p></div>`;
}

function downloadCSV(list) {
  let head, body;
  if (filter === 'donated') {
    head = ['Number', 'Item', 'Condition', 'Date donated', 'Charity'];
    body = list.map((it) => [pad(it.num), it.title, it.condition || '', it.donated_on || '', it.charity || '']);
    body.push([], ['Disclaimer: ' + DONATION_DISCLAIMER]);
  } else {
    const rows = listRows(list);
    head = ['Number', 'Item', 'Status', 'Marketplace', 'Price or value', 'Est. net', 'Location'];
    body = rows.map((r) => [r.num, r.name, r.status, r.market, r.price ?? '', r.net ?? '', r.location]);
  }
  const csv = [head].concat(body).map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `JunkSort-${filter}${filter === 'donated' && donYear ? '-' + donYear : ''}-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function backup() {
  const out = $('#bk');
  try {
    out.textContent = 'Collecting inventory…';
    let offset = 0, items = [], photos = [], settings = null, exported_at = null, schema_version = null, sessions = [], evidence = [], checks = [];
    while (offset != null) {
      const page = await api('/api/export?offset=' + offset);
      if (page.settings) { settings = page.settings; exported_at = page.exported_at; schema_version = page.schema_version; }
      items = items.concat(page.items); photos = photos.concat(page.photos);
      sessions = sessions.concat(page.research_sessions || []); evidence = evidence.concat(page.evidence || []);
      checks = checks.concat(page.ebay_checks || []);
      offset = page.next;
    }
    const parse = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v);
    for (const it of items) { it.ai_id = parse(it.ai_id); it.ai_val = parse(it.ai_val); it.listing = parse(it.listing); delete it.summary; }
    const zw = new JSZipLite.ZipWriter();
    const csvRows = [['Number', 'Title', 'Status', 'Condition', 'Asking', 'Est. net', 'Marketplace', 'Location', 'Scanned', 'Listed', 'Sold price', 'Expenses', 'Test']];
    for (const it of items) {
      const v = it.ai_val || {}, d = it.ai_id || {};
      csvRows.push([it.num, it.user_title || v.identified_as || d.title || '', it.status, it.condition || '', it.ask_price ?? v.list_price ?? '', v.est_net ?? '',
        v.recommended_platform || d.suggested_platform || '', it.location || '', new Date(it.created_at).toISOString().slice(0, 10),
        it.listed_at ? new Date(it.listed_at).toISOString().slice(0, 10) : '', it.sold_price ?? '', it.sold_expenses ?? '', it.is_test ? 'yes' : '']);
    }
    const missing = [];
    let i = 0;
    for (const p of photos) {
      i++; out.textContent = `Adding photos ${i} of ${photos.length}…`;
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        try {
          const r = await fetch(photoSrc(p.id));
          if (r.ok) { await zw.add(`photos/${p.item_id}/${String(p.pos).padStart(2, '0')}_${p.id}.jpg`, await r.blob()); ok = true; }
        } catch (e) { /* retry */ }
      }
      if (!ok) missing.push(p);
    }
    // eBay research screenshots: their own folder, never mixed with item photos.
    let j = 0;
    for (const e of evidence) {
      j++; out.textContent = `Adding research screenshots ${j} of ${evidence.length}…`;
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        try {
          const r = await fetch(evSrc(e.id));
          if (r.ok) { await zw.add(`evidence/${e.item_id}/${e.session_id}/${String(e.pos).padStart(2, '0')}_${e.id}.jpg`, await r.blob()); ok = true; }
        } catch (err) { /* retry */ }
      }
      if (!ok) missing.push({ ...e, evidence: true });
    }
    for (const x of sessions) x.result = typeof x.result === 'string' ? (() => { try { return JSON.parse(x.result); } catch { return null; } })() : x.result;
    await zw.add('inventory.json', JSON.stringify({ app: 'JunkSort', schema_version, exported_at, settings, items, photos, research_sessions: sessions, evidence, ebay_checks: checks.map((c) => ({ ...c, results: typeof c.results === 'string' ? (() => { try { return JSON.parse(c.results); } catch { return null; } })() : c.results })), missing_photos: missing.map((m) => m.id) }, null, 1));
    await zw.add('inventory.csv', csvRows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n'));
    if (missing.length) await zw.add('MISSING-PHOTOS.txt', `This backup is INCOMPLETE: ${missing.length} photo(s) could not be downloaded.\r\n` + missing.map((m) => m.id).join('\r\n'));
    const blob = zw.finish();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `JunkSort-backup-${new Date().toISOString().slice(0, 10)}${missing.length ? '-INCOMPLETE' : ''}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    out.innerHTML = missing.length
      ? `<b style="color:var(--red)">Backup INCOMPLETE:</b> ${missing.length} of ${photos.length + evidence.length} photos/screenshots could not be downloaded. Check your connection and run the backup again.`
      : `Backup saved to Downloads: ${items.length} items, ${photos.length} photos${evidence.length ? `, ${evidence.length} research screenshots` : ''} (${(blob.size / 1024 ** 2).toFixed(1)} MB). Keep a copy somewhere safe, e.g. Google Drive.`;
  } catch (e) { out.textContent = 'Backup failed, nothing was saved: ' + e.message; }
}

let restoreFailed = []; // photos that did not upload, kept for "Retry"
async function uploadRestorePhotos(list, out) {
  const failed = [];
  let n = 0, ok = 0;
  for (const e of list) {
    n++; out.textContent = `Restoring photos ${n} of ${list.length}…`;
    let done = false, why = '';
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      try {
        const r = await fetch(e.sessionId
          ? `/api/items/${e.itemId}/evidence/${e.photoId}?restore=1&session=${encodeURIComponent(e.sessionId)}&pos=${e.pos}${e.created ? '&created=' + e.created : ''}`
          : `/api/items/${e.itemId}/photos/${e.photoId}?restore=1&pos=${e.pos}`, {
          method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' }, body: await e.entry.blob()
        });
        if (r.ok) done = true;
        else { why = (await r.json().catch(() => ({}))).error || ('HTTP ' + r.status); if (r.status < 500 && r.status !== 429) break; }
      } catch (err) { why = err.message; }
    }
    if (done) ok++; else failed.push({ ...e, why });
  }
  return { ok, failed };
}

async function restore(file) {
  const out = $('#bk');
  try {
    out.textContent = 'Reading backup…';
    const entries = await JSZipLite.readZip(file);
    const inv = entries.find((e) => e.name === 'inventory.json');
    if (!inv) throw new Error('inventory.json not found in the ZIP');
    const data = JSON.parse(await (await inv.blob()).text());
    if (data.app !== 'JunkSort') throw new Error('Not a JunkSort backup');
    let added = 0, updated = 0, skipped = 0;
    for (let i = 0; i < data.items.length; i += 50) {
      out.textContent = `Restoring items ${i + 1}–${Math.min(i + 50, data.items.length)} of ${data.items.length}…`;
      const r = await api('/api/import', { method: 'POST', json: { items: data.items.slice(i, i + 50), settings: i === 0 ? data.settings : undefined } });
      added += r.added; updated += r.updated; skipped += r.skipped;
    }
    // Research sessions (2.2+ backups) before their screenshots.
    const ses = data.research_sessions || [];
    for (let i = 0; i < ses.length; i += 100) await api('/api/import', { method: 'POST', json: { items: [], research_sessions: ses.slice(i, i + 100) } });
    const qcs = data.ebay_checks || []; // eBay quick checks (2.3+ backups)
    for (let i = 0; i < qcs.length; i += 200) await api('/api/import', { method: 'POST', json: { items: [], ebay_checks: qcs.slice(i, i + 200) } });
    const list = [];
    for (const e of entries) {
      const m = e.name.match(/^photos\/([^/]+)\/(\d+)_([^/]+)\.jpg$/i);
      if (m) list.push({ itemId: m[1], pos: parseInt(m[2], 10), photoId: m[3], entry: e });
      const v = e.name.match(/^evidence\/([^/]+)\/([^/]+)\/(\d+)_([^/]+)\.jpg$/i);
      if (v) list.push({ itemId: v[1], sessionId: v[2], pos: parseInt(v[3], 10), photoId: v[4], entry: e, created: ((data.evidence || []).find((x) => x.id === v[4]) || {}).created_at });
    }
    const res = await uploadRestorePhotos(list, out);
    restoreFailed = res.failed;
    showRestoreResult(out, `Items: ${added} added, ${updated} updated${skipped ? `, ${skipped} kept (your current copy was newer)` : ''}.`, res.ok, list.length, data.missing_photos);
    await refresh('full');
  } catch (e) { out.textContent = 'Restore stopped: ' + e.message + '. It is safe to run the restore again.'; }
}

function showRestoreResult(out, itemsLine, ok, total, missingInBackup) {
  out.innerHTML = `${esc(itemsLine)}<br>Photos: <b>${ok} of ${total}</b> restored.` +
    (restoreFailed.length ? `<br><b style="color:var(--red)">${restoreFailed.length} photo(s) failed</b> (${esc(restoreFailed[0].why)}). <button class="chip" data-act="retryrestore">Retry failed photos</button>` : '') +
    (missingInBackup && missingInBackup.length ? `<br>Note: this backup was already missing ${missingInBackup.length} photo(s).` : '');
}

$('#zipInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) restore(f); });

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const key = busyKey(el);
  if (inflight.has(key) || el.classList.contains('busy')) { e.preventDefault(); return; } // already working on it
  const act = el.dataset.act;
  const async_ = el.tagName === 'BUTTON' && BUSY_LABEL[act] || act === 'cond' || act === 'works';
  const retryData = { ...el.dataset }; delete retryData.label;
  if (async_) { inflight.add(key); setBusy(el, true); }
  try { await handleAction(e, el); }
  catch (err) {
    const msg = (err && err.message) || String(err);
    const offline = !navigator.onLine || /failed to fetch|network/i.test(msg);
    toast(`${offline ? 'No connection. Nothing was saved' : "Couldn't finish: " + msg}.`, 6000, async_ ? () => {
      const again = [...document.querySelectorAll('[data-act]')].find((b) => Object.keys(retryData).every((k) => b.dataset[k] === retryData[k]) && !b.closest('#toast'));
      if (again) again.click(); else toast('Open the item again and retry');
    } : null);
    if (act === 'cond' || act === 'works') render(); // put the chips back to what was really saved
  } finally {
    if (async_) { inflight.delete(key); document.querySelectorAll('button.busy').forEach((b) => { if (busyKey(b) === key) setBusy(b, false); }); }
  }
});

async function handleAction(e, el) {
  const act = el.dataset.act, id = el.dataset.id;
  const it = current;
  {
    switch (act) {
      case 'sellmode': { const r = await api('/api/settings', { method: 'PUT', json: { sellMode: el.dataset.m } }); S.settings = r.settings; return render(); }
      case 'review': reviewSkip.clear(); return nextReview();
      case 'skip': if (current) reviewSkip.add(current.id); return nextReview();
      case 'scan': return (S && S.settings.camera === 'batch') ? openBatchCamera() : openCamera(null, false); // phone camera unless batch chosen in Settings
      case 'gallery': return openCamera(null, true);
      case 'addphoto': return openCamera(id, false);
      case 'addgallery': return openCamera(id, true);
      case 'decide': return decide(id, el.dataset.st);
      case 'sellinstead': sheet(null); return decide(id, 'ready');
      case 'tkpick': sheet(null); await patch(id, { status: 'trash', trash_kind: el.dataset.k || null }); return afterDecision(el.dataset.k === 'donate' ? 'Saved: DONATE' : el.dataset.k === 'trash' ? 'Saved: TRASH' : 'Saved: TRASH / DONATE');
      case 'sellphotos': sheet(null); openCamera(id, false, 'listing'); return;
      case 'sellskip': sheet(null); return afterDecision('Saved: SELL');
      case 'researchfirst': {
        sheet(null);
        await api(`/api/items/${id}/run`, { method: 'POST', json: { kind: 'research' } });
        toast('Researching. Decide when it finishes'); await refresh(); return render();
      }
      case 'closesheet': return sheet(null);
      case 'filter': filter = el.dataset.f; return renderItems();
      case 'tk': await patch(it.id, { trash_kind: el.dataset.k }); return render();
      case 'cond': case 'works': {
        el.parentElement.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === el));
        const body = act === 'cond' ? { condition: el.dataset.c, ...(el.dataset.c === 'For parts' ? { works: 'no' } : {}) } : { works: el.dataset.w };
        if (act === 'cond' && el.dataset.c === it.condition) return;
        if (act === 'works' && el.dataset.w === (it.works || 'unknown')) return;
        await patch(it.id, body);
        toast('Saved', 1200); return render();
      }
      case 'setstatus': await patch(it.id, { status: el.dataset.st, ...(el.dataset.st === 'listed' && $('#ask') && $('#ask').value ? { ask_price: $('#ask').value } : {}) }); toast('Saved'); return render();
      case 'dropped': await patch(it.id, { ask_price: el.dataset.p }); toast('Price updated'); return render();
      case 'rename': {
        sheet(`<h2>Correct the name</h2><p class="muted small">Tip: tap the 🎤 on your keyboard to dictate.</p><input id="nm" type="text" value="${esc(it.user_title || it.title)}">
          <div class="row" style="margin-top:10px"><button data-act="closesheet">Cancel</button><button class="primary" data-act="savename">Save</button></div>
          <p class="muted small">After saving, use "Research again" so prices match the corrected name.</p>`);
        setTimeout(() => $('#nm') && $('#nm').focus(), 50); return;
      }
      case 'savename': { const v = $('#nm').value.trim(); sheet(null); await patch(it.id, { user_title: v || null }); return render(); }
      case 'savenotes': await patch(it.id, { location: $('#loc').value, user_notes: $('#notes').value, ...($('#origp') ? { original_price: $('#origp').value } : {}) }); toast('Saved'); return render();
      case 'toggletest': await patch(it.id, { is_test: !it.is_test }); return render();
      case 'run': {
        const r = await api(`/api/items/${(it && it.id) || id}/run`, { method: 'POST', json: { kind: el.dataset.kind } });
        current = r.item;
        watching.set(r.item.id, { num: r.item.num, since: Date.now() });
        toast(el.dataset.kind === 'refresh' ? 'Updating price & listing…' : el.dataset.kind === 'identify' ? 'Identifying again…' : 'Research started');
        await refresh(true); schedule(); return render();
      }
      case 'decideforce': sheet(null); return decide(id, el.dataset.st, true);
      case 'bulkdecide': return bulkDecide(el.dataset.st);
      case 'bulkdecidego': sheet(null); return bulkDecide(el.dataset.st, el.dataset.skip === '1');
      case 'markdonated': return doneSheet([it.id], 'donate');
      case 'markdiscarded': return markDone([it.id], {});
      case 'bulkdone': {
        const list = S.items.filter((x) => selected.has(x.id) && x.status === 'trash' && !x.done && !x.bundle_id);
        if (!list.length) return toast('Select items marked Donate or Trash');
        const don = list.filter(isDonate).map((x) => x.id), tr = list.filter((x) => !isDonate(x)).map((x) => x.id);
        if (tr.length) await markDone(tr, {});
        if (don.length) return doneSheet(don, 'donate');
        return;
      }
      case 'donego': {
        const ids = el.dataset.ids.split(','), d = $('#ddate').value, ch = $('#dchar').value.trim();
        if (ch) localStorage.setItem('js_charity', ch);
        sheet(null); return markDone(ids, { donated_on: d, charity: ch });
      }
      case 'donyear': donYear = el.dataset.y; return renderItems();
      case 'resetgo': {
        if (($('#resetword').value || '').trim().toUpperCase() !== 'RESET') return toast('Type RESET to confirm');
        if (!confirm('Delete every item and its photos permanently? This cannot be undone.')) return;
        // Photos still waiting on this phone belong to the old inventory: clear them first.
        for (const e of await idb.all()) await idb.del(e.photoId);
        pending = []; lastScanned = null; current = null;
        await api('/api/reset/start', { method: 'POST', json: { confirm: 'RESET' } });
        return runReset();
      }
      case 'resetcontinue': return runReset();
      case 'bulkdelete': {
        const list = S.items.filter((x) => selected.has(x.id));
        sheet(`<h2>Delete ${list.length} item${list.length > 1 ? 's' : ''} permanently?</h2>${deleteWarning(list)}
          <p class="small">Their photos and records are removed for good (your AI spending history is kept). This can't be undone.</p>
          <div class="row"><button data-act="closesheet">Cancel</button><button class="dangerbtn" data-act="bulkdeletego">Delete ${list.length}</button></div>`);
        return;
      }
      case 'bulkdeletego': {
        sheet(null);
        const ids = [...selected]; let n = 0;
        for (let i = 0; i < ids.length; i += 25) n += (await api('/api/bulk', { method: 'POST', json: { ids: ids.slice(i, i + 25), action: 'delete' } })).changed;
        await dropQueued(ids);
        toast(`Deleted ${n}`); selected.clear(); selectMode = false; await refresh('full'); return renderItems();
      }
      case 'delete': {
        sheet(`<h2>Delete ${pad(it.num)} permanently?</h2>${deleteWarning([it])}
          <p class="small">${esc(it.title)}: its photos and records are removed for good (your AI spending history is kept). This can't be undone.</p>
          <div class="row"><button data-act="closesheet">Cancel</button><button class="dangerbtn" data-act="deletego">Delete</button></div>`);
        return;
      }
      case 'deletego': {
        sheet(null);
        await api('/api/items/' + it.id, { method: 'DELETE' }); await dropQueued([it.id]);
        current = null; toast('Deleted'); await refresh('full'); location.hash = '#/items'; return;
      }
      case 'olddelete':
        if (!confirm(`Delete ${pad(it.num)} and its photos? This cannot be undone.`)) return;
        await api('/api/items/' + it.id, { method: 'DELETE' }); current = null; toast('Deleted'); await refresh(true); location.hash = '#/items'; return;
      case 'photomenu': {
        const pid = el.dataset.pid, i = Number(el.dataset.i), n = it.photo_list.length;
        sheet(`<h2>Photo ${i + 1} of ${n}</h2><div class="stack">
          <button class="full" data-act="view" data-pid="${pid}">🔍 View full size</button>
          ${i > 0 ? `<button class="full" data-act="mainphoto" data-pid="${pid}">⭐ Make main photo</button>` : ''}
          <div class="row">${i > 0 ? `<button data-act="move" data-pid="${pid}" data-d="-1">◀ Move left</button>` : ''}${i < n - 1 ? `<button data-act="move" data-pid="${pid}" data-d="1">Move right ▶</button>` : ''}</div>
          <button class="full" data-act="replacephoto" data-pid="${pid}">📷 Replace (retake)</button>
          <button class="full" data-act="delphoto" data-pid="${pid}" style="color:var(--red)">Delete photo</button>
          <button class="full" data-act="closesheet">Close</button></div>`);
        return;
      }
      case 'ebayopen': {
        const kw = ($('#ebkw') && $('#ebkw').value || '').trim();
        if (!kw) return toast('Enter search keywords first');
        const cur = (it.research_sessions || [])[0];
        // Reuse a search that has no screenshots yet and the same keywords; otherwise start a new one.
        const sid = cur && !cur.shots.length && !cur.result && cur.keywords === kw ? cur.id : uuid();
        const link = productResearchUrl(kw);
        window.open(link, '_blank', 'noopener'); // opened first, inside the tap, so the browser allows it
        try { const r = await api(`/api/items/${it.id}/research`, { method: 'POST', json: { id: sid, keywords: kw, url: link } }); current = r.item; render(); }
        catch (e) { toast(e.message); }
        return;
      }
      case 'qcopen': return qcOpen(it);
      case 'qcth': {
        const v = prompt('Worth selling at ($, item + shipping):', String((S.settings && S.settings.ebayThreshold) || 30));
        if (v == null) return;
        if (!(Number(v) > 0)) return toast('Enter an amount above $0');
        const r = await api('/api/settings', { method: 'PUT', json: { ebayThreshold: v } }); S.settings = r.settings; toast('Threshold saved'); return render();
      }
      case 'itemmode': await patch(it.id, { sell_mode: el.dataset.m }); return render();
      case 'qcdel': {
        try { const r = await api('/api/ebay-check/' + encodeURIComponent(el.dataset.cid), { method: 'DELETE' }); if (r.item) current = r.item; } catch (e) { toast(e.message); }
        return render();
      }
      case 'ebaykw': { const inp = $('#ebkw'); if (inp) { inp.value = el.dataset.kw; inp.focus(); } return toast('Keywords updated. Tap "Open eBay Product Research".'); }
      case 'evadd': evTarget = el.dataset.sid; $('#evInput').value = ''; return $('#evInput').click();
      case 'evanalyze': {
        try { const r = await api(`/api/research/${el.dataset.sid}/analyze`, { method: 'POST' }); current = r.item; toast('Reading your screenshots…'); }
        catch (e) { toast(e.message); }
        render(); schedule(); return;
      }
      case 'evdelses': {
        if (!confirm('Delete this search and its screenshots? Its results are removed too.')) return;
        const r = await api(`/api/research/${el.dataset.sid}`, { method: 'DELETE' }); current = r.item; return render();
      }
      case 'evshot': {
        const eid = el.dataset.eid;
        sheet(`<img src="${evSrc(eid)}" style="width:100%;border-radius:12px" alt="">
          <div class="stack"><button class="full" data-act="evdelshot" data-eid="${eid}" style="color:var(--red)">Delete screenshot</button>
          <button class="full" data-act="closesheet">Close</button></div>`);
        return;
      }
      case 'evdelshot': {
        sheet(null);
        const r = await api(`/api/evidence/${el.dataset.eid}`, { method: 'DELETE' }); current = r.item; toast('Screenshot deleted. Tap Analyze again to update the results.'); return render();
      }
      case 'view': {
        sheet(null);
        const v = document.createElement('div'); v.className = 'viewer'; v.innerHTML = `<img src="${photoSrc(el.dataset.pid)}" alt="">`;
        v.onclick = () => v.remove(); document.body.appendChild(v); return;
      }
      case 'mainphoto': case 'move': {
        const ids = it.photo_list.map((p) => p.id); const pid = el.dataset.pid; const i = ids.indexOf(pid);
        ids.splice(i, 1);
        if (act === 'mainphoto') ids.unshift(pid); else ids.splice(i + Number(el.dataset.d), 0, pid);
        sheet(null);
        const r = await api(`/api/items/${it.id}/photo-order`, { method: 'POST', json: { ids } }); current = r.item; await refresh(true); return render();
      }
      case 'delphoto': {
        sheet(null);
        if (it.photo_list.length === 1 && !confirm('Delete the only photo of this item?')) return;
        const r = await api('/api/photos/' + el.dataset.pid, { method: 'DELETE' }); current = r.item; await refresh(true); return render();
      }
      case 'replacephoto': {
        sheet(null);
        await api('/api/photos/' + el.dataset.pid, { method: 'DELETE' });
        current = await api('/api/items/' + it.id); render(); return openCamera(it.id, false);
      }
      case 'copy': {
        const l = (it.listings || {})[listingKey]; const price = $('#ask') && $('#ask').value ? Number($('#ask').value) : it.price;
        if (el.dataset.what === 'title') return copyText($('#lt') ? $('#lt').value.trim() : l.title, 'Title');
        if (el.dataset.what === 'desc') return copyText($('#ld') ? $('#ld').value : l.description, 'Description');
        return copyText(`${l.title}\n\n${price ? 'Price: ' + money(price) + '\n\n' : ''}${l.description}`, 'Listing');
      }
      case 'sharephotos': return sharePhotos(it);
      case 'openmarket': {
        const p = ((it.listings || {})[listingKey] || {}).platform || (MKT[listingKey] || {}).name || it.platform || '';
        const hit = MARKET_URLS.find(([re]) => re.test(p));
        window.open(hit ? hit[1] : 'https://www.facebook.com/marketplace/create/item', '_blank'); return;
      }
      case 'editlisting': {
        const l = (it.listings || {})[listingKey];
        sheet(`<h2>Edit listing</h2><label>Title</label><input id="lt" type="text" value="${esc(l.title)}"><label>Description</label><textarea id="ld" style="min-height:220px">${esc(l.description)}</textarea>
          <div class="row" style="margin-top:10px"><button data-act="closesheet">Cancel</button><button class="primary" data-act="savelisting">Save</button></div>`);
        return;
      }
      case 'savelisting': { const t = $('#lt').value, d = $('#ld').value; sheet(null); await patch(it.id, { listing: { key: listingKey, title: t, description: d } }); return render(); }
      case 'sold': {
        const where = [...new Set([...(it.listed_on || []), ...Object.keys(it.listings || {})])];
        sheet(`<h2>Record sale ${pad(it.num)}</h2>${where.length ? `<label>Sold on</label><select id="son">${where.map((k) => `<option value="${k}">${esc((MKT[k] || {}).name || k)}</option>`).join('')}<option value="">Somewhere else</option></select>` : ''}<label>Sold for ($)</label><input id="sp" type="number" inputmode="decimal" value="${it.sold_price ?? ''}">
          <label>Selling expenses ($, fees/shipping/packaging)</label><input id="se" type="number" inputmode="decimal" value="${it.sold_expenses ?? ''}">
          <div class="row" style="margin-top:10px"><button data-act="closesheet">Cancel</button><button class="primary" data-act="savesold">Save</button></div>`);
        setTimeout(() => $('#sp') && $('#sp').focus(), 50); return;
      }
      case 'savesold': {
        const sp = $('#sp').value, se = $('#se').value, son = $('#son') ? $('#son').value : null;
        sheet(null);
        const r = await api('/api/items/' + it.id, { method: 'PATCH', json: { status: 'sold', sold_price: sp, sold_expenses: se || 0, sold_on: son || null } });
        current = r.item; await refresh(true);
        const others = (r.remove_from || []).filter((k) => k !== son);
        if (others.length) {
          sheet(`<h2>🎉 Sold! Now remove the other listings</h2><p>${pad(it.num)} is still posted on:</p><div class="stack">${others.map((k) => `<a class="btn full" target="_blank" rel="noopener" href="${esc(MARKET_HOME[k] || '#')}">Open ${esc((MKT[k] || {}).name || k)} to remove it</a>`).join('')}
            <button class="full" data-act="closesheet">Done</button></div>`);
        } else toast('Sale recorded 🎉. Moved to Sold (archive)');
        return render();
      }
      case 'ltab': listingKey = el.dataset.k; return render();
      case 'undosale': {
        if (!confirm(`Undo the sale of ${pad(it.num)}? The recorded amount is removed${it.kind === 'bundle' ? ' and the lot\'s items go back into the lot' : ''}.`)) return;
        await patch(it.id, { undo_sale: true }); toast('Sale undone'); return render();
      }
      case 'genlisting': {
        const ex = (it.listings || {})[el.dataset.k];
        if (ex && ex.title && !confirm('Replace this title and description with a new one? Your edits will be lost.')) return;
        const r = await api(`/api/items/${it.id}/run`, { method: 'POST', json: { kind: 'listing', platform: el.dataset.k } });
        current = r.item; listingKey = el.dataset.k; watching.set(r.item.id, { num: r.item.num, since: Date.now() });
        toast('Writing listing…'); await refresh(true); schedule(); return render();
      }
      case 'choosemkt': { await patch(it.id, { chosen_platform: el.dataset.k }); listingKey = el.dataset.k; toast('Marketplace changed'); return render(); }
      case 'listedon': { await patch(it.id, { listed_on_add: el.dataset.k }); toast('Marked as listed'); return render(); }
      case 'unlisted': { await patch(it.id, { listed_on_remove: el.dataset.k }); return render(); }
      case 'done': return doneSheet([it.id], isDonate(it) ? 'donate' : 'trash');
      case 'undone': { await patch(it.id, { done: false }); return render(); }
      case 'archive': { await patch(it.id, { archived: !it.archived }); toast(it.archived ? 'Restored to active' : 'Archived'); return render(); }
      case 'lotfromsuggest': case 'makelot': {
        const ids = act === 'makelot' ? [...selected] : [it.id, ...[...document.querySelectorAll('.lotpick:checked')].map((c) => c.value)];
        if (ids.length < 2) return toast('Pick at least one more item');
        const r = await api('/api/bundles', { method: 'POST', json: { ids } });
        selected.clear(); selectMode = false; current = r.item; await refresh('full');
        toast('Lot created. Pricing it now'); location.hash = '#/item/' + r.item.id; return;
      }
      case 'lotadd': { const ids = [...document.querySelectorAll('.lotpick:checked')].map((c) => c.value); if (!ids.length) return; const r = await api('/api/bundles/' + it.id, { method: 'PATCH', json: { add: ids } }); current = r.item; await refresh(true); return render(); }
      case 'lotremove': { const r = await api('/api/bundles/' + it.id, { method: 'PATCH', json: { remove: [el.dataset.id] } }); current = r.item; await refresh(true); return render(); }
      case 'lotsplit': {
        if (!confirm('Split this lot? Its items become individual again (nothing is deleted).')) return;
        await api('/api/bundles/' + it.id, { method: 'DELETE' }); current = null; await refresh('full'); toast('Lot split'); location.hash = '#/items'; return;
      }
      case 'gofilter': { e.preventDefault(); filter = el.dataset.f; location.hash = '#/items'; return renderItems(); }
      case 'phonecam': {
        if (S && S.settings.camera === 'phone') return openBatchCamera();
        return openCamera(null, false);
      }
      case 'shutter': return camShot(false);
      case 'camsame': return camShot(true);
      case 'camclose': return closeBatchCamera();
      case 'camsell': return camToggleSell();
      case 'selectmode': selectMode = !selectMode; selected.clear(); return renderItems();
      case 'toggleselect': { e.preventDefault(); selected.has(id) ? selected.delete(id) : selected.add(id); return renderItems(); }
      case 'selectall': filteredItems().forEach((x) => selected.add(x.id)); return renderItems();
      case 'selectnone': selected.clear(); return renderItems();
      case 'bulk': {
        const a = el.dataset.a;
        const r = await api('/api/bulk', { method: 'POST', json: { ids: [...selected], action: a } });
        toast(`${r.changed} updated${r.skipped ? `, ${r.skipped} skipped${a === 'done' ? ' (only Trash/Donate and Keep items can be marked done)' : ''}` : ''}`);
        selected.clear(); selectMode = false; await refresh('full'); return renderItems();
      }
      case 'exportsel': { const list = S.items.filter((x) => selected.has(x.id)); return exportPhotosSheet(list); }
      case 'exportnew': return exportPhotos('new', null, 'folder');
      case 'exportitem': return exportPhotosSheet([it], `Save photos of ${pad(it.num)}`);
      case 'itemphotos': {
        if (!('showDirectoryPicker' in window)) return exportPhotosSheet([it], `Save photos of ${pad(it.num)}`);
        return exportPhotos('items', [it.id], 'folder', { onlyNew: true, item: it });
      }
      case 'exportgo': { sheet(null); return exportPhotos('items', (el.dataset.ids || '').split(','), el.dataset.how); } // all photos again (same files are reused, never duplicated)
      case 'folderpick': {
        sheet(null);
        try { await getPhotoFolder(true); toast('Folder set. Photos will go to Pictures/Selling'); } catch (e) { if (e.name !== 'AbortError') toast(e.message); return; }
        if (el.dataset.then === 'resume' && exportPhotos.pending) { const p = exportPhotos.pending; exportPhotos.pending = null; return exportPhotos(p.mode, p.ids, p.how, p.opts); }
        return render();
      }
      case 'exportyes': {
        sheet(null); const c = exportPhotos.confirm; exportPhotos.confirm = null;
        if (c) { for (let i = 0; i < c.files.length; i += 150) await api('/api/export/done', { method: 'POST', json: { photos: c.files.slice(i, i + 150), folders: c.folders } }); }
        toast('Marked as saved'); await refresh(true); return render();
      }
      case 'exportno': sheet(null); exportPhotos.confirm = null; toast('Not marked. They will be offered again'); return;
      case 'listmenu': {
        sheet(`<h2>${esc(CAT_LABEL[filter] || 'Items')}: ${filteredItems().length} items</h2><div class="stack">
          <button class="full" data-act="print">🖨️ ${filter === 'donated' ? 'Print donation record' : 'Print / save as PDF'}</button>
          <button class="full" data-act="csv">📄 Download CSV (spreadsheet)</button>
          <button class="full" data-act="exportlist">📁 Save photos of these items</button>
          <button class="full" data-act="closesheet">Close</button></div>`);
        return;
      }
      case 'print': sheet(null); location.hash = '#/print'; return;
      case 'csv': sheet(null); return downloadCSV(filteredItems());
      case 'exportlist': sheet(null); return exportPhotosSheet(filteredItems());
      case 'doprint': return window.print();
      case 'savesettings': {
        const v = (x) => $(x).value;
        const r = await api('/api/settings', { method: 'PUT', json: {
          budget: v('#s_budget'), zip: v('#s_zip'), city: v('#s_city'), region: v('#s_region'), minNet: v('#s_min'),
          marketPref: v('#s_mpref'), camera: v('#s_cam'), freeShipping: $('#s_free').checked, markets: Object.fromEntries([...document.querySelectorAll('.s_mkt')].map((c) => [c.value, c.checked])),
          idQuality: v('#s_q'), autoResearch: $('#s_auto').checked, priceDrops: $('#s_drops').checked, dropEveryDays: v('#s_every'),
          dropPercent: v('#s_pct'), giveUpDays: v('#s_give'), testMode: $('#s_test').checked, ebayThreshold: v('#s_ebth')
        } });
        S.settings = r.settings; toast('Settings saved'); await refresh('full'); return renderSettings();
      }
      case 'copybm': return copyText(QC_BOOKMARK, 'Bookmark code');
      case 'backup': return backup();
      case 'retryrestore': {
        const out = $('#bk'); const res = await uploadRestorePhotos(restoreFailed, out);
        const total = restoreFailed.length; restoreFailed = res.failed;
        showRestoreResult(out, 'Retry finished.', res.ok, total); await refresh('full'); return;
      }
      case 'restore': $('#zipInput').value = ''; return $('#zipInput').click();
      case 'deltest': {
        if (!confirm('Delete every item marked TEST, with its photos?')) return;
        let total = 0, r;
        do { r = await api('/api/test-items', { method: 'DELETE' }); total += r.deleted; } while (r.deleted > 0);
        toast(`Deleted ${total} test items`); await refresh('full'); return render();
      }
      case 'logout': token = ''; localStorage.removeItem('js_token'); return renderLogin();
    }
  }
}

// Save the asking price when the field loses focus.
document.addEventListener('change', async (e) => {
  if (e.target.id === 'ask' && current) {
    const k = e.target.dataset.k, main = e.target.dataset.main === '1';
    try { await patch(current.id, main ? { ask_price: e.target.value } : { listing_price: { key: k, price: e.target.value } }); toast('Asking price saved'); } catch (err) { toast(err.message); }
  }
});

// ---------------- polling ----------------
function computeTotals() {
  const t = { ready: 0, potential: 0, received: 0, researching: 0 };
  for (const it of S.items) {
    if (it.cat === 'ready') t.ready++;
    if ((it.cat === 'ready' || it.cat === 'listed') && !it.is_test && !it.archived) t.potential += (it.net != null ? it.net : (it.price || 0));
    if (it.cat === 'sold' && !it.is_test) t.received += (it.sold_price || 0) - (it.sold_expenses || 0);
    if (['queued', 'running', 'budget'].includes(it.research_state) && isActive(it)) t.researching++;
  }
  S.totals = t;
}

let lastFull = 0;
async function refresh(force) {
  if (!token) return;
  try {
    // Full reload on start, after restores and every 5 minutes; otherwise only changes.
    if (!S || force === 'full' || Date.now() - lastFull > 5 * 60000) {
      S = await api('/api/state');
      lastFull = Date.now();
    } else {
      const d = await api('/api/state?since=' + (S.now - 3000));
      const byId = new Map(S.items.map((i) => [i.id, i]));
      for (const it of d.changed) byId.set(it.id, it);
      for (const id of d.deleted) byId.delete(id);
      S = { ...S, ...d, items: [...byId.values()].sort((a, b) => b.num - a.num) };
      delete S.changed; delete S.deleted;
    }
    computeTotals();
    const onItem = (location.hash || '').match(/^#\/item\/(.+)$/);
    if (onItem && current && current.id === onItem[1]) {
      const sum = S.items.find((i) => i.id === current.id);
      if (sum && (sum.updated_at !== current.updated_at || force)) current = await api('/api/items/' + current.id);
    }
    if (watching.size) await checkWatched();
  } catch (e) { return; }
  autoSavePhotos().catch(() => {});
  const active = document.activeElement;
  const typing = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
  if (!typing && $('#sheet').hidden && !document.querySelector('.viewer') && !cam && !/^#\/(settings|print)/.test(location.hash || '')) render();
}

function schedule() {
  clearTimeout(pollTimer);
  const busy = pending.length || watching.size || (S && S.items.some((i) => ['queued', 'running'].includes(i.research_state))) ||
    (current && (current.jobs || []).some((j) => ['queued', 'submitted', 'finishing'].includes(j.state)));
  pollTimer = setTimeout(async () => {
    if (document.visibilityState === 'visible') { if (pending.length) await flushOutbox(); else await refresh(); }
    schedule();
  }, busy ? 4000 : 30000);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { refresh(); schedule(); } });

// ---------------- start ----------------
(async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  try { pending = await idb.all(); } catch { pending = []; }
  if (!location.hash) history.replaceState(null, '', '#/scan');
  if (!token) return renderLogin();
  render();
  await refresh();
  flushOutbox();
  schedule();
})();
