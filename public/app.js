/* JunkSort phone app. Snap it. Price it. Sort it. Sell it or get rid of it. */
'use strict';

const APP_VERSION = '2.0.1';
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
  ['active', 'All active'], ['processing', 'Processing'], ['awaiting', 'Awaiting decision'], ['needs_info', 'Needs more info'],
  ['bundle', 'Worth bundling'], ['todo', 'To do'], ['ready', 'Ready to sell'], ['listed', 'Listed'], ['overdue', '⏰ Price drop due'],
  ['trash', 'Trash / Donate'], ['keep', 'Keep'], ['archived', 'Archived'], ['sold', 'Sold']
];
const CAT_LABEL = Object.fromEntries(CATS.concat([['researching', 'Processing'], ['in_bundle', 'In a lot']]));
const MKT = {
  ebay: { name: 'eBay', ships: true }, facebook: { name: 'Facebook Marketplace', ships: false }, vinted: { name: 'Vinted', ships: true },
  mercari: { name: 'Mercari', ships: true }, poshmark: { name: 'Poshmark', ships: true }, craigslist: { name: 'Craigslist', ships: false }, offerup: { name: 'OfferUp', ships: false }
};
const mktKey = (name) => { const n = String(name || '').toLowerCase(); return Object.keys(MKT).find((k) => n.includes(k === 'facebook' ? 'facebook' : k)) || null; };
const isActive = (it) => !it.archived && it.cat !== 'in_bundle' && it.cat !== 'sold';
// Which filter an item belongs to (an item can match several).
function inFilter(it, f) {
  switch (f) {
    case 'active': return isActive(it);
    case 'processing': return isActive(it) && it.status === 'new' && (['queued', 'running', 'budget', 'failed'].includes(it.research_state));
    case 'todo': return isActive(it) && ['ready', 'trash', 'keep'].includes(it.status);
    case 'overdue': return isOverdue(it);
    case 'archived': return it.archived && it.cat !== 'sold' && it.cat !== 'in_bundle';
    case 'sold': return it.cat === 'sold';
    default: return isActive(it) && it.cat === f;
  }
}
const MARKET_HOME = { ebay: 'https://www.ebay.com/mys/active', facebook: 'https://www.facebook.com/marketplace/you/selling', vinted: 'https://www.vinted.com/member/items', mercari: 'https://www.mercari.com/mypage/listings/', poshmark: 'https://poshmark.com/closet', craigslist: 'https://accounts.craigslist.org/login/home', offerup: 'https://offerup.com/' };
const CONDITIONS = ['New', 'Like new', 'Good', 'Fair', 'Poor', 'Untested', 'For parts'];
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
        const q = new URLSearchParams();
        if (e.create) q.set('create', '1');
        if (e.purpose) q.set('purpose', e.purpose);
        if (e.batch) q.set('batch', '1');
        const r = await fetch(`/api/items/${e.itemId}/photos/${e.photoId}?${q}`, {
          method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' }, body: e.blob
        });
        if (r.status === 401) { renderLogin(); return; }
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          if (r.status === 507 || r.status === 413) { toast(data.error || 'Upload refused'); await idb.del(e.photoId); }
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
    <div class="camtop"><span id="camCount">0 items this session</span><button class="camclose" data-act="camclose">Done</button></div>
    <div class="cambar">
      <button class="camsame" data-act="camsame" disabled>+ Same<br>item</button>
      <button class="shutter" data-act="shutter" aria-label="Take photo of a new item"></button>
      <div class="camthumb"></div>
    </div>
    <div class="camhint">Tap the big button for each NEW item. Use "+ Same item" for an extra photo (label, model number) of the item you just shot.</div>`;
  document.body.appendChild(el);
  const video = el.querySelector('video');
  video.srcObject = stream;
  const track = stream.getVideoTracks()[0];
  let imageCapture = null;
  try { if (window.ImageCapture) imageCapture = new ImageCapture(track); } catch (e) { imageCapture = null; }
  cam = { el, stream, video, imageCapture, count: 0, lastItem: null, busy: false };
}

async function camShot(same) {
  if (!cam || cam.busy) return;
  cam.busy = true;
  const f = cam.el.querySelector('.flash'); f.classList.add('on'); setTimeout(() => f.classList.remove('on'), 120);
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
    const itemId = newItem ? uuid() : cam.lastItem;
    await idb.put({ photoId: uuid(), itemId, create: newItem, batch: true, blob: small, ts: Date.now() });
    if (newItem) { cam.count++; cam.lastItem = itemId; lastScanned = itemId; }
    cam.el.querySelector('#camCount').textContent = `${cam.count} item${cam.count === 1 ? '' : 's'} this session${newItem ? '' : ' · photo added'}`;
    cam.el.querySelector('.camsame').disabled = false;
    cam.el.querySelector('.camthumb').style.backgroundImage = `url(${URL.createObjectURL(small)})`;
    pending = await idb.all();
    flushOutbox();
  } catch (e) { toast('Photo failed: ' + e.message); }
  cam.busy = false;
}

function closeBatchCamera() {
  if (!cam) return;
  cam.stream.getTracks().forEach((t) => t.stop());
  cam.el.remove();
  const n = cam.count; cam = null;
  if (n) toast(`${n} item${n === 1 ? '' : 's'} saved. They are being identified in the background.`);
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
  // From the Scan button each gallery photo becomes its own item; for "Add photos" all attach to one item.
  for (const f of files) {
    const blob = await compress(f);
    const itemId = target ? target.itemId : uuid();
    await idb.put({ photoId: uuid(), itemId, create: !target, purpose: target ? target.purpose : null, blob, ts: Date.now() });
    if (!target) lastScanned = itemId;
  }
  toast(target ? 'Photo added' : files.length > 1 ? `${files.length} items saved` : 'Saved. Identifying…');
  pending = await idb.all();
  render();
  flushOutbox();
}
$('#camInput').addEventListener('change', (e) => handleFiles([...e.target.files]));
$('#galInput').addEventListener('change', (e) => handleFiles([...e.target.files]));

// ---------------- helpers ----------------
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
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

function render() {
  if (!token) return renderLogin();
  $('#tabs').hidden = false;
  const h = location.hash || '#/scan';
  const m = h.match(/^#\/item\/(.+)$/);
  if (m) return renderItem(m[1]);
  if (h.startsWith('#/items')) return renderItems();
  if (h.startsWith('#/print')) return renderPrint();
  if (h.startsWith('#/settings')) return renderSettings();
  return renderScan();
}
window.addEventListener('hashchange', () => { current = null; render(); window.scrollTo(0, 0); });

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
  if ((S.schema_version || 1) < 2) out += `<div class="banner bad">JunkSort is being updated. Close the app and reopen it in a few minutes.</div>`;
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
  let line = researchLine(it) || (it.cat ? esc(CAT_LABEL[it.cat] || '') : '');
  if (it.kind === 'bundle') line = `📦 Lot of ${(it.members || []).length} · ${line}`;
  if (it.listed_on && it.listed_on.length && it.status === 'listed') line += ' · on ' + it.listed_on.map((k) => (MKT[k] || {}).name || k).join(', ');
  const sel = selectMode ? `<span class="selbox${selected.has(it.id) ? ' on' : ''}">${selected.has(it.id) ? '✓' : ''}</span>` : '';
  const attrs = selectMode ? `href="#" data-act="toggleselect" data-id="${it.id}"` : `href="#/item/${it.id}"`;
  return `<a class="li${selectMode && selected.has(it.id) ? ' picked' : ''}" ${attrs}>${sel}${img}<div class="t"><b><span class="num">${pad(it.num)}</span> ${esc(it.title)}</b>
    <div class="muted small">${line} ${it.is_test ? '<span class="badge test">TEST</span>' : ''} ${isOverdue(it) ? '<span class="badge v-yellow">⏰ price drop due</span>' : ''}${it.done ? ' ✅ done' : ''}</div></div>
    <div class="p">${it.status === 'sold' ? money(it.sold_price) : (it.low != null || it.high != null ? range(it.low, it.high) : '')}<div>${it.verdict && VERDICT[it.verdict] ? VERDICT[it.verdict].icon : ''}</div></div></a>`;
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

function renderScan() {
  setTab('scan');
  const items = S ? S.items : [];
  const latest = lastScanned ? items.find((i) => i.id === lastScanned) : null;
  const recent = items.filter((i) => i.id !== lastScanned && isActive(i)).slice(0, 8);
  const q = queueCounts();
  const up = new Set(pending.filter((p) => p.create).map((p) => p.itemId)).size;
  const chip = (n, label, f, cls = '') => (n ? `<a class="chip qchip ${cls}" href="#/items" data-act="gofilter" data-f="${f}"><b>${n}</b> ${label}</a>` : '');
  const anyQ = up || q.identifying || q.researching || q.review || q.needs || q.failed || q.budget;
  view.innerHTML = `
    ${banners()}
    <button class="scanbtn" data-act="scan"><span class="big">📷</span>SCAN ITEMS</button>
    <div class="row"><button class="linkbtn" data-act="gallery">from gallery</button><button class="linkbtn" data-act="phonecam">${S && S.settings.camera === 'phone' ? 'batch camera' : 'phone camera app'}</button></div>
    ${anyQ ? `<div class="card"><b>Queue</b><div class="chips">
      ${up ? `<span class="chip qchip"><b>${up}</b> uploading</span>` : ''}
      ${chip(q.identifying, 'identifying', 'processing')}${chip(q.researching, 'researching', 'processing')}
      ${chip(q.review, 'ready to review', 'awaiting', 'on')}${chip(q.needs, 'need more photos', 'needs_info')}
      ${chip(q.failed, 'failed: retry', 'processing', 'warnchip')}${chip(q.budget, 'waiting for budget', 'processing')}
    </div><div class="muted small">Keep scanning; everything is processed in the background, even if you close the app.</div></div>` : ''}
    <div id="latest">${latest && !latest.bundle_id ? latestCard(latest) : ''}</div>
    ${recent.length ? `<h2>Recent</h2><div class="list">${recent.map(rowHTML).join('')}</div>` : (!latest && !pending.length ? '<p class="muted">Tap SCAN ITEMS and photograph your items one after another. JunkSort numbers and saves each one instantly and identifies them in the background. Review them whenever you are ready.</p>' : '')}
  `;
}

function latestCard(it) {
  const working = ['queued', 'running'].includes(it.research_state);
  return `<div class="card">
    <div class="row" style="align-items:center">
      ${it.photo ? `<img src="${photoSrc(it.photo)}" style="flex:none;width:96px;height:96px;object-fit:cover;border-radius:12px" alt="">` : ''}
      <div><div class="num">${pad(it.num)} ${it.is_test ? '<span class="badge test">TEST</span>' : ''}</div><div class="big-title">${esc(it.title)}</div>
      <div class="muted small">${researchLine(it)}</div></div>
    </div>
    ${verdictBadge(it.verdict)}
    ${it.low != null || it.high != null ? `<div class="prices">
      <div><small>${it.preliminary ? 'Preliminary estimate' : 'Estimated value'}</small><b>${range(it.low, it.high)}</b></div>
      <div><small>Best place</small><b style="font-size:16px">${esc(it.platform || '—')}</b></div></div>` : ''}
    ${decideButtons(it)}
    <div class="row"><a class="btn" href="#/item/${it.id}">Details${working ? ' (updating)' : ''}</a><button data-act="addphoto" data-id="${it.id}">📷 Add photos</button></div>
  </div>`;
}

function decideButtons(it) {
  if (it.bundle_id) {
    return `<div class="banner info">📦 This item is part of a lot${it.bundle ? ` (${pad(it.bundle.num)})` : ''}. Sell, keep or split it from the lot's page so it is never sold or counted twice.
      ${it.bundle ? `<a class="btn full" style="margin-top:8px" href="#/item/${it.bundle.id}">Open the lot</a>` : ''}</div>`;
  }
  const on = (s) => (it.status === s ? ' on' : '');
  return `<div class="decide">
    <button class="d-trash${on('trash')}" data-act="decide" data-st="trash" data-id="${it.id}"><span class="ic">🗑️</span>TRASH /<br>DONATE</button>
    <button class="d-sell${on('ready') || on('listed') || on('sold')}" data-act="decide" data-st="ready" data-id="${it.id}"><span class="ic">💵</span>SELL</button>
    <button class="d-keep${on('keep')}" data-act="decide" data-st="keep" data-id="${it.id}"><span class="ic">🏠</span>KEEP</button>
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
  if (S && !S.totals) computeTotals();
  const t = S ? S.totals : { ready: 0, potential: 0, received: 0, researching: 0 };
  view.innerHTML = `
    <h1>My Items</h1>
    <div class="totals">
      <div><b>${t.ready}</b><small>Ready to sell</small></div>
      <div><b>${money(t.potential)}</b><small>Estimated potential (net)</small></div>
      <div><b>${money(t.received)}</b><small>Money received</small></div>
      <div><b>${t.researching}</b><small>Awaiting research</small></div>
    </div>
    <div style="margin-top:12px"><input id="q" type="search" placeholder="Search name, model or #number" value="${esc(query)}"></div>
    <div class="chips hscroll">${CATS.filter(([k]) => k === 'active' || k === filter || counts[k]).map(([k, l]) => `<button class="chip${filter === k ? ' on' : ''}" data-act="filter" data-f="${k}">${l} ${counts[k] || 0}</button>`).join('')}</div>
    <div class="row toolbar">
      <select id="sortSel" aria-label="Sort">
        ${[['newest', 'Newest first'], ['oldest', 'Oldest first'], ['number', 'Item number'], ['high', 'Highest value'], ['low', 'Lowest value']].map(([k, l]) => `<option value="${k}"${sortBy === k ? ' selected' : ''}>${l}</option>`).join('')}
      </select>
      <button class="smallbtn" data-act="selectmode">${selectMode ? 'Cancel' : 'Select'}</button>
      <button class="smallbtn" data-act="listmenu">⋯ Print / export</button>
    </div>
    ${selectMode ? `<div class="row" style="margin:6px 0"><button class="smallbtn" data-act="selectall">Select all ${shown.length}</button><button class="smallbtn" data-act="selectnone">Clear</button></div>` : ''}
    <div class="list">${shown.map(rowHTML).join('') || '<p class="muted">Nothing here.</p>'}</div>
    ${selectMode ? bulkBar() : ''}`;
  const qi = $('#q');
  qi.oninput = () => { query = qi.value; const pos = qi.selectionStart; renderItems(); const n = $('#q'); n.focus(); n.setSelectionRange(pos, pos); };
  $('#sortSel').onchange = (e) => { sortBy = e.target.value; renderItems(); };
}

function bulkBar() {
  const n = selected.size;
  return `<div class="bulkbar"><div class="muted small">${n} selected</div><div class="bulkbtns">
    <button data-act="bulk" data-a="done" ${n ? '' : 'disabled'}>✅ Done</button>
    <button data-act="bulk" data-a="archive" ${n ? '' : 'disabled'}>🗄️ Archive</button>
    <button data-act="bulk" data-a="restore" ${n ? '' : 'disabled'}>↩️ Restore</button>
    <button data-act="makelot" ${n >= 2 ? '' : 'disabled'}>📦 Make lot</button>
    <button data-act="exportsel" ${n ? '' : 'disabled'}>📁 Photos</button>
  </div></div>`;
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
  const est = val ? 'Estimate based on online research' : 'Preliminary AI estimate (no online research yet)';
  const lot = it.kind === 'bundle';
  const working = ['queued', 'running'].includes(it.research_state);
  const anyListingStale = Object.values(it.listings || {}).some((l) => l.stale && l.title);
  const showListings = ['ready', 'listed', 'sold'].includes(it.status) || Object.values(it.listings || {}).some((l) => l.title);

  view.innerHTML = `
    <div class="row" style="align-items:center"><a href="#/items" class="linkbtn" style="flex:none">‹ Back</a><div class="right num">${pad(it.num)} ${it.is_test ? '<span class="badge test">TEST</span>' : ''} ${it.archived ? '<span class="badge">ARCHIVED</span>' : ''}</div></div>
    ${photos.length ? `<img class="hero" src="${photoSrc(photos[0].id)}" data-act="view" data-pid="${photos[0].id}" alt="">` : ''}
    <div class="strip">${photos.map((p, i) => `<div class="thumb${i === 0 ? ' sel' : ''}"><img src="${photoSrc(p.id)}" data-act="${p.own === false ? 'view' : 'photomenu'}" data-pid="${p.id}" data-i="${i}" alt="">${p.from_num ? `<span class="thumbnum">${pad(p.from_num)}</span>` : ''}</div>`).join('')}</div>
    <button class="primary full" data-act="addphoto" data-id="${it.id}">📷 ADD MORE PHOTOS</button>
    <div class="row"><button class="linkbtn" data-act="addgallery" data-id="${it.id}">add from gallery</button></div>

    <div class="big-title" data-act="rename" style="cursor:pointer">${esc(it.title)} <span class="muted small">✏️</span></div>
    ${idr.brand || idr.model_number ? `<div class="muted small">${esc([idr.brand, idr.model, idr.model_number && ('Model ' + idr.model_number), idr.approx_age].filter(Boolean).join(' · '))}</div>` : ''}
    ${idr.title && idr.title !== it.title ? `<div class="muted small">${esc(idr.title)}</div>` : ''}
    <div class="muted small" style="margin-top:4px">${researchLine(it)} ${it.research_state === 'failed' ? `<button class="chip" data-act="run" data-kind="${it.ai_id || lot ? 'research' : 'identify'}">Retry</button>` : ''}</div>

    ${needs.length ? `<div class="needs"><b>📸 The AI needs more photos to be sure:</b><ul>${needs.map((n) => `<li><b>${esc(n.what)}</b> <span class="muted small">${esc(n.why)}</span></li>`).join('')}</ul>
      <button class="primary full" data-act="addphoto" data-id="${it.id}">📷 Take these photos</button></div>` : ''}

    ${lot ? lotSection(it) : ''}
    ${verdictBadge(it.verdict)}
    ${(it.val_stale || anyListingStale) && !working ? `<div class="banner warn">You changed details since the price${anyListingStale ? ' and listing were' : ' was'} worked out.
      <button class="chip" data-act="run" data-kind="refresh">🔄 Update price${anyListingStale ? ' &amp; listing' : ''}</button></div>` : ''}
    ${it.val_stale && working ? '<div class="banner info">Updating prices for your latest changes…</div>' : ''}

    ${(it.low != null || it.high != null) ? `<div class="muted small">${est}</div>
    <div class="prices">
      <div><small>Estimated value</small><b>${range(it.low, it.high)}</b></div>
      <div><small>${it.chosen_platform ? 'Your marketplace' : 'Best marketplace'}</small><b style="font-size:16px">${esc(it.platform || '—')}</b></div>
      ${mo ? `<div><small>Quick sale</small><b>${money(mo.quick_sale)}</b></div>
      <div><small>List for</small><b>${money(it.ask_price || mo.list_price)}</b></div>
      <div><small>Lowest offer to accept</small><b>${money(mo.min_offer)}</b></div>
      <div><small>Est. net to you</small><b>${money(mo.net)}</b></div>` : `
      <div><small>Ship it?</small><b>${idr.ship_recommended ? 'Maybe' : 'Local pickup'}</b></div>
      <div><small>Confidence</small><b style="font-size:16px">${esc(idr.value_confidence || '—')}</b></div>`}
    </div>
    <p>${esc(val ? val.explanation : idr.summary || '')}</p>
    ${(val && val.sell_mode === 'bundle') || it.bundle_hint ? '<div class="banner info">💡 Worth bundling: likely to sell better as a lot with similar items (see below).</div>' : ''}
    ${(val ? val.donate_suggestion : idr.donate_ok) && it.verdict === 'red' && !it.bundle_hint ? '<div class="banner info">Still usable? Consider donating it.</div>' : ''}` : ''}

    ${val && val.comparison ? comparisonCard(it) : (val || (it.identified && !lot) ? `<button class="full" data-act="run" data-kind="research" style="margin:8px 0">📊 Compare marketplaces (one AI request, a few cents)</button>` : '')}

    ${decideButtons(it)}
    ${!it.bundle_id && ['awaiting', 'researching', 'needs_info', 'bundle'].includes(it.cat) ? '<p class="muted small">No rush: you can leave it undecided and decide later from My Items.</p>' : ''}
    ${it.status === 'trash' && !it.bundle_id ? `<div class="chips"><button class="chip${it.trash_kind === 'donate' ? ' on' : ''}" data-act="tk" data-k="donate">🎁 Donate</button><button class="chip${it.trash_kind === 'trash' ? ' on' : ''}" data-act="tk" data-k="trash">🗑️ Trash</button></div>` : ''}
    ${doneButtons(it)}

    ${!lot && !it.bundle_id && it.suggestions && it.suggestions.length ? suggestSection(it) : ''}

    ${!lot ? `<h2>Condition</h2>
    <div class="chips">${CONDITIONS.map((c) => `<button class="chip${it.condition === c ? ' on' : ''}" data-act="cond" data-c="${c}">${c}</button>`).join('')}</div>
    <div class="chips">
      <button class="chip${it.works === 'yes' ? ' on' : ''}" data-act="works" data-w="yes">✅ I confirmed it works</button>
      <button class="chip${it.works === 'unknown' ? ' on' : ''}" data-act="works" data-w="unknown">❔ Not tested</button>
      <button class="chip${it.works === 'no' ? ' on' : ''}" data-act="works" data-w="no">❌ Doesn't work</button>
    </div>` : ''}

    ${showListings && !it.bundle_id ? listingSection(it, plan) : ''}

    <div class="row" style="margin-top:12px"><button data-act="sharephotos">🖼️ Share photos</button><button data-act="savefolder">📁 Save photos to phone</button></div>

    <details>
      <summary>Research details &amp; sources</summary>
      ${researchDetails(it)}
    </details>

    <details>
      <summary>Notes, storage location &amp; more</summary>
      <label>Storage location (optional)</label><input id="loc" type="text" value="${esc(it.location || '')}" placeholder="e.g. Garage shelf 2">
      <label>Notes for the AI (optional)</label><textarea id="notes" placeholder="e.g. Has original box, small chip on lid">${esc(it.user_notes || '')}</textarea>
      <button class="full" data-act="savenotes" style="margin-top:8px">Save notes</button>
      <div class="row" style="margin-top:8px">${lot ? '' : '<button data-act="run" data-kind="identify">🔁 Re-identify</button>'}<button data-act="run" data-kind="research">🔎 Research again</button></div>
      <div class="row" style="margin-top:8px"><button data-act="setstatus" data-st="new">↩️ Undecide</button><button data-act="toggletest">${it.is_test ? 'Unmark test' : 'Mark as test'}</button></div>
      <button class="full" data-act="archive" style="margin-top:8px">${it.archived ? '↩️ Restore to active' : '🗄️ Archive (hide from active)'}</button>
      <button class="full" data-act="delete" style="margin-top:8px;color:var(--red)">${lot ? 'Delete lot (items are kept)' : 'Delete item'}</button>
      <p class="muted small">Scanned ${new Date(it.created_at).toLocaleDateString()} · AI cost so far ${money2(it.cost_total)}</p>
    </details>`;
}

function comparisonCard(it) {
  const val = it.ai_val, cmp = val.comparison || [];
  const chosen = it.chosen_platform || val.recommended;
  const rows = cmp.map((o) => `
    <div class="cmp${o.key === chosen ? ' chosen' : ''}${o.viable ? '' : ' dim'}">
      <div class="cmphead"><b>${esc(o.platform)}</b>
        ${o.key === val.recommended ? '<span class="badge v-green">Recommended</span>' : ''}
        ${o.key === it.chosen_platform && o.key !== val.recommended ? '<span class="badge v-blue">Your choice</span>' : ''}
        ${!o.viable ? '<span class="badge">Not a good fit</span>' : ''}</div>
      <div class="cmpgrid">
        <span>Ask</span><b>${money(o.list_price)}</b>
        <span>Sells for</span><b>${range(o.range_low, o.range_high)}</b>
        <span>Est. fees</span><b>${o.fees == null ? '—' : '~' + money2c(o.fees)}</b>
        <span>Shipping</span><b>${o.local_only ? 'Local pickup only' : `${o.shipping_cost != null ? '~' + money(o.shipping_cost) : 'unknown'} · ${o.shipping_paid_by === 'seller' ? 'you pay' : 'buyer pays'}`}</b>
        ${o.local_only ? '' : `<span>Packaging</span><b>~${money2c(o.packaging)}</b>`}
        ${!o.local_only && o.buyer_total != null && o.shipping_paid_by === 'buyer' && o.shipping_cost != null ? `<span>Buyer pays</span><b>~${money(o.buyer_total)} total</b>` : ''}
        <span>Est. net to you</span><b class="net">${money(o.net)}</b>
      </div>
      <div class="muted small">${o.viable ? '' : '<b>Not a good fit:</b> '}${esc(o.why)} ${o.viable && o.demand ? `· demand: ${esc(o.demand)}` : ''}${o.fee_note ? ` · ${esc(o.fee_note)}` : ''}</div>
      ${o.key !== chosen ? `<button class="smallbtn" data-act="choosemkt" data-k="${o.key}">${o.viable ? 'Use' : 'Use anyway:'} ${esc(o.platform)}</button>` : ''}
    </div>`).join('');
  return `<details class="cmpwrap" open><summary>Compare marketplaces (${cmp.length})</summary>${rows}
    <p class="muted small">All rough estimates to help you decide, not accounting: buyers pay shipping (eBay's fee also applies to the shipping they pay), so postage is not taken out of your money. Fees: eBay ~13.6% + $0.30–0.40; Facebook local pickup $0; Vinted $0 for sellers; Mercari 10%; Poshmark 20%. Net uses the middle of the "sells for" range. No selling-time guarantees.</p>
    <button class="smallbtn" data-act="run" data-kind="research">🔄 Update comparison</button></details>`;
}
function money2c(n) { return n == null ? '—' : '$' + Number(n).toFixed(2); }

function doneButtons(it) {
  if (it.bundle_id || it.kind === 'bundle' && it.status !== 'trash' && it.status !== 'keep') return '';
  if (it.status === 'trash') return it.done ? `<div class="banner info">✅ ${it.trash_kind === 'trash' ? 'Disposed of' : 'Donated'}. <button class="chip" data-act="undone">Undo</button></div>`
    : `<button class="full" data-act="done">✅ Mark as ${it.trash_kind === 'trash' ? 'disposed of' : it.trash_kind === 'donate' ? 'donated' : 'donated / disposed of'}</button>`;
  if (it.status === 'keep') return it.done ? `<div class="banner info">✅ Put away. <button class="chip" data-act="undone">Undo</button></div>` : `<button class="full" data-act="done">✅ Mark as put away</button>`;
  return '';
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
  const l = (it.listings || {})[k];
  const opt = ((it.ai_val && it.ai_val.comparison) || []).find((o) => o.key === k);
  const price = k === main ? (it.ask_price ?? (l && l.price) ?? (opt && opt.list_price) ?? it.price) : ((l && l.price) ?? (opt && opt.list_price));
  const working = (it.jobs || []).some((j) => j.kind === 'listing' && (j.platform === k || !j.platform) && ['queued', 'submitted', 'finishing', 'blocked'].includes(j.state));
  const researching = ['queued', 'running'].includes(it.research_state);
  const listedHere = (it.listed_on || []).includes(k);
  let h = `<h2>Listing</h2>
    <div class="chips hscroll">${keys.map((x) => `<button class="chip${x === k ? ' on' : ''}" data-act="ltab" data-k="${x}">${esc((MKT[x] || {}).name || x)}${(it.listed_on || []).includes(x) ? ' ✓' : ''}${x === main ? ' ★' : ''}</button>`).join('')}</div>`;
  if (!l || !l.title) h += `<div class="card">${working ? `<span class="spin">⏳</span> ${researching ? 'Waiting for research to finish, then writing your listing…' : 'Writing your listing…'}` : `<button class="full" data-act="genlisting" data-k="${k}">✍️ Write ${esc((MKT[k] || {}).name || k)} listing</button><div class="muted small">Uses the existing research (no new web search).</div>`}</div>`;
  else h += `<div class="card">
      ${l.stale ? '<div class="banner warn">Item details changed since this was written. <button class="chip" data-act="genlisting" data-k="' + k + '">Rewrite</button></div>' : ''}
      ${l.warnings && l.warnings.length ? `<div class="banner warn"><b>Check before posting:</b><ul style="margin:4px 0 0 18px;padding:0">${l.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
      <div class="muted small">For ${esc(l.platform)} · asking ${money(price)}${MKT[k] && !MKT[k].ships ? ' · local pickup only' : ''}</div>
      <label>Title</label><pre class="listing">${esc(l.title)}</pre>
      <label>Description</label><pre class="listing">${esc(l.description)}</pre>
      ${l.keywords && l.keywords.length ? `<div class="muted small">Keywords: ${esc(l.keywords.join(', '))}</div>` : ''}
      ${l.category ? `<div class="muted small">Category: ${esc(l.category)}</div>` : ''}
      <div class="stack">
        <div class="row"><button data-act="copy" data-what="title">📋 COPY TITLE</button><button data-act="copy" data-what="desc">📋 COPY DESCRIPTION</button></div>
        <button class="full" data-act="copy" data-what="all">📋 COPY COMPLETE LISTING</button>
        <div class="row"><button data-act="sharephotos">🖼️ SAVE / SHARE PHOTOS</button><button data-act="openmarket">🛒 OPEN ${esc(shortPlatform((MKT[k] || {}).name || k))}</button></div>
        <div class="row"><button data-act="editlisting">✏️ Edit</button><button data-act="genlisting" data-k="${k}">🔁 Rewrite</button></div>
      </div></div>`;
  h += `<div class="card">
    <label>Asking price on ${esc((MKT[k] || {}).name || k)} ($)</label><input id="ask" data-k="${k}" data-main="${k === main ? 1 : 0}" type="number" inputmode="decimal" value="${price != null ? price : ''}">
    <div class="stack">
    ${it.status !== 'sold' ? (listedHere ? `<button class="full" data-act="unlisted" data-k="${k}">✓ Listed on ${esc((MKT[k] || {}).name || k)} (tap to undo)</button>`
      : `<button class="primary full" data-act="listedon" data-k="${k}">✅ I posted it on ${esc((MKT[k] || {}).name || k)}</button>`) : ''}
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

function shortPlatform(p) {
  p = p || '';
  if (/facebook/i.test(p)) return 'FACEBOOK';
  const w = p.split(/[\s/(]/)[0];
  return (w || 'MARKETPLACE').toUpperCase();
}

function researchDetails(it) {
  const val = it.ai_val, idr = it.ai_id;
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
      <label>Scan button opens</label>
      <select id="s_cam">
        <option value="batch"${s.camera !== 'phone' ? ' selected' : ''}>JunkSort batch camera (shoot many items in a row)</option>
        <option value="phone"${s.camera === 'phone' ? ' selected' : ''}>Phone's camera app (one photo at a time)</option>
      </select>
    </div>
    <div class="card">
      <b>AI research</b>
      <label>Identification quality</label>
      <select id="s_q">
        <option value="best"${s.idQuality === 'best' ? ' selected' : ''}>Best (about 1¢ per item)</option>
        <option value="economy"${s.idQuality === 'economy' ? ' selected' : ''}>Economy (cheaper, less accurate)</option>
      </select>
      <label><input id="s_auto" type="checkbox"${s.autoResearch ? ' checked' : ''}> Automatically research online when an item may be worth ${money(s.minNet * 0.75)}+, may be collectible, or is uncertain</label>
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
      <div class="muted small">${S.items.length} items · ${S.storage.photos} photos · ${gb.toFixed(2)} GB of ${S.storage.limitGB} GB safety limit. Your data lives in your private Cloudflare database and photo storage; a backup is a ZIP with everything (inventory + photos) you can keep on your phone or Google Drive.</div>
      <button class="full" data-act="backup">⬇️ Download backup ZIP</button>
      <button class="full" data-act="restore">⬆️ Restore from backup ZIP</button>
      <div id="bk" class="muted small"></div>
    </div>
    <div class="card stack">
      <b>Testing</b>
      <label><input id="s_test" type="checkbox"${s.testMode ? ' checked' : ''}> Test mode (mark new scans as TEST)</label>
      <button class="full" data-act="deltest">Delete all TEST items</button>
    </div>
    <button class="full" data-act="logout">Lock this phone (log out)</button>
    <p class="muted small">JunkSort ${APP_VERSION} · data format v${S.schema_version}</p>`;
}

// ---------------- actions ----------------
async function patch(id, body) {
  const r = await api('/api/items/' + id, { method: 'PATCH', json: body });
  if (current && current.id === id) current = r.item;
  await refresh(true);
  return r.item;
}

function disposalRisk(it) {
  if (!it) return null;
  if (!it.identified) return 'This item has not been identified yet.';
  if (['queued', 'running'].includes(it.research_state)) return 'Research on this item is still running.';
  if (it.verdict === 'blue') return 'The AI says this item needs more research.';
  if (it.idconf === 'low') return 'The AI is not sure what this item is.';
  if (it.collectible && it.collectible !== 'none') return 'The AI thinks this item could be collectible.';
  return null;
}

async function decide(id, st) {
  if (st === 'trash') {
    const it = (current && current.id === id) ? current : S.items.find((i) => i.id === id);
    const risk = disposalRisk(it);
    const bundleTip = it && (it.bundle_hint || it.cat === 'bundle');
    sheet(`<h2>Trash or donate?</h2>${risk ? `<div class="banner warn">⚠️ <b>Wait:</b> ${esc(risk)} It might be worth more than it looks. Consider researching it first.</div>
      <button class="full primary" data-act="researchfirst" data-id="${id}" style="margin-bottom:8px">🔎 Research it first</button>` : ''}
      ${bundleTip ? `<div class="banner info">💡 This could sell as part of a lot with similar items. <a href="#/item/${id}" data-act="closesheet">See bundle ideas</a></div>` : ''}<div class="stack">
      <button class="full d-keep" data-act="tkpick" data-id="${id}" data-k="donate">🎁 Donate</button>
      <button class="full d-trash" data-act="tkpick" data-id="${id}" data-k="trash">🗑️ Trash</button>
      <button class="full" data-act="tkpick" data-id="${id}" data-k="">Decide later (just mark Trash/Donate)</button></div>`);
    return;
  }
  await patch(id, { status: st });
  if (st === 'ready') {
    sheet(`<h2>Saved as SELL</h2><p>Your listing is being written. Take extra listing photos now?</p><div class="stack">
      <button class="primary full" data-act="sellphotos" data-id="${id}">📷 Take listing photos</button>
      <button class="full" data-act="sellskip" data-id="${id}">Skip: scan next item</button></div>`);
    return;
  }
  afterDecision(st === 'keep' ? 'Saved: KEEP' : 'Saved');
}

function afterDecision(msg) {
  toast(msg + ' — ready for the next item');
  if (location.hash.startsWith('#/item/')) location.hash = '#/scan'; else render();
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
  for (let i = 0; i < photos.length; i++) {
    const b = await (await fetch(photoSrc(photos[i].id))).blob();
    files.push(new File([b], `JunkSort ${photoName(it, i).replace('.jpg', '')} ${safeName(it.title)}.jpg`, { type: 'image/jpeg' }));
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

function exportPhotosSheet(list) {
  if (!list.length) return toast('Nothing selected');
  const ids = list.map((x) => x.id).join(',');
  const fs = 'showDirectoryPicker' in window;
  sheet(`<h2>Save photos of ${list.length} item${list.length > 1 ? 's' : ''}</h2><div class="stack">
    ${fs ? `<button class="full primary" data-act="exportgo" data-how="folder" data-ids="${ids}">📁 Save into folders on this phone</button>` : ''}
    <button class="full" data-act="exportgo" data-how="download" data-ids="${ids}">⬇️ Download photos (named 002-01…)</button>
    <button class="full" data-act="exportgo" data-how="zip" data-ids="${ids}">🗜️ One ZIP with a folder per item</button>
    <button class="full" data-act="closesheet">Cancel</button></div>
    <p class="muted small">Folders are named like "JunkSort/002 - U2 Funko Pop". Photos you already saved there are skipped. Your cloud photos are never changed.</p>`);
}

async function exportPhotos(list, how) {
  try {
    if (how === 'folder' && !('showDirectoryPicker' in window)) how = 'download';
    let done = 0, skipped = 0;
    if (how === 'folder') {
      let root = await idb.kvGet('photoDir').catch(() => null);
      if (root) {
        let perm = await root.queryPermission({ mode: 'readwrite' });
        if (perm !== 'granted') perm = await root.requestPermission({ mode: 'readwrite' });
        if (perm !== 'granted') root = null;
      }
      if (!root) {
        toast('Pick a folder, e.g. Pictures, then tap "Use this folder"', 4000);
        root = await window.showDirectoryPicker({ id: 'junksort-photos', mode: 'readwrite', startIn: 'pictures' });
        await idb.kvSet('photoDir', root).catch(() => {});
      }
      const base = root.name === 'JunkSort' ? root : await root.getDirectoryHandle('JunkSort', { create: true });
      for (const it of list) {
        const ids = await photoIdsFor(it);
        const dir = await base.getDirectoryHandle(folderName(it), { create: true });
        for (let i = 0; i < ids.length; i++) {
          const name = photoName(it, i);
          try { await dir.getFileHandle(name); skipped++; continue; } catch (e) { /* not there yet */ }
          const blob = await (await fetch(photoSrc(ids[i]))).blob();
          const fh = await dir.getFileHandle(name, { create: true });
          const w = await fh.createWritable(); await w.write(blob); await w.close();
          done++; toast(`Saving photos… ${done}`, 1500);
        }
      }
      toast(`Saved ${done} photo${done === 1 ? '' : 's'} to ${root.name}/JunkSort${skipped ? ` (${skipped} already there)` : ''}`, 4000);
    } else if (how === 'zip') {
      const zw = new JSZipLite.ZipWriter();
      for (const it of list) {
        const ids = await photoIdsFor(it);
        for (let i = 0; i < ids.length; i++) { await zw.add(`JunkSort/${folderName(it)}/${photoName(it, i)}`, await (await fetch(photoSrc(ids[i]))).blob()); done++; }
      }
      const a = document.createElement('a'); a.href = URL.createObjectURL(zw.finish());
      a.download = `JunkSort-photos-${new Date().toISOString().slice(0, 10)}.zip`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      toast(`ZIP with ${done} photos downloaded. Open it in My Files → Extract to get folders.`, 5000);
    } else {
      for (const it of list) {
        const ids = await photoIdsFor(it);
        for (let i = 0; i < ids.length; i++) {
          const blob = await (await fetch(photoSrc(ids[i]))).blob();
          const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
          a.download = `JunkSort ${photoName(it, i).replace('.jpg', '')} ${safeName(it.title)}.jpg`; a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 10000);
          done++; await new Promise((r) => setTimeout(r, 350));
        }
      }
      toast(`${done} photo${done === 1 ? '' : 's'} downloaded (Gallery → Download album)`, 4000);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    toast('Saving photos failed: ' + (e.message || e), 5000);
  }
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

function renderPrint() {
  const list = filteredItems(); // bundle members are never in these lists, so nothing is counted twice
  const rows = listRows(list);
  const totPrice = rows.reduce((a, r) => a + (Number(r.price) || 0), 0), totNet = rows.reduce((a, r) => a + (Number(r.net) || 0), 0);
  $('#tabs').hidden = true;
  view.innerHTML = `<div class="printpage">
    <div class="noprint row" style="margin-bottom:10px"><a class="btn" href="#/items" data-act="closeprint">‹ Back</a><button class="primary" data-act="doprint">🖨️ Print / Save PDF</button><button data-act="csv">CSV</button></div>
    <h1>JunkSort: ${esc(CAT_LABEL[filter] || 'Items')}</h1>
    <div class="muted small">${new Date().toLocaleDateString()} · ${rows.length} item${rows.length === 1 ? '' : 's'}${query ? ` · search "${esc(query)}"` : ''}</div>
    <table class="ptable"><thead><tr><th>✓</th><th>#</th><th></th><th>Item</th><th>Status</th><th>Marketplace</th><th class="r">Price / value</th><th class="r">Est. net</th><th>Location</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td><span class="pbox"></span></td><td>${r.num}</td><td>${r.photo ? `<img src="${photoSrc(r.photo)}" alt="">` : ''}</td><td>${esc(r.name)}</td><td>${esc(r.status)}</td><td>${esc(r.market)}</td><td class="r">${r.price != null ? money(r.price) : '—'}</td><td class="r">${r.net != null ? money(r.net) : '—'}</td><td>${esc(r.location)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td colspan="6"><b>Total: ${rows.length} item${rows.length === 1 ? '' : 's'}</b></td><td class="r"><b>${money(totPrice)}</b></td><td class="r"><b>${money(totNet)}</b></td><td></td></tr></tfoot></table>
    <p class="muted small">Values are estimates unless sold. Items inside a lot are listed only as the lot.</p></div>`;
}

function downloadCSV(list) {
  const rows = listRows(list);
  const head = ['Number', 'Item', 'Status', 'Marketplace', 'Price or value', 'Est. net', 'Location'];
  const csv = [head].concat(rows.map((r) => [r.num, r.name, r.status, r.market, r.price ?? '', r.net ?? '', r.location]))
    .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `JunkSort-${filter}-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function backup() {
  const out = $('#bk');
  try {
    out.textContent = 'Collecting inventory…';
    let offset = 0, items = [], photos = [], settings = null, exported_at = null, schema_version = null;
    while (offset != null) {
      const page = await api('/api/export?offset=' + offset);
      if (page.settings) { settings = page.settings; exported_at = page.exported_at; schema_version = page.schema_version; }
      items = items.concat(page.items); photos = photos.concat(page.photos);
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
    await zw.add('inventory.json', JSON.stringify({ app: 'JunkSort', schema_version, exported_at, settings, items, photos, missing_photos: missing.map((m) => m.id) }, null, 1));
    await zw.add('inventory.csv', csvRows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n'));
    if (missing.length) await zw.add('MISSING-PHOTOS.txt', `This backup is INCOMPLETE: ${missing.length} photo(s) could not be downloaded.\r\n` + missing.map((m) => m.id).join('\r\n'));
    const blob = zw.finish();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `JunkSort-backup-${new Date().toISOString().slice(0, 10)}${missing.length ? '-INCOMPLETE' : ''}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    out.innerHTML = missing.length
      ? `<b style="color:var(--red)">Backup INCOMPLETE:</b> ${missing.length} of ${photos.length} photos could not be downloaded. Check your connection and run the backup again.`
      : `Backup saved to Downloads: ${items.length} items, ${photos.length} photos (${(blob.size / 1024 ** 2).toFixed(1)} MB). Keep a copy somewhere safe, e.g. Google Drive.`;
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
        const r = await fetch(`/api/items/${e.itemId}/photos/${e.photoId}?restore=1&pos=${e.pos}`, {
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
    const list = [];
    for (const e of entries) {
      const m = e.name.match(/^photos\/([^/]+)\/(\d+)_([^/]+)\.jpg$/i);
      if (m) list.push({ itemId: m[1], pos: parseInt(m[2], 10), photoId: m[3], entry: e });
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
  const act = el.dataset.act, id = el.dataset.id;
  const it = current;
  try {
    switch (act) {
      case 'scan': return (S && S.settings.camera === 'phone') ? openCamera(null, false) : openBatchCamera();
      case 'gallery': return openCamera(null, true);
      case 'addphoto': return openCamera(id, false);
      case 'addgallery': return openCamera(id, true);
      case 'decide': return decide(id, el.dataset.st);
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
      case 'cond': await patch(it.id, { condition: el.dataset.c, ...(el.dataset.c === 'Untested' ? { works: 'unknown' } : el.dataset.c === 'For parts' ? { works: 'no' } : {}) }); return render();
      case 'works': await patch(it.id, { works: el.dataset.w }); return render();
      case 'setstatus': await patch(it.id, { status: el.dataset.st, ...(el.dataset.st === 'listed' && $('#ask') && $('#ask').value ? { ask_price: $('#ask').value } : {}) }); toast('Saved'); return render();
      case 'dropped': await patch(it.id, { ask_price: el.dataset.p }); toast('Price updated'); return render();
      case 'rename': {
        sheet(`<h2>Correct the name</h2><p class="muted small">Tip: tap the 🎤 on your keyboard to dictate.</p><input id="nm" type="text" value="${esc(it.user_title || it.title)}">
          <div class="row" style="margin-top:10px"><button data-act="closesheet">Cancel</button><button class="primary" data-act="savename">Save</button></div>
          <p class="muted small">After saving, use "Research again" so prices match the corrected name.</p>`);
        setTimeout(() => $('#nm') && $('#nm').focus(), 50); return;
      }
      case 'savename': { const v = $('#nm').value.trim(); sheet(null); await patch(it.id, { user_title: v || null }); return render(); }
      case 'savenotes': await patch(it.id, { location: $('#loc').value, user_notes: $('#notes').value }); toast('Saved'); return render();
      case 'toggletest': await patch(it.id, { is_test: !it.is_test }); return render();
      case 'run': {
        const r = await api(`/api/items/${(it && it.id) || id}/run`, { method: 'POST', json: { kind: el.dataset.kind } });
        current = r.item; toast(el.dataset.kind === 'listing' ? 'Writing listing…' : 'Research started'); await refresh(true); return render();
      }
      case 'delete':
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
        if (el.dataset.what === 'title') return copyText(l.title, 'Title');
        if (el.dataset.what === 'desc') return copyText(l.description, 'Description');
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
        const r = await api(`/api/items/${it.id}/run`, { method: 'POST', json: { kind: 'listing', platform: el.dataset.k } });
        current = r.item; listingKey = el.dataset.k; toast('Writing listing…'); await refresh(true); return render();
      }
      case 'choosemkt': { await patch(it.id, { chosen_platform: el.dataset.k }); listingKey = el.dataset.k; toast('Marketplace changed'); return render(); }
      case 'listedon': { await patch(it.id, { listed_on_add: el.dataset.k }); toast('Marked as listed'); return render(); }
      case 'unlisted': { await patch(it.id, { listed_on_remove: el.dataset.k }); return render(); }
      case 'done': { await patch(it.id, { done: true }); toast('Done ✅ Moved to the archive'); return render(); }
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
      case 'savefolder': return exportPhotos([it], 'folder');
      case 'exportgo': { sheet(null); const list = S.items.filter((x) => (el.dataset.ids || '').split(',').includes(x.id)); return exportPhotos(list, el.dataset.how); }
      case 'listmenu': {
        sheet(`<h2>${esc(CAT_LABEL[filter] || 'Items')}: ${filteredItems().length} items</h2><div class="stack">
          <button class="full" data-act="print">🖨️ Print / save as PDF</button>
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
          dropPercent: v('#s_pct'), giveUpDays: v('#s_give'), testMode: $('#s_test').checked
        } });
        S.settings = r.settings; toast('Settings saved'); await refresh('full'); return renderSettings();
      }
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
  } catch (err) { toast(err.message || String(err), 4000); }
});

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
  } catch (e) { return; }
  const active = document.activeElement;
  const typing = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
  if (!typing && $('#sheet').hidden && !document.querySelector('.viewer') && !cam && !/^#\/(settings|print)/.test(location.hash || '')) render();
}

function schedule() {
  clearTimeout(pollTimer);
  const busy = pending.length || (S && S.items.some((i) => ['queued', 'running'].includes(i.research_state))) ||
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
