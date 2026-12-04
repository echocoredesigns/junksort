// JunkSort backend: one Cloudflare Worker serving the phone app and its API.
import { ensureSchema, getSettings, saveSettings, getMeta, setMeta, parseJSON, SCHEMA_VERSION } from './db.js';
import { login, checkToken, checkPhotoSig, checkEvidenceSig } from './auth.js';
import { sessionsFor, evidenceCleanup } from './evidence.js';
import { enqueue, processJobs, maybeKick, budgetStatus, refreshBudget, updateSummary, setResearchState, bundleMembers, allListings, mainOption, cancelResale, effectiveValuation } from './jobs.js';
import { MARKETS, marketKey } from './markets.js';
import { checksFor, createCheck, importCheck, deleteCheck, importChecksFromBackup } from './quickcheck.js';

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const LIST_COLS = `id, num, status, research_state, research_error, needs_info, created_at, updated_at, listed_at,
  sold_price, sold_expenses, location, is_test, condition, ask_price, user_title, summary, edit_rev, ai_val_rev, trash_kind,
  kind, bundle_id, archived_at, done_at, chosen_platform, listed_on, original_price, donated_on, charity, export_folder, sell_mode`;
const HOLD_MS = 10 * 60000; // batch camera: identify waits until the item is finished (or 10 min after its last photo)

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});
const err = (msg, status = 400) => json({ error: msg }, status);

// One category per item for My Items. Bundle members live inside their lot.
function category(it, sum) {
  if (it.bundle_id) return 'in_bundle';
  if (it.status === 'sold') return 'sold';
  if (it.archived_at) return 'archived';
  if (['listed', 'ready', 'keep', 'trash'].includes(it.status)) return it.status;
  if (['queued', 'running', 'budget'].includes(it.research_state)) return 'researching';
  if (it.needs_info) return 'needs_info';
  if (sum && sum.bundle_hint && it.kind !== 'bundle') return 'bundle';
  return 'awaiting';
}

// Combines the cheap stored summary with the item's own columns.
function listEntry(it) {
  const s = parseJSON(it.summary, {}) || {};
  return {
    id: it.id, num: it.num, status: it.status, cat: category(it, s), kind: it.kind || 'item',
    bundle_id: it.bundle_id || null, archived: !!it.archived_at, done: !!it.done_at,
    chosen_platform: it.chosen_platform || null, listed_on: parseJSON(it.listed_on, []) || [],
    model: s.model || null, category: s.category || null, bundle_hint: !!s.bundle_hint, members: s.members || null,
    title: it.user_title || s.title || (it.research_state === 'failed' ? 'Not identified yet' : 'Identifying…'),
    photo: s.photo || null, photos: s.photos || 0,
    verdict: s.verdict || null, preliminary: s.preliminary !== false,
    low: s.low ?? null, high: s.high ?? null,
    price: it.ask_price || s.price || null, net: s.net ?? null, platform: s.platform || null,
    collectible: s.collectible || null, idconf: s.idconf || null, identified: !!s.identified,
    val_stale: it.ai_val_rev != null && it.ai_val_rev < it.edit_rev,
    research_state: it.research_state, research_error: it.research_error,
    created_at: it.created_at, updated_at: it.updated_at, listed_at: it.listed_at,
    sold_price: it.sold_price, sold_expenses: it.sold_expenses, trash_kind: it.trash_kind,
    location: it.location, is_test: !!it.is_test, condition: it.condition, ask_price: it.ask_price,
    has_function: s.has_function !== false, retail_low: s.retail_low ?? null, retail_high: s.retail_high ?? null,
    original_price: it.original_price ?? null, unexported: s.unexported || 0,
    source: s.source || null, ev: s.ev || null, orig: s.orig || null,
    donated_on: it.donated_on || null, charity: it.charity || null, export_folder: it.export_folder || null,
    sell_mode: it.sell_mode || null
  };
}

async function fullItem(env, itemId) {
  const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
  if (!it) return null;
  const { results: own } = await env.DB.prepare(`SELECT id, pos, bytes, created_at, exported_at FROM photos WHERE item_id=? ORDER BY pos, created_at`).bind(itemId).all();
  const { results: jobs } = await env.DB.prepare(`SELECT kind, state, cost, error, created_at, updated_at, model, platform FROM jobs WHERE item_id=? ORDER BY created_at DESC LIMIT 20`).bind(itemId).all();
  const { val } = await effectiveValuation(env, it); // what the app shows and uses
  const rawVal = parseJSON(it.ai_val);                // the AI's own online research, unchanged
  const listings = allListings(it);
  for (const k of Object.keys(listings)) listings[k].stale = listings[k].rev != null && listings[k].rev < it.edit_rev;
  let photos = own.map((p) => ({ ...p, own: true }));
  let members = null, suggestions = [], bundle = null;
  if (it.kind === 'bundle') {
    const ms = await bundleMembers(env, itemId);
    members = ms.map(listEntry);
    for (const m of ms) {
      const { results } = await env.DB.prepare(`SELECT id, pos, bytes, created_at FROM photos WHERE item_id=? ORDER BY pos, created_at`).bind(m.id).all();
      photos = photos.concat(results.map((p) => ({ ...p, own: false, from_num: m.num })));
    }
  }
  if (it.bundle_id) {
    const b = await env.DB.prepare(`SELECT ${LIST_COLS} FROM items WHERE id=?`).bind(it.bundle_id).first();
    bundle = b ? listEntry(b) : null;
  }
  // Free bundle suggestions: similar active items already in the inventory (no AI call).
  const me = listEntry(it);
  if (!it.bundle_id && !['sold', 'listed'].includes(it.status) && !it.archived_at) {
    const { results } = await env.DB.prepare(
      `SELECT ${LIST_COLS} FROM items WHERE id!=? AND bundle_id IS NULL AND archived_at IS NULL AND kind='item' AND status IN ('new','ready','trash','keep') LIMIT 500`
    ).bind(itemId).all();
    const mine = (me.category || '').toLowerCase();
    const words = new Set(String(me.title || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));
    const lowValue = (x) => x.high == null || x.high < 30 || x.bundle_hint || ['yellow', 'red'].includes(x.verdict);
    if (it.kind === 'bundle' || lowValue(me)) {
      suggestions = results.map(listEntry).filter((x) => {
        if (!lowValue(x) && it.kind !== 'bundle') return false;
        const sameCat = mine && x.category && x.category.toLowerCase() === mine;
        const overlap = String(x.title || '').toLowerCase().split(/[^a-z0-9]+/).some((w) => words.has(w));
        return sameCat || overlap;
      }).slice(0, 12);
    }
  }
  return {
    ...me,
    ai_id: parseJSON(it.ai_id), ai_id_at: it.ai_id_at,
    ai_val: val, ai_val_research: rawVal, ai_val_at: it.ai_val_at,
    main_option: mainOption(val, it.chosen_platform),
    listings, listing: null,
    user_title: it.user_title, user_notes: it.user_notes, works: it.works,
    decided_at: it.decided_at, sold_at: it.sold_at, done_at: it.done_at, archived_at: it.archived_at, cost_total: it.cost_total,
    needs_info: !!it.needs_info, photo_list: photos, jobs, members, suggestions, bundle,
    research_sessions: await sessionsFor(env, itemId),
    ebay_checks: await checksFor(env, itemId)
  };
}

// Full state on app start; afterwards the phone asks only for changes (?since=),
// which keeps database reads far inside Cloudflare's free daily allowance.
async function state(env, since) {
  const now = Date.now();
  const s = await getSettings(env);
  const out = {
    now, settings: s, budget: await budgetStatus(env, s), ai_ready: !!env.OPENAI_API_KEY, schema_version: SCHEMA_VERSION,
    gen: parseInt((await getMeta(env, 'inventory_gen')) || '1', 10), reset_state: (await getMeta(env, 'reset_state')) || ''
  };
  if (since) {
    const { results } = await env.DB.prepare(`SELECT ${LIST_COLS} FROM items WHERE updated_at>=?`).bind(since).all();
    const { results: del } = await env.DB.prepare(`SELECT id FROM deleted WHERE at>=?`).bind(since).all();
    out.changed = results.map(listEntry);
    out.deleted = del.map((d) => d.id);
    return out;
  }
  if (!(await getMeta(env, 'v24_defaults'))) {
    // 2.4, once: identification-only (no automatic AI price research) and the phone's own camera.
    // The owner can turn either back on in Settings; nothing already researched is removed.
    await saveSettings(env, { autoResearch: false, camera: 'phone' });
    await setMeta(env, 'v24_defaults', '1');
    out.settings = await getSettings(env);
  }
  if ((await getMeta(env, 'summary_v')) !== '4') {
    // 2.2.1/2.2.2: rebuild every item's summary once with the current valuation rules (no AI calls).
    await setMeta(env, 'needs_summary_refresh', '1');
    await setMeta(env, 'summary_v', '4');
  }
  if (await getMeta(env, 'needs_summary_refresh')) {
    // One-time after upgrading: rebuild short names/summaries (no AI involved).
    const { results: old } = await env.DB.prepare(`SELECT id FROM items WHERE summary IS NULL OR summary NOT LIKE '%"v":4%' LIMIT 80`).all();
    for (const r of old) await updateSummary(env, r.id);
    if (old.length < 80) await setMeta(env, 'needs_summary_refresh', '');
  }
  await tidyLots(env);
  const { results } = await env.DB.prepare(`SELECT ${LIST_COLS} FROM items ORDER BY num DESC`).all();
  const storage = await env.DB.prepare(`SELECT COALESCE(SUM(bytes),0) AS b, COUNT(*) AS n FROM photos`).first();
  const evs = await env.DB.prepare(`SELECT COALESCE(SUM(bytes),0) AS b, COUNT(*) AS n FROM evidence`).first();
  out.items = results.map(listEntry);
  out.storage = { bytes: storage.b + evs.b, photos: storage.n, screenshots: evs.n, limitGB: Number(env.STORAGE_LIMIT_GB || 8) };
  return out;
}

// Everything JunkSort keeps in R2 (item photos + research screenshots), for the safety limit.
async function storedBytes(env) {
  return env.DB.prepare(`SELECT (SELECT COALESCE(SUM(bytes),0) FROM photos) + (SELECT COALESCE(SUM(bytes),0) FROM evidence) AS b`).first();
}

const touch = (env, itemId) => env.DB.prepare(`UPDATE items SET updated_at=? WHERE id=?`).bind(Date.now(), itemId).run();

async function uploadPhoto(env, ctx, request, itemId, photoId, url, origin) {
  const create = url.searchParams.get('create') === '1';
  const restore = url.searchParams.get('restore') === '1';
  const forListing = url.searchParams.get('purpose') === 'listing';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(itemId) || !/^[A-Za-z0-9-]{8,64}$/.test(photoId)) return err('Bad id');
  const len = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (len > MAX_PHOTO_BYTES) return err('Photo too large', 413);

  const existingPhoto = await env.DB.prepare(`SELECT id, item_id FROM photos WHERE id=?`).bind(photoId).first();
  let item = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
  if (existingPhoto && item) return json({ ok: true, duplicate: true, item: await fullItem(env, itemId) });
  if (!item && !create) return err('Item not found', 404);
  let expectGen = null;
  if (!item && create && !restore) {
    // Never recreate a deleted item, never accept photos taken before an inventory reset,
    // and never create items while a reset is still running.
    if (await getMeta(env, 'reset_state')) return err('Inventory reset in progress. Try again in a moment.', 409);
    const gen = parseInt((await getMeta(env, 'inventory_gen')) || '1', 10);
    const sentGen = url.searchParams.get('gen');
    if ((sentGen != null && parseInt(sentGen, 10) !== gen) || (sentGen == null && gen > 1)) return err('This photo was taken before the inventory was reset.', 410);
    expectGen = gen;
    if (await env.DB.prepare(`SELECT id FROM deleted WHERE id=?`).bind(itemId).first()) return err('This item was deleted.', 410);
  }

  const used = await storedBytes(env);
  const limit = Number(env.STORAGE_LIMIT_GB || 8) * 1024 ** 3;
  if (used.b + len > limit) return err(`Photo storage safety limit (${env.STORAGE_LIMIT_GB || 8} GB) reached. Delete old photos or raise STORAGE_LIMIT_GB.`, 507);

  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_PHOTO_BYTES) return err('Photo too large', 413);
  if (body.byteLength < 100) return err('Empty photo');
  const key = `items/${itemId}/${photoId}.jpg`;
  await env.PHOTOS.put(key, body, { httpMetadata: { contentType: 'image/jpeg' } });

  const now = Date.now();
  let created = false;
  if (!item) {
    const s = await getSettings(env);
    for (let tries = 0; tries < 3 && !item; tries++) {
      try {
        const sell = url.searchParams.get('sell') === '1';
        // The checks above are repeated INSIDE this single statement, so a reset or delete that
        // started while the photo was being stored can't be undone by this upload.
        const r = await env.DB.prepare(
          `INSERT INTO items (id, num, created_at, updated_at, status, research_state, is_test, decided_at)
           SELECT ?, (SELECT COALESCE(MAX(num),0)+1 FROM items), ?, ?, ?, 'queued', ?, ?
           WHERE COALESCE((SELECT value FROM meta WHERE key='reset_state'), '') = ''
             AND (? IS NULL OR CAST(COALESCE((SELECT value FROM meta WHERE key='inventory_gen'), '1') AS INTEGER) = ?)
             AND NOT EXISTS (SELECT 1 FROM deleted WHERE id=?)`
        ).bind(itemId, now, now, sell ? 'ready' : 'new', s.testMode ? 1 : 0, sell ? now : null, expectGen, expectGen, itemId).run();
        if (!r.meta || r.meta.changes !== 1) {
          item = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
          if (!item) {
            await env.PHOTOS.delete(key); // don't leave the stored photo behind
            return (await getMeta(env, 'reset_state'))
              ? err('Inventory reset in progress. Try again in a moment.', 409)
              : err('This photo was taken before the inventory was reset, or the item was deleted.', 410);
          }
          break; // created by a parallel upload of the same item
        }
        created = true;
      } catch (e) { /* number collision: retry */ }
      item = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
    }
    if (!item) { await env.PHOTOS.delete(key); return err('Could not create item', 500); }
  }
  const posParam = url.searchParams.get('pos');
  const maxPos = await env.DB.prepare(`SELECT COALESCE(MAX(pos),-1) AS p FROM photos WHERE item_id=?`).bind(itemId).first();
  const pos = posParam != null ? parseInt(posParam, 10) || 0 : maxPos.p + 1;
  // Only attach the photo if the item still exists at this moment (it may have been deleted
  // or reset while the photo was being stored).
  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO photos (id, item_id, pos, r2_key, bytes, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM items WHERE id=?)`
  ).bind(photoId, itemId, pos, key, body.byteLength, now, itemId).run();
  if (!ins.meta || ins.meta.changes !== 1) {
    if (!(await env.DB.prepare(`SELECT id FROM photos WHERE id=?`).bind(photoId).first())) {
      await env.PHOTOS.delete(key);
      return err('Item not found', 404);
    }
  }

  const batch = url.searchParams.get('batch') === '1';
  if (!restore && !forListing && item.kind !== 'bundle') {
    let kick = true;
    if (created) {
      // Batch camera: hold identification until the item is finished (release), with a
      // 10-minute safety timeout. Other routes identify straight away.
      await enqueue(env, item, 'identify', { delayMs: batch ? HOLD_MS : 0 });
      if (item.status === 'ready') await enqueue(env, item, 'listing'); // Sell chosen up front: listing waits for identify + research
      kick = !batch;
    } else {
      const held = await env.DB.prepare(`SELECT id FROM jobs WHERE item_id=? AND kind='identify' AND state='queued' AND next_check_at>?`).bind(itemId, now).first();
      if (held) {
        // Another photo of the item still being photographed: it joins the same identification.
        await env.DB.prepare(`UPDATE items SET id_rev=id_rev+1 WHERE id=?`).bind(itemId).run();
        await env.DB.prepare(`UPDATE jobs SET id_rev=id_rev+1, next_check_at=? WHERE id=?`).bind(now + HOLD_MS, held.id).run();
        kick = false;
      } else if (item.needs_info) {
        // The AI asked for more photos: re-identify (short delay batches several photos).
        await env.DB.prepare(`UPDATE items SET id_rev=id_rev+1, edit_rev=edit_rev+1 WHERE id=?`).bind(itemId).run();
        item = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
        await enqueue(env, item, 'identify', { delayMs: 8000 });
      } else {
        kick = false; // a listing / extra photo: no paid AI request
      }
    }
    if (kick) ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
  }
  await updateSummary(env, itemId);
  return json({ ok: true, created, item: await fullItem(env, itemId) });
}

const STATUSES = ['new', 'ready', 'listed', 'sold', 'keep', 'trash'];

async function patchItem(env, ctx, itemId, body, origin) {
  const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
  if (!it) return err('Not found', 404);
  // A bundled item is sold/decided through its lot, never on its own (prevents double counting).
  if (it.bundle_id && ('status' in body || 'listed_on_add' in body || 'done' in body)) {
    return err('This item is part of a lot. Open the lot, or remove the item from the lot first.', 409);
  }
  const sets = [], vals = [];
  const now = Date.now();
  let meaningful = false;
  const set = (col, v) => { sets.push(col + '=?'); vals.push(v); };
  const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
  const numv = (v) => (v == null || v === '' ? null : (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null));
  const changed = (k, v) => (it[k] ?? null) !== (v ?? null);
  if ('user_title' in body && changed('user_title', str(body.user_title, 200))) { set('user_title', str(body.user_title, 200)); meaningful = true; }
  if ('user_notes' in body && changed('user_notes', str(body.user_notes, 2000))) { set('user_notes', str(body.user_notes, 2000)); meaningful = true; }
  if ('condition' in body) {
    const ok = ['New — factory sealed', 'New — open box', 'Like new', 'Good', 'Fair', 'Poor', 'For parts', 'New', 'Untested']; // last two: older items
    const v = ok.includes(body.condition) ? body.condition : null;
    if (changed('condition', v)) { set('condition', v); meaningful = true; }
  }
  if ('works' in body && ['yes', 'no', 'unknown'].includes(body.works) && changed('works', body.works)) { set('works', body.works); meaningful = true; }
  if ('location' in body) set('location', str(body.location, 120));
  if ('original_price' in body) set('original_price', numv(body.original_price));
  if ('ask_price' in body) set('ask_price', numv(body.ask_price));
  if ('sold_price' in body) set('sold_price', numv(body.sold_price));
  if ('sold_expenses' in body) set('sold_expenses', numv(body.sold_expenses));
  if ('is_test' in body) set('is_test', body.is_test ? 1 : 0);
  if ('sell_mode' in body) set('sell_mode', ['ebay', 'facebook', 'both'].includes(body.sell_mode) ? body.sell_mode : null); // this item only
  if ('chosen_platform' in body) {
    const k = body.chosen_platform && MARKETS[body.chosen_platform] ? body.chosen_platform : null;
    set('chosen_platform', k);
    if (k !== it.chosen_platform) set('ask_price', null); // the asking price belongs to the marketplace
  }
  // Per-marketplace listing edits and prices.
  const listings = allListings(it);
  let listingsChanged = false;
  if (body.listing && typeof body.listing === 'object') {
    const k = body.listing.key || marketKey(body.listing.platform) || Object.keys(listings)[0];
    if (k && listings[k]) {
      listings[k] = { ...listings[k], title: str(body.listing.title, 200) ?? listings[k].title, description: str(body.listing.description, 6000) ?? listings[k].description, edited: true };
      listingsChanged = true;
    }
  }
  if (body.listing_price && MARKETS[body.listing_price.key]) {
    const k = body.listing_price.key;
    listings[k] = { ...(listings[k] || { key: k, platform: MARKETS[k].name, placeholder: true }), price: numv(body.listing_price.price) };
    listingsChanged = true;
  }
  if (listingsChanged) set('listings', JSON.stringify(listings));
  // Which marketplaces it is posted on.
  let listedOn = parseJSON(it.listed_on, []) || [];
  let status = 'status' in body ? body.status : it.status;
  // "Undo sale" (a sale recorded by mistake): back to Listed if it is still posted somewhere, else Ready to sell.
  if (body.undo_sale) {
    if (it.status !== 'sold') return err('This item is not marked as sold.', 409);
    status = (parseJSON(it.listed_on, []) || []).length ? 'listed' : 'ready';
  }
  if (body.listed_on_add && MARKETS[body.listed_on_add] && !listedOn.includes(body.listed_on_add)) {
    listedOn.push(body.listed_on_add);
    if (['new', 'ready'].includes(status)) status = 'listed';
  }
  if (body.listed_on_remove) {
    listedOn = listedOn.filter((k) => k !== body.listed_on_remove);
    if (!listedOn.length && status === 'listed' && !('status' in body)) status = 'ready';
  }
  if ('listed_on_add' in body || 'listed_on_remove' in body) set('listed_on', JSON.stringify(listedOn));

  let wantListing = false, soldNow = false;
  if (status !== it.status) {
    if (!STATUSES.includes(status)) return err('Bad status');
    set('status', status);
    set('decided_at', status === 'new' ? null : now);
    if (status === 'listed' && !it.listed_at) set('listed_at', now);
    if (status === 'sold') { if (!it.sold_at) set('sold_at', now); set('archived_at', now); soldNow = true; }
    if (it.status === 'sold' && status !== 'sold') {
      // Reversing a sale removes the recorded money so nothing is counted twice.
      set('archived_at', null); set('done_at', null); set('sold_at', null);
      if (!('sold_price' in body)) set('sold_price', null);
      if (!('sold_expenses' in body)) set('sold_expenses', null);
    }
    if ((status === 'ready' || status === 'listed') && !Object.keys(listings).length) wantListing = true;
    if (['new', 'ready', 'listed'].includes(status) && it.done_at) set('done_at', null);
  }
  if (status === 'trash' && 'trash_kind' in body) set('trash_kind', ['trash', 'donate'].includes(body.trash_kind) ? body.trash_kind : null);
  else if (status === 'trash' && 'status' in body && body.status === 'trash' && it.status !== 'trash') set('trash_kind', ['trash', 'donate'].includes(body.trash_kind) ? body.trash_kind : (it.trash_kind || null));
  // Physically done (donated/disposed/put away) and archiving: nothing is ever deleted.
  if ('done' in body) {
    if (body.done) {
      set('done_at', now); set('archived_at', now);
      if (status === 'trash' && (it.trash_kind === 'donate' || body.trash_kind === 'donate')) {
        set('donated_on', /^\d{4}-\d{2}-\d{2}$/.test(body.donated_on || '') ? body.donated_on : new Date(now - 5 * 3600000).toISOString().slice(0, 10));
        if ('charity' in body) set('charity', str(body.charity, 120));
      }
    } else { set('done_at', null); set('archived_at', null); set('donated_on', null); }
  }
  if ('archived' in body && !('done' in body)) set('archived_at', body.archived ? now : null);
  if (meaningful) set('edit_rev', it.edit_rev + 1);
  set('updated_at', now);
  const stmts = [env.DB.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id=?`).bind(...vals, itemId)];
  if (it.kind === 'bundle' && soldNow) {
    // Selling a lot marks its items sold in the same transaction (money is recorded once, on the lot).
    stmts.push(env.DB.prepare(`UPDATE items SET status='sold', sold_at=?, archived_at=?, decided_at=?, sold_price=NULL, sold_expenses=NULL, updated_at=? WHERE bundle_id=?`).bind(now, now, now, now, itemId));
  }
  if (it.kind === 'bundle' && it.status === 'sold' && status !== 'sold') {
    // Undoing a lot sale puts its items back inside the (unsold) lot.
    stmts.push(env.DB.prepare(`UPDATE items SET status='new', sold_at=NULL, archived_at=NULL, decided_at=NULL, done_at=NULL, updated_at=? WHERE bundle_id=?`).bind(now, itemId));
  }
  await env.DB.batch(stmts);
  if ('chosen_platform' in body || 'condition' in body) await updateSummary(env, itemId);
  // Keep / Donate / Trash: stop queued resale research and listing writing (identification still runs).
  if (status !== it.status && ['keep', 'trash'].includes(status)) await cancelResale(env, itemId);
  if (status !== it.status && status === 'new' && ['ready'].includes(it.status)) {
    await env.DB.prepare(`UPDATE jobs SET state='canceled', updated_at=? WHERE item_id=? AND kind='listing' AND state IN ('queued','blocked')`).bind(now, itemId).run();
  }
  if (wantListing) {
    const fresh = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
    await enqueue(env, fresh, 'listing');
    ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
  }
  // Note: changing condition/works/name/notes does NOT start paid research by itself.
  // The app offers an "Update price & listing" button instead.
  const out = await fullItem(env, itemId);
  return json({ ok: true, item: out, remove_from: soldNow ? listedOn.filter((k) => k !== (body.sold_on || null)) : [] });
}

// ----- lots (bundles) -----
// Membership changes use conditional UPDATEs ("only if not already in a lot") and are
// checked afterwards; if anything didn't apply (e.g. two lots created at the same moment),
// the change is undone, so an item can never end up in two lots or a half-built lot.
const LOTTABLE = `kind='item' AND bundle_id IS NULL AND archived_at IS NULL AND status NOT IN ('sold','listed')`;
const memberCount = async (env, bundleId) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM items WHERE bundle_id=?`).bind(bundleId).first()).n;
const pad3 = (n) => '#' + String(n).padStart(3, '0');

async function createBundle(env, ctx, body, origin) {
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids)].filter((x) => /^[A-Za-z0-9-]{8,64}$/.test(x)).slice(0, 50) : [];
  if (ids.length < 2) return err('Pick at least 2 items for a lot.');
  const { results } = await env.DB.prepare(`SELECT * FROM items WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
  if (results.length !== ids.length) return err('Some items were not found.');
  const bad = results.find((m) => m.kind === 'bundle' || m.bundle_id || ['sold', 'listed'].includes(m.status) || m.archived_at);
  if (bad) return err(`${pad3(bad.num)} can't go in a lot (already in a lot, listed, sold or archived).`, 409);
  const id = crypto.randomUUID();
  const now = Date.now();
  const names = results.sort((a, b) => a.num - b.num).map((m) => (parseJSON(m.summary, {}) || {}).title || m.user_title || pad3(m.num));
  const title = String(body.name || (names.length === 2 ? `Lot: ${names[0]} + 1 more` : `Lot of ${names.length}: ${names[0]} + ${names.length - 1} more`)).slice(0, 120);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO items (id, num, created_at, updated_at, status, research_state, is_test, kind, user_title)
       SELECT ?, (SELECT COALESCE(MAX(num),0)+1 FROM items), ?, ?, 'new', 'none', ?, 'bundle', ?
       WHERE COALESCE((SELECT value FROM meta WHERE key='reset_state'), '') = ''`
    ).bind(id, now, now, results.some((m) => m.is_test) ? 1 : 0, title),
    env.DB.prepare(`UPDATE items SET bundle_id=?, updated_at=? WHERE id IN (${ids.map(() => '?').join(',')}) AND ${LOTTABLE}
       AND EXISTS (SELECT 1 FROM items WHERE id=? AND kind='bundle')`).bind(id, now, ...ids, id)
  ]);
  if ((await memberCount(env, id)) !== ids.length) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE items SET bundle_id=NULL, updated_at=? WHERE bundle_id=?`).bind(Date.now(), id),
      env.DB.prepare(`DELETE FROM items WHERE id=? AND kind='bundle'`).bind(id)
    ]);
    return err('One of those items was changed at the same moment. Nothing was combined; please try again.', 409);
  }
  await updateSummary(env, id);
  const b = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(id).first();
  if (env.OPENAI_API_KEY && body.research !== false) {
    await enqueue(env, b, 'research');
    ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
  }
  return json({ ok: true, item: await fullItem(env, id) });
}

async function editBundle(env, bundleId, body) {
  const b = await env.DB.prepare(`SELECT * FROM items WHERE id=? AND kind='bundle'`).bind(bundleId).first();
  if (!b) return err('Lot not found', 404);
  if (['sold', 'listed'].includes(b.status) || (parseJSON(b.listed_on, []) || []).length) return err('This lot is listed or sold. Take it off the marketplaces (or undo the sale) first.', 409);
  const add = Array.isArray(body.add) ? [...new Set(body.add)] : [], remove = Array.isArray(body.remove) ? [...new Set(body.remove)] : [];
  // Validate everything before changing anything.
  const { results: current } = await env.DB.prepare(`SELECT id FROM items WHERE bundle_id=?`).bind(bundleId).all();
  const cur = new Set(current.map((r) => r.id));
  for (const mid of remove) if (!cur.has(mid)) return err('That item is not in this lot.', 409);
  for (const mid of add) {
    const m = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(mid).first();
    if (!m || m.kind === 'bundle' || m.bundle_id || ['sold', 'listed'].includes(m.status) || m.archived_at) return err(`${m ? pad3(m.num) : 'That item'} can't be added to a lot.`, 409);
  }
  const finalCount = cur.size - remove.length + add.length;
  if (finalCount < 2) return err('A lot needs at least 2 items. Use "Split lot" instead.', 409);
  const now = Date.now();
  const stmts = [];
  if (add.length) stmts.push(env.DB.prepare(`UPDATE items SET bundle_id=?, updated_at=? WHERE id IN (${add.map(() => '?').join(',')}) AND ${LOTTABLE}`).bind(bundleId, now, ...add));
  if (remove.length) stmts.push(env.DB.prepare(`UPDATE items SET bundle_id=NULL, updated_at=? WHERE id IN (${remove.map(() => '?').join(',')}) AND bundle_id=?`).bind(now, ...remove, bundleId));
  // The lot changed: its price research and listings are now outdated.
  stmts.push(env.DB.prepare(`UPDATE items SET edit_rev=edit_rev+1, updated_at=? WHERE id=?`).bind(now, bundleId));
  await env.DB.batch(stmts);
  if ((await memberCount(env, bundleId)) !== finalCount) {
    // Something changed in parallel: put back exactly the members we started with.
    await env.DB.batch([
      env.DB.prepare(`UPDATE items SET bundle_id=NULL, updated_at=? WHERE bundle_id=? AND id NOT IN (${[...cur].map(() => '?').join(',') || "''"})`).bind(Date.now(), bundleId, ...cur),
      env.DB.prepare(`UPDATE items SET bundle_id=?, updated_at=? WHERE id IN (${[...cur].map(() => '?').join(',')}) AND (bundle_id IS NULL OR bundle_id=?)`).bind(bundleId, Date.now(), ...cur, bundleId)
    ]);
    return err('An item was changed at the same moment. The lot was left as it was; please try again.', 409);
  }
  await updateSummary(env, bundleId);
  return json({ ok: true, item: await fullItem(env, bundleId) });
}

async function dissolveBundle(env, bundleId, { force = false } = {}) {
  const b = await env.DB.prepare(`SELECT * FROM items WHERE id=? AND kind='bundle'`).bind(bundleId).first();
  if (!b) return err('Lot not found', 404);
  if (b.status === 'sold') return err('A sold lot can\'t be split. Undo the sale first if it was recorded by mistake.', 409);
  const listedOn = parseJSON(b.listed_on, []) || [];
  if (!force && (b.status === 'listed' || listedOn.length)) {
    return err(`This lot is still listed on ${listedOn.map((k) => (MARKETS[k] || {}).name || k).join(', ') || 'a marketplace'}. Remove the listing there, tap "Listed on …" to undo it, then split the lot.`, 409);
  }
  const now = Date.now();
  const { results: members } = await env.DB.prepare(`SELECT id FROM items WHERE bundle_id=? ORDER BY num`).bind(bundleId).all();
  // One transaction: free the items, keep any lot-only photos (moved to the first item), remove the lot record.
  // Spending history stays in the jobs table.
  const stmts = [env.DB.prepare(`UPDATE items SET bundle_id=NULL, updated_at=? WHERE bundle_id=?`).bind(now, bundleId)];
  if (members.length) stmts.push(env.DB.prepare(`UPDATE photos SET item_id=? WHERE item_id=?`).bind(members[0].id, bundleId));
  stmts.push(
    env.DB.prepare(`UPDATE jobs SET state='canceled' WHERE item_id=? AND state IN ('queued','blocked')`).bind(bundleId),
    env.DB.prepare(`DELETE FROM items WHERE id=?`).bind(bundleId),
    env.DB.prepare(`INSERT OR REPLACE INTO deleted (id, at) VALUES (?, ?)`).bind(bundleId, now)
  );
  await env.DB.batch(stmts);
  for (const m of members) await updateSummary(env, m.id);
  return json({ ok: true, freed: members.length });
}

// Safety net: an unsold, unlisted lot left with fewer than 2 items (e.g. one was deleted)
// is split automatically so nothing is stuck in a half-empty lot.
async function tidyLots(env) {
  const { results } = await env.DB.prepare(
    `SELECT b.id FROM items b WHERE b.kind='bundle' AND b.status NOT IN ('sold','listed')
       AND (SELECT COUNT(*) FROM items m WHERE m.bundle_id=b.id) < 2`).all();
  for (const r of results) await dissolveBundle(env, r.id, { force: true });
}

async function bulk(env, ctx, body, origin) {
  const ids = Array.isArray(body.ids) ? body.ids.slice(0, 100) : [];
  const now = Date.now();
  let changed = 0, skipped = 0;
  for (const id of ids) {
    const it = await env.DB.prepare(`SELECT id, status, bundle_id, trash_kind, kind FROM items WHERE id=?`).bind(id).first();
    if (!it) { skipped++; continue; }
    if (body.action === 'decide') {
      // Same rules as tapping the button on each item (lots decide for their items).
      if (it.bundle_id || ['sold', 'listed'].includes(it.status)) { skipped++; continue; }
      const r = await patchItem(env, ctx, id, { status: body.status, trash_kind: body.trash_kind }, origin);
      r.status === 200 ? changed++ : skipped++;
      continue;
    }
    if (body.action === 'delete') {
      const r = await deleteItem(env, id);
      r.status === 200 ? changed++ : skipped++;
      continue;
    }
    if (body.action === 'done') {
      if (it.bundle_id || it.status !== 'trash') { skipped++; continue; }
      const r = await patchItem(env, ctx, id, { done: true, donated_on: body.donated_on, charity: body.charity }, origin);
      r.status === 200 ? changed++ : skipped++;
      continue;
    }
    let q = null;
    if (body.action === 'archive') q = env.DB.prepare(`UPDATE items SET archived_at=?, updated_at=? WHERE id=?`).bind(now, now, id);
    else if (body.action === 'restore') q = env.DB.prepare(`UPDATE items SET archived_at=NULL, done_at=NULL, donated_on=NULL, updated_at=? WHERE id=? AND status!='sold'`).bind(now, id);
    else return err('Unknown action');
    const r = await q.run();
    r.meta && r.meta.changes ? changed++ : skipped++;
  }
  if (body.action === 'delete') await tidyLots(env);
  return json({ ok: true, changed, skipped });
}

// ----- inventory reset (resumable, in small steps) -----
// start: bumps the inventory generation (so photos queued on a phone before the reset are
// refused), marks a reset as running (no new items meanwhile) and cancels waiting AI jobs.
// step: deletes up to 60 items with their photos; repeat until nothing is left.
// AI jobs already sent to OpenAI finish normally and their cost is still recorded;
// job rows (the spending history), settings and the budget are never touched.
async function resetStart(env) {
  if (!(await getMeta(env, 'reset_state'))) {
    const gen = parseInt((await getMeta(env, 'inventory_gen')) || '1', 10) + 1;
    await env.DB.batch([
      env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('inventory_gen', ?)`).bind(String(gen)),
      env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('reset_state', 'running')`),
      env.DB.prepare(`UPDATE jobs SET state='canceled', updated_at=? WHERE state IN ('queued','blocked')`).bind(Date.now())
    ]);
  }
  return resetStep(env);
}

async function resetStep(env) {
  if (!(await getMeta(env, 'reset_state'))) return json({ ok: true, remaining: 0, done: true });
  const now = Date.now();
  await env.DB.prepare(`UPDATE jobs SET state='canceled', updated_at=? WHERE state IN ('queued','blocked')`).bind(now).run();
  const { results } = await env.DB.prepare(`SELECT id FROM items LIMIT 60`).all();
  if (results.length) {
    const ids = results.map((r) => r.id);
    const qs = ids.map(() => '?').join(',');
    const { results: ph } = await env.DB.prepare(`SELECT r2_key FROM photos WHERE item_id IN (${qs})`).bind(...ids).all();
    for (let i = 0; i < ph.length; i += 500) await env.PHOTOS.delete(ph.slice(i, i + 500).map((p) => p.r2_key));
    const evDel = await evidenceCleanup(env, ids);
    await env.DB.batch([
      ...evDel,
      env.DB.prepare(`DELETE FROM photos WHERE item_id IN (${qs})`).bind(...ids),
      env.DB.prepare(`DELETE FROM items WHERE id IN (${qs})`).bind(...ids),
      ...ids.map((id) => env.DB.prepare(`INSERT OR REPLACE INTO deleted (id, at) VALUES (?, ?)`).bind(id, now))
    ]);
  }
  const left = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM items`).first()).n;
  if (!left) {
    // Leftover photo records without an item (should not exist) are cleaned too.
    const { results: orphans } = await env.DB.prepare(`SELECT r2_key FROM photos LIMIT 500`).all();
    if (orphans.length) { await env.PHOTOS.delete(orphans.map((p) => p.r2_key)); await env.DB.prepare(`DELETE FROM photos`).run(); }
    // Same for research screenshots/sessions left without an item.
    const { results: evOrph } = await env.DB.prepare(`SELECT r2_key FROM evidence LIMIT 500`).all();
    if (evOrph.length) await env.PHOTOS.delete(evOrph.map((p) => p.r2_key));
    await env.DB.batch([env.DB.prepare(`DELETE FROM evidence`), env.DB.prepare(`DELETE FROM research_sessions`), env.DB.prepare(`DELETE FROM ebay_checks`)]);
    await setMeta(env, 'reset_state', '');
    await setMeta(env, 'needs_summary_refresh', '');
    await refreshBudget(env);
  }
  return json({ ok: true, remaining: left, done: !left });
}

// ----- photo export records (tracked per photo ID, never by file name) -----
async function exportPlan(env, body) {
  const mode = body.mode === 'items' ? 'items' : 'new';
  let items;
  if (mode === 'new') {
    // 3.0: photos never exported yet, of every item not kept/donated/trashed/sold (identified ones
    // only, so the folder gets a real name). They go to the phone's Selling folder as soon as they're taken.
    const { results } = await env.DB.prepare(
      `SELECT * FROM items WHERE status IN ('new','ready','listed') AND bundle_id IS NULL AND archived_at IS NULL ORDER BY num`).all();
    items = results;
  } else {
    const ids = Array.isArray(body.ids) ? body.ids.slice(0, 200) : [];
    if (!ids.length) return json({ items: [], waiting: 0 });
    const { results } = await env.DB.prepare(`SELECT * FROM items WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY num`).bind(...ids).all();
    items = results;
  }
  const out = [];
  let waiting = 0;
  for (const it of items) {
    const sum = parseJSON(it.summary, {}) || {};
    const named = it.user_title || sum.title;
    if (mode === 'new' && it.kind !== 'bundle' && !it.ai_id && !it.user_title) { waiting++; continue; }
    const ids = [it.id];
    if (it.kind === 'bundle') for (const m of await bundleMembers(env, it.id)) ids.push(m.id);
    const { results: ph } = await env.DB.prepare(
      `SELECT p.id, p.item_id, p.pos, p.exported_at, p.export_name, p.export_hash, i.num AS item_num FROM photos p JOIN items i ON i.id=p.item_id
       WHERE p.item_id IN (${ids.map(() => '?').join(',')}) ORDER BY CASE WHEN p.item_id=? THEN 0 ELSE 1 END, i.num, p.pos, p.created_at`).bind(...ids, it.id).all();
    const photos = (mode === 'new' || body.only_new) ? ph.filter((p) => !p.exported_at) : ph;
    if (!photos.length) continue;
    out.push({ id: it.id, num: it.num, title: named || 'Item', folder: it.export_folder || null, photos, all_count: ph.length });
  }
  return json({ items: out, waiting });
}

async function markExported(env, body) {
  const now = Date.now();
  const stmts = [];
  for (const p of (Array.isArray(body.photos) ? body.photos.slice(0, 200) : [])) {
    if (!p || !p.id) continue;
    stmts.push(env.DB.prepare(`UPDATE photos SET exported_at=?, export_name=COALESCE(?, export_name), export_hash=COALESCE(?, export_hash) WHERE id=?`)
      .bind(now, p.name ? String(p.name).slice(0, 200) : null, p.hash ? String(p.hash).slice(0, 80) : null, p.id));
  }
  const folders = body.folders && typeof body.folders === 'object' ? body.folders : {};
  for (const [itemId, folder] of Object.entries(folders)) {
    // The folder name is fixed at the first export so renaming later never splits an item's photos.
    stmts.push(env.DB.prepare(`UPDATE items SET export_folder=COALESCE(export_folder, ?) WHERE id=?`).bind(String(folder).slice(0, 80), itemId));
  }
  if (stmts.length) await env.DB.batch(stmts);
  const touched = new Set(Object.keys(folders));
  for (const p of body.photos || []) if (p && p.item_id) touched.add(p.item_id);
  for (const id of touched) await updateSummary(env, id);
  // Lots: refresh the lot's own count too.
  for (const id of touched) { const r = await env.DB.prepare(`SELECT bundle_id FROM items WHERE id=?`).bind(id).first(); if (r && r.bundle_id) await updateSummary(env, r.bundle_id); }
  return json({ ok: true, marked: stmts.length });
}

async function deleteItem(env, itemId) {
  const row = await env.DB.prepare(`SELECT kind, bundle_id FROM items WHERE id=?`).bind(itemId).first();
  if (row && row.kind === 'bundle') {
    // Deleting a lot never deletes its items: free them first.
    await env.DB.prepare(`UPDATE items SET bundle_id=NULL, updated_at=? WHERE bundle_id=?`).bind(Date.now(), itemId).run();
  }
  if (row && row.bundle_id) {
    await env.DB.prepare(`UPDATE items SET edit_rev=edit_rev+1, updated_at=? WHERE id=?`).bind(Date.now(), row.bundle_id).run();
  }
  const { results } = await env.DB.prepare(`SELECT r2_key FROM photos WHERE item_id=?`).bind(itemId).all();
  if (results.length) await env.PHOTOS.delete(results.map((r) => r.r2_key));
  const evDel = await evidenceCleanup(env, [itemId]); // research screenshots + sessions
  // Job rows are kept on purpose: they are the spending record for the monthly budget.
  await env.DB.batch([
    ...evDel,
    env.DB.prepare(`DELETE FROM photos WHERE item_id=?`).bind(itemId),
    env.DB.prepare(`UPDATE jobs SET state='canceled' WHERE item_id=? AND state IN ('queued','blocked')`).bind(itemId),
    env.DB.prepare(`DELETE FROM items WHERE id=?`).bind(itemId),
    env.DB.prepare(`INSERT OR REPLACE INTO deleted (id, at) VALUES (?, ?)`).bind(itemId, Date.now())
  ]);
  if (row && row.bundle_id) { await updateSummary(env, row.bundle_id); await tidyLots(env); }
  return json({ ok: true });
}

const ITEM_COLS = ['id', 'num', 'created_at', 'updated_at', 'status', 'research_state', 'research_error', 'needs_info', 'condition', 'works',
  'user_title', 'user_notes', 'location', 'ai_id', 'ai_id_at', 'ai_val', 'ai_val_at', 'ai_val_rev', 'edit_rev', 'listing', 'listing_at',
  'ask_price', 'trash_kind', 'decided_at', 'listed_at', 'sold_at', 'sold_price', 'sold_expenses', 'cost_total', 'is_test',
  'id_rev', 'ai_id_rev', 'listing_rev', 'kind', 'bundle_id', 'archived_at', 'done_at', 'chosen_platform', 'listings', 'listed_on',
  'export_folder', 'donated_on', 'charity', 'original_price', 'sell_mode'];

// Import is safe to repeat: an item is only replaced if the backup copy is at least as new.
async function importBackup(env, body) {
  if (!body || !Array.isArray(body.items)) return err('Not a JunkSort backup');
  let added = 0, updated = 0, skipped = 0;
  for (const raw of body.items.slice(0, 200)) {
    if (!raw || !raw.id || !/^[A-Za-z0-9-]{8,64}$/.test(raw.id)) { skipped++; continue; }
    const row = {};
    for (const c of ITEM_COLS) {
      let v = raw[c];
      if (['ai_id', 'ai_val', 'listing', 'listings', 'listed_on'].includes(c) && v && typeof v === 'object') v = JSON.stringify(v);
      row[c] = v === undefined ? null : v;
    }
    row.status = row.status || 'new';
    row.research_state = ['queued', 'running', 'budget'].includes(row.research_state) ? (row.ai_id ? 'done' : 'none') : (row.research_state || 'done');
    row.works = row.works || 'unknown';
    row.kind = row.kind || 'item';
    row.needs_info = row.needs_info ? 1 : 0; row.is_test = row.is_test ? 1 : 0;
    row.edit_rev = row.edit_rev || 0; row.id_rev = row.id_rev || 0; row.cost_total = row.cost_total || 0;
    row.created_at = row.created_at || Date.now(); row.updated_at = row.updated_at || Date.now();
    const exists = await env.DB.prepare(`SELECT id, updated_at FROM items WHERE id=?`).bind(row.id).first();
    if (exists && exists.updated_at > row.updated_at) { skipped++; continue; }
    const clash = row.num != null ? await env.DB.prepare(`SELECT id FROM items WHERE num=? AND id!=?`).bind(row.num, row.id).first() : null;
    if (clash || row.num == null) row.num = (await env.DB.prepare(`SELECT COALESCE(MAX(num),0)+1 AS n FROM items`).first()).n;
    await env.DB.prepare(`INSERT OR REPLACE INTO items (${ITEM_COLS.join(',')}) VALUES (${ITEM_COLS.map(() => '?').join(',')})`)
      .bind(...ITEM_COLS.map((c) => row[c])).run();
    await env.DB.prepare(`DELETE FROM deleted WHERE id=?`).bind(row.id).run();
    await updateSummary(env, row.id);
    exists ? updated++ : added++;
  }
  if (body.settings && typeof body.settings === 'object') await saveSettings(env, body.settings);
  // Research sessions (eBay evidence) from a 2.2+ backup; screenshots are uploaded separately.
  let sessions = 0; const touchedItems = new Set();
  for (const r of (Array.isArray(body.research_sessions) ? body.research_sessions.slice(0, 500) : [])) {
    if (!r || !/^[A-Za-z0-9-]{8,64}$/.test(r.id || '') || !/^[A-Za-z0-9-]{8,64}$/.test(r.item_id || '')) continue;
    const res = typeof r.result === 'object' && r.result ? JSON.stringify(r.result) : (r.result || null);
    const st = ['queued', 'analyzing', 'budget'].includes(r.state) ? (res ? 'done' : 'open') : (r.state || 'open');
    const q = await env.DB.prepare(
      `INSERT OR REPLACE INTO research_sessions (id, item_id, keywords, url, created_at, updated_at, state, error, result, result_at, analyzed_shots)
       SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM items WHERE id=?)
         AND COALESCE((SELECT updated_at FROM research_sessions WHERE id=?), 0) <= ?`
    ).bind(r.id, r.item_id, String(r.keywords || '').slice(0, 300), r.url || null, r.created_at || Date.now(), r.updated_at || Date.now(),
      st, r.error || null, res, r.result_at || null, r.analyzed_shots || 0, r.item_id, r.id, r.updated_at || Date.now()).run();
    if (q.meta && q.meta.changes) { sessions++; touchedItems.add(r.item_id); }
  }
  for (const id of touchedItems) await updateSummary(env, id);
  const checks = await importChecksFromBackup(env, body.ebay_checks); // eBay quick checks (2.3+ backups)
  return json({ ok: true, added, updated, skipped, sessions, checks });
}

// Exported in pages so each request stays small (Cloudflare free plan CPU limit).
async function exportPage(env, offset) {
  const { results: items } = await env.DB.prepare(`SELECT * FROM items ORDER BY num LIMIT 50 OFFSET ?`).bind(offset).all();
  const ids = items.map((i) => i.id);
  let photos = [];
  if (ids.length) {
    const { results } = await env.DB.prepare(`SELECT id, item_id, pos, bytes, created_at FROM photos WHERE item_id IN (${ids.map(() => '?').join(',')}) ORDER BY item_id, pos`).bind(...ids).all();
    photos = results;
  }
  let research_sessions = [], evidence = [], ebay_checks = [];
  if (ids.length) {
    const qs = ids.map(() => '?').join(',');
    research_sessions = (await env.DB.prepare(`SELECT * FROM research_sessions WHERE item_id IN (${qs})`).bind(...ids).all()).results;
    ebay_checks = (await env.DB.prepare(`SELECT * FROM ebay_checks WHERE item_id IN (${qs})`).bind(...ids).all()).results;
    evidence = (await env.DB.prepare(`SELECT id, item_id, session_id, pos, bytes, created_at FROM evidence WHERE item_id IN (${qs}) ORDER BY session_id, pos`).bind(...ids).all()).results;
  }
  const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items`).first();
  return json({
    app: 'JunkSort', schema_version: SCHEMA_VERSION, exported_at: new Date().toISOString(),
    settings: offset === 0 ? await getSettings(env) : undefined,
    items, photos, research_sessions, evidence, ebay_checks, total: total.n, next: offset + items.length < total.n ? offset + items.length : null
  });
}

// ----- eBay Product Research evidence (2.2) -----
// A session is created when the owner taps "Open eBay Product Research" for an item. The phone
// makes the id, so the link opens instantly; creating the same session twice is harmless.
async function createSession(env, itemId, body) {
  const sid = String(body.id || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(sid)) return err('Bad id');
  const kw = String(body.keywords || '').trim().slice(0, 300);
  if (!kw) return err('Enter search keywords first');
  const link = String(body.url || '');
  if (link && !/^https:\/\/www\.ebay\.com\/sh\/research\?/.test(link)) return err('Bad link');
  const now = Date.now();
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO research_sessions (id, item_id, keywords, url, created_at, updated_at, state)
     SELECT ?, ?, ?, ?, ?, ?, 'open' WHERE EXISTS (SELECT 1 FROM items WHERE id=?)`
  ).bind(sid, itemId, kw, link || null, now, now, itemId).run();
  if (!r.meta || !r.meta.changes) {
    const ex = await env.DB.prepare(`SELECT item_id FROM research_sessions WHERE id=?`).bind(sid).first();
    if (!ex || ex.item_id !== itemId) return err('Item not found', 404);
  }
  await touch(env, itemId);
  return json({ ok: true, item: await fullItem(env, itemId) });
}

async function uploadEvidence(env, request, itemId, evId, url) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(evId)) return err('Bad id');
  const sid = url.searchParams.get('session') || '';
  const restore = url.searchParams.get('restore') === '1';
  if (!restore && await getMeta(env, 'reset_state')) return err('Inventory reset in progress. Try again in a moment.', 409);
  const len = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (len > MAX_PHOTO_BYTES) return err('Screenshot too large', 413);
  const dup = await env.DB.prepare(`SELECT id FROM evidence WHERE id=?`).bind(evId).first();
  if (dup) return json({ ok: true, duplicate: true });
  const ses = await env.DB.prepare(`SELECT id FROM research_sessions WHERE id=? AND item_id=?`).bind(sid, itemId).first();
  if (!ses) return err('This research session or item no longer exists.', 404);
  const used = await storedBytes(env);
  const limit = Number(env.STORAGE_LIMIT_GB || 8) * 1024 ** 3;
  if (used.b + len > limit) return err(`Photo storage safety limit (${env.STORAGE_LIMIT_GB || 8} GB) reached.`, 507);
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_PHOTO_BYTES) return err('Screenshot too large', 413);
  if (body.byteLength < 100) return err('Empty screenshot');
  const key = `evidence/${itemId}/${evId}.jpg`;
  await env.PHOTOS.put(key, body, { httpMetadata: { contentType: 'image/jpeg' } });
  const posParam = url.searchParams.get('pos');
  const maxPos = await env.DB.prepare(`SELECT COALESCE(MAX(pos),-1) AS p FROM evidence WHERE session_id=?`).bind(sid).first();
  const pos = posParam != null ? parseInt(posParam, 10) || 0 : maxPos.p + 1;
  // A restore keeps the screenshot's original time, so a restored search is not mistaken
  // for one whose analyzed screenshots were deleted or replaced.
  const orig = parseInt(url.searchParams.get('created') || '0', 10);
  const now = restore && orig > 0 && orig <= Date.now() ? orig : Date.now();
  // Attach only if the item and session still exist right now (delete/reset may have run meanwhile).
  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO evidence (id, item_id, session_id, pos, r2_key, bytes, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM items WHERE id=?) AND EXISTS (SELECT 1 FROM research_sessions WHERE id=? AND item_id=?)`
  ).bind(evId, itemId, sid, pos, key, body.byteLength, now, itemId, sid, itemId).run();
  if (!ins.meta || ins.meta.changes !== 1) {
    if (!(await env.DB.prepare(`SELECT id FROM evidence WHERE id=?`).bind(evId).first())) {
      await env.PHOTOS.delete(key);
      return err('This research session or item no longer exists.', 404);
    }
  }
  await env.DB.prepare(`UPDATE research_sessions SET updated_at=?, state=CASE WHEN state='open' THEN 'shots' ELSE state END WHERE id=?`).bind(Date.now(), sid).run();
  if (restore) await updateSummary(env, itemId); // the restored value is complete again
  else await touch(env, itemId);
  return json({ ok: true });
}

async function analyzeSession(env, ctx, sid, origin) {
  const ses = await env.DB.prepare(`SELECT * FROM research_sessions WHERE id=?`).bind(sid).first();
  if (!ses) return err('Not found', 404);
  const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(ses.item_id).first();
  if (!it) return err('Item not found', 404);
  if (!env.OPENAI_API_KEY) return err('OpenAI key is not set up in Cloudflare yet.', 500);
  const n = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM evidence WHERE session_id=?`).bind(sid).first()).n;
  if (!n) return err('Add at least one screenshot first.');
  if (n > 8) return err('Too many screenshots (max 8). Delete some first.');
  // One analysis per session at a time; a waiting one is refreshed, never duplicated.
  const running = await env.DB.prepare(`SELECT id FROM jobs WHERE kind='evidence' AND platform=? AND state IN ('submitted','finishing')`).bind(sid).first();
  if (running) return err('Already analyzing these screenshots. Add more after it finishes.', 409);
  await enqueue(env, it, 'evidence', { manual: true, platform: sid });
  await env.DB.prepare(`UPDATE research_sessions SET state='queued', error=NULL, updated_at=? WHERE id=?`).bind(Date.now(), sid).run();
  await touch(env, it.id);
  ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
  return json({ ok: true, item: await fullItem(env, it.id) });
}

async function deleteSession(env, sid) {
  const ses = await env.DB.prepare(`SELECT item_id FROM research_sessions WHERE id=?`).bind(sid).first();
  if (!ses) return json({ ok: true });
  const { results } = await env.DB.prepare(`SELECT r2_key FROM evidence WHERE session_id=?`).bind(sid).all();
  if (results.length) await env.PHOTOS.delete(results.map((r) => r.r2_key));
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM evidence WHERE session_id=?`).bind(sid),
    env.DB.prepare(`DELETE FROM research_sessions WHERE id=?`).bind(sid),
    env.DB.prepare(`UPDATE jobs SET state='canceled', updated_at=? WHERE kind='evidence' AND platform=? AND state IN ('queued','blocked')`).bind(Date.now(), sid)
  ]);
  await updateSummary(env, ses.item_id); // the value may have depended on this search
  return json({ ok: true, item: await fullItem(env, ses.item_id) });
}

async function deleteEvidence(env, evId) {
  const e = await env.DB.prepare(`SELECT * FROM evidence WHERE id=?`).bind(evId).first();
  if (!e) return json({ ok: true });
  await env.PHOTOS.delete(e.r2_key);
  await env.DB.prepare(`DELETE FROM evidence WHERE id=?`).bind(evId).run();
  await updateSummary(env, e.item_id); // flags a value whose screenshots changed as needing revalidation
  return json({ ok: true, item: await fullItem(env, e.item_id) });
}

async function api(request, env, ctx, url) {
  const path = url.pathname;
  const method = request.method;
  const origin = url.origin;

  if (path === '/api/login' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const r = await login(env, body.passcode);
    return r.error ? err(r.error, r.status) : json({ token: r.token });
  }

  // Photos: allowed with a session token (?t=) or a short-lived signed link (for OpenAI).
  let m = path.match(/^\/api\/photo\/([A-Za-z0-9-]+)$/);
  if (m && method === 'GET') {
    const okSig = url.searchParams.get('s') && await checkPhotoSig(env, m[1], url.searchParams.get('e'), url.searchParams.get('s'));
    const okTok = !okSig && await checkToken(env, url.searchParams.get('t'));
    if (!okSig && !okTok) return err('Unauthorized', 401);
    const p = await env.DB.prepare(`SELECT r2_key FROM photos WHERE id=?`).bind(m[1]).first();
    if (!p) return err('Not found', 404);
    const obj = await env.PHOTOS.get(p.r2_key);
    if (!obj) return err('Not found', 404);
    return new Response(obj.body, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' } });
  }
  // Research screenshots: same rules, separate signed links.
  m = path.match(/^\/api\/evidence\/([A-Za-z0-9-]+)$/);
  if (m && method === 'GET') {
    const okSig = url.searchParams.get('s') && await checkEvidenceSig(env, m[1], url.searchParams.get('e'), url.searchParams.get('s'));
    const okTok = !okSig && await checkToken(env, url.searchParams.get('t'));
    if (!okSig && !okTok) return err('Unauthorized', 401);
    const p = await env.DB.prepare(`SELECT r2_key FROM evidence WHERE id=?`).bind(m[1]).first();
    if (!p) return err('Not found', 404);
    const obj = await env.PHOTOS.get(p.r2_key);
    if (!obj) return err('Not found', 404);
    return new Response(obj.body, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' } });
  }

  const auth = request.headers.get('Authorization') || '';
  if (!(await checkToken(env, auth.replace(/^Bearer\s+/i, '')))) return err('Unauthorized', 401);

  if ((await getMeta(env, 'origin')) !== origin) await setMeta(env, 'origin', origin);

  if (path === '/api/state' && method === 'GET') {
    await maybeKick(env, ctx, origin);
    const since = parseInt(url.searchParams.get('since') || '0', 10);
    return json(await state(env, since > 0 ? since : 0));
  }
  if (path === '/api/settings' && method === 'PUT') {
    const before = await getSettings(env);
    const s = await saveSettings(env, await request.json().catch(() => ({})));
    await refreshBudget(env, s);
    // Evidence-based values (net, verdict, marketplace) are recalculated with the new settings,
    // from stored data (no AI calls).
    if (['minNet', 'marketPref', 'freeShipping'].some((k) => before[k] !== s[k]) || JSON.stringify(before.markets) !== JSON.stringify(s.markets)) {
      const { results: evItems } = await env.DB.prepare(`SELECT DISTINCT item_id FROM research_sessions WHERE result IS NOT NULL LIMIT 300`).all();
      for (const r of evItems) await updateSummary(env, r.item_id);
    }
    ctx.waitUntil(processJobs(env, origin, { maxMs: 10000 }).catch(() => {})); // budget may have been raised
    return json({ ok: true, settings: s });
  }
  if (path === '/api/export' && method === 'GET') return exportPage(env, Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10)));
  if (path === '/api/import' && method === 'POST') {
    if (await getMeta(env, 'reset_state')) return err('Finish the inventory reset first.', 409);
    return importBackup(env, await request.json().catch(() => null));
  }
  if (path === '/api/test-items' && method === 'DELETE') {
    const { results } = await env.DB.prepare(`SELECT id FROM items WHERE is_test=1 LIMIT 100`).all();
    for (const r of results) await deleteItem(env, r.id);
    return json({ ok: true, deleted: results.length });
  }

  if (path === '/api/bundles' && method === 'POST') {
    if (await getMeta(env, 'reset_state')) return err('Inventory reset in progress.', 409);
    return createBundle(env, ctx, await request.json().catch(() => ({})), origin);
  }
  m = path.match(/^\/api\/bundles\/([A-Za-z0-9-]+)$/);
  if (m && method === 'PATCH') return editBundle(env, m[1], await request.json().catch(() => ({})));
  if (m && method === 'DELETE') return dissolveBundle(env, m[1]);
  if (path === '/api/bulk' && method === 'POST') return bulk(env, ctx, await request.json().catch(() => ({})), origin);
  if (path === '/api/reset/start' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (body.confirm !== 'RESET') return err('Type RESET to confirm.', 400);
    return resetStart(env);
  }
  if (path === '/api/reset/step' && method === 'POST') return resetStep(env);
  if (path === '/api/export/plan' && method === 'POST') return exportPlan(env, await request.json().catch(() => ({})));
  if (path === '/api/export/done' && method === 'POST') return markExported(env, await request.json().catch(() => ({})));

  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/photos\/([A-Za-z0-9-]+)$/);
  if (m && method === 'PUT') return uploadPhoto(env, ctx, request, m[1], m[2], url, origin);

  // ----- eBay quick check (2.3): results the owner sends back with the Chrome bookmark -----
  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/ebay-check$/);
  if (m && method === 'POST') {
    const r = await createCheck(env, m[1], await request.json().catch(() => ({})));
    if (r.error) return err(r.error, r.status);
    await touch(env, m[1]);
    return json({ ok: true, item: await fullItem(env, m[1]) });
  }
  m = path.match(/^\/api\/ebay-check\/([A-Za-z0-9-]+)\/import$/);
  if (m && method === 'POST') {
    if (await getMeta(env, 'reset_state')) return err('Inventory reset in progress. Try again in a moment.', 409);
    const body = await request.json().catch(() => null);
    const r = await importCheck(env, m[1], body, (await getSettings(env)).ebayThreshold || 30);
    if (r.error) return err(r.error, r.status);
    await touch(env, body.item);
    return json({ ...r, item: await fullItem(env, body.item) });
  }
  m = path.match(/^\/api\/ebay-check\/([A-Za-z0-9-]+)$/);
  if (m && method === 'DELETE') {
    const itemId = await deleteCheck(env, m[1]);
    if (!itemId) return json({ ok: true });
    await touch(env, itemId);
    return json({ ok: true, item: await fullItem(env, itemId) });
  }

  // ----- eBay Product Research evidence -----
  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/research$/);
  if (m && method === 'POST') return createSession(env, m[1], await request.json().catch(() => ({})));
  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/evidence\/([A-Za-z0-9-]+)$/);
  if (m && method === 'PUT') return uploadEvidence(env, request, m[1], m[2], url);
  m = path.match(/^\/api\/research\/([A-Za-z0-9-]+)\/analyze$/);
  if (m && method === 'POST') return analyzeSession(env, ctx, m[1], origin);
  m = path.match(/^\/api\/research\/([A-Za-z0-9-]+)$/);
  if (m && method === 'DELETE') return deleteSession(env, m[1]);
  m = path.match(/^\/api\/evidence\/([A-Za-z0-9-]+)$/);
  if (m && method === 'DELETE') return deleteEvidence(env, m[1]);

  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)$/);
  if (m) {
    if (method === 'GET') {
      await maybeKick(env, ctx, origin);
      const it = await fullItem(env, m[1]);
      return it ? json(it) : err('Not found', 404);
    }
    if (method === 'PATCH') return patchItem(env, ctx, m[1], await request.json().catch(() => ({})), origin);
    if (method === 'DELETE') return deleteItem(env, m[1]);
  }

  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/run$/);
  if (m && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const kind = ['identify', 'research', 'listing', 'refresh'].includes(body.kind) ? body.kind : 'research';
    const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(m[1]).first();
    if (!it) return err('Not found', 404);
    if (!env.OPENAI_API_KEY) return err('OpenAI key is not set up in Cloudflare yet.', 500);
    if (kind === 'identify' && it.kind === 'bundle') return err('Lots are priced from their items, not identified.', 400);
    if (kind !== 'listing') await env.DB.prepare(`UPDATE items SET research_error=NULL WHERE id=?`).bind(it.id).run();
    if (kind === 'refresh') {
      // "Update price & listing": one research request, then rewrite existing listings once it finishes.
      await enqueue(env, it, 'research', { manual: true });
      const ls = allListings(it);
      // Listings the owner edited by hand are kept; they get rewritten only with an explicit "Rewrite".
      for (const k of Object.keys(ls)) if (MARKETS[k] && ls[k].title && !ls[k].edited) await enqueue(env, it, 'listing', { manual: true, platform: k });
    } else if (kind === 'listing') {
      const k = body.platform && MARKETS[body.platform] ? body.platform : null;
      await enqueue(env, it, 'listing', { manual: 2, platform: k }); // explicit rewrite: may replace edited text
    } else {
      await enqueue(env, it, kind, { manual: true });
    }
    if (kind !== 'listing') await setResearchState(env, it.id);
    ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
    return json({ ok: true, item: await fullItem(env, it.id) });
  }

  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/(release|intent)$/);
  if (m && method === 'POST') {
    const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(m[1]).first();
    if (!it) return err('Item not found', 404);
    if (m[2] === 'release') {
      // Item finished in the batch camera: identify now with all its photos.
      await env.DB.prepare(`UPDATE jobs SET next_check_at=0, updated_at=? WHERE item_id=? AND kind='identify' AND state='queued'`).bind(Date.now(), it.id).run();
      ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
      return json({ ok: true });
    }
    // Sell toggle from the camera: only switches between undecided and Sell; never overrides
    // a different decision made since, or a listed/sold item.
    const body = await request.json().catch(() => ({}));
    if (!['new', 'ready'].includes(it.status) || it.bundle_id || (parseJSON(it.listed_on, []) || []).length) return json({ ok: true, ignored: true });
    const want = body.sell ? 'ready' : 'new';
    if (want !== it.status) return patchItem(env, ctx, it.id, { status: want }, origin);
    return json({ ok: true });
  }

  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/photo-order$/);
  if (m && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.slice(0, 50) : [];
    if (ids.length) await env.DB.batch(ids.map((pid, i) => env.DB.prepare(`UPDATE photos SET pos=? WHERE id=? AND item_id=?`).bind(i, pid, m[1])));
    await updateSummary(env, m[1]);
    return json({ ok: true, item: await fullItem(env, m[1]) });
  }

  m = path.match(/^\/api\/photos\/([A-Za-z0-9-]+)$/);
  if (m && method === 'DELETE') {
    const p = await env.DB.prepare(`SELECT * FROM photos WHERE id=?`).bind(m[1]).first();
    if (!p) return err('Not found', 404);
    await env.PHOTOS.delete(p.r2_key);
    await env.DB.prepare(`DELETE FROM photos WHERE id=?`).bind(m[1]).run();
    // The AI's identification may have relied on this photo.
    await env.DB.prepare(`UPDATE items SET id_rev=id_rev+1, edit_rev=edit_rev+1 WHERE id=?`).bind(p.item_id).run();
    await updateSummary(env, p.item_id);
    return json({ ok: true, item: await fullItem(env, p.item_id) });
  }

  return err('Not found', 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        await ensureSchema(env);
        return await api(request, env, ctx, url);
      } catch (e) {
        console.error(e);
        return err('Server error: ' + String((e && e.message) || e).replace(/sk-[A-Za-z0-9_\-]+/g, 'sk-***').slice(0, 200), 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    ctx.waitUntil(processJobs(env, null, { maxMs: 50000 }).catch((e) => console.error(e)));
  }
};

export { touch };
