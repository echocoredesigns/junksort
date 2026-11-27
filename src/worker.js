// JunkSort backend: one Cloudflare Worker serving the phone app and its API.
import { ensureSchema, getSettings, saveSettings, getMeta, setMeta, parseJSON, SCHEMA_VERSION } from './db.js';
import { login, checkToken, checkPhotoSig } from './auth.js';
import { enqueue, processJobs, maybeKick, budgetStatus, refreshBudget, updateSummary, setResearchState } from './jobs.js';

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const LIST_COLS = `id, num, status, research_state, research_error, needs_info, created_at, updated_at, listed_at,
  sold_price, sold_expenses, location, is_test, condition, ask_price, user_title, summary, edit_rev, ai_val_rev, trash_kind`;

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});
const err = (msg, status = 400) => json({ error: msg }, status);

function category(it) {
  if (['sold', 'listed', 'ready', 'keep', 'trash'].includes(it.status)) return it.status;
  if (['queued', 'running', 'budget'].includes(it.research_state)) return 'researching';
  if (it.needs_info) return 'needs_info';
  return 'awaiting';
}

// Combines the cheap stored summary with the item's own columns.
function listEntry(it) {
  const s = parseJSON(it.summary, {}) || {};
  return {
    id: it.id, num: it.num, status: it.status, cat: category(it),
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
    location: it.location, is_test: !!it.is_test, condition: it.condition, ask_price: it.ask_price
  };
}

async function fullItem(env, itemId) {
  const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
  if (!it) return null;
  const { results: photos } = await env.DB.prepare(`SELECT id, pos, bytes, created_at FROM photos WHERE item_id=? ORDER BY pos, created_at`).bind(itemId).all();
  const { results: jobs } = await env.DB.prepare(`SELECT kind, state, cost, error, created_at, updated_at, model FROM jobs WHERE item_id=? ORDER BY created_at DESC LIMIT 20`).bind(itemId).all();
  return {
    ...listEntry(it),
    ai_id: parseJSON(it.ai_id), ai_id_at: it.ai_id_at,
    ai_val: parseJSON(it.ai_val), ai_val_at: it.ai_val_at,
    listing: parseJSON(it.listing), listing_at: it.listing_at,
    listing_stale: it.listing_rev != null && it.listing_rev < it.edit_rev,
    user_title: it.user_title, user_notes: it.user_notes, works: it.works,
    decided_at: it.decided_at, sold_at: it.sold_at, cost_total: it.cost_total,
    needs_info: !!it.needs_info, photo_list: photos, jobs
  };
}

// Full state on app start; afterwards the phone asks only for changes (?since=),
// which keeps database reads far inside Cloudflare's free daily allowance.
async function state(env, since) {
  const now = Date.now();
  const s = await getSettings(env);
  const out = { now, settings: s, budget: await budgetStatus(env, s), ai_ready: !!env.OPENAI_API_KEY, schema_version: SCHEMA_VERSION };
  if (since) {
    const { results } = await env.DB.prepare(`SELECT ${LIST_COLS} FROM items WHERE updated_at>=?`).bind(since).all();
    const { results: del } = await env.DB.prepare(`SELECT id FROM deleted WHERE at>=?`).bind(since).all();
    out.changed = results.map(listEntry);
    out.deleted = del.map((d) => d.id);
    return out;
  }
  const { results } = await env.DB.prepare(`SELECT ${LIST_COLS} FROM items ORDER BY num DESC`).all();
  const storage = await env.DB.prepare(`SELECT COALESCE(SUM(bytes),0) AS b, COUNT(*) AS n FROM photos`).first();
  out.items = results.map(listEntry);
  out.storage = { bytes: storage.b, photos: storage.n, limitGB: Number(env.STORAGE_LIMIT_GB || 8) };
  return out;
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

  const used = await env.DB.prepare(`SELECT COALESCE(SUM(bytes),0) AS b FROM photos`).first();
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
        await env.DB.prepare(
          `INSERT INTO items (id, num, created_at, updated_at, status, research_state, is_test)
           SELECT ?, COALESCE(MAX(num),0)+1, ?, ?, 'new', 'queued', ? FROM items`
        ).bind(itemId, now, now, s.testMode ? 1 : 0).run();
        created = true;
      } catch (e) { /* number collision: retry */ }
      item = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
    }
    if (!item) return err('Could not create item', 500);
  }
  const posParam = url.searchParams.get('pos');
  const maxPos = await env.DB.prepare(`SELECT COALESCE(MAX(pos),-1) AS p FROM photos WHERE item_id=?`).bind(itemId).first();
  const pos = posParam != null ? parseInt(posParam, 10) || 0 : maxPos.p + 1;
  await env.DB.prepare(`INSERT OR IGNORE INTO photos (id, item_id, pos, r2_key, bytes, created_at) VALUES (?,?,?,?,?,?)`)
    .bind(photoId, itemId, pos, key, body.byteLength, now).run();

  if (!restore && !forListing) {
    if (created) {
      await enqueue(env, item, 'identify');
    } else {
      // New identification photos: older identification and prices are now outdated.
      await env.DB.prepare(`UPDATE items SET id_rev=id_rev+1, edit_rev=edit_rev+1 WHERE id=?`).bind(itemId).run();
      item = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
      await enqueue(env, item, 'identify', { delayMs: 8000 }); // short delay batches several photos
    }
    ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
  }
  await updateSummary(env, itemId);
  return json({ ok: true, created, item: await fullItem(env, itemId) });
}

async function patchItem(env, ctx, itemId, body, origin) {
  const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
  if (!it) return err('Not found', 404);
  const sets = [], vals = [];
  const now = Date.now();
  let meaningful = false, renamed = false;
  const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
  const numv = (v) => (v == null || v === '' ? null : (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null));
  const changed = (k, v) => (it[k] ?? null) !== (v ?? null);
  if ('user_title' in body && changed('user_title', str(body.user_title, 200))) { sets.push('user_title=?'); vals.push(str(body.user_title, 200)); meaningful = renamed = true; }
  if ('user_notes' in body && changed('user_notes', str(body.user_notes, 2000))) { sets.push('user_notes=?'); vals.push(str(body.user_notes, 2000)); meaningful = true; }
  if ('condition' in body) {
    const ok = ['New', 'Like new', 'Good', 'Fair', 'Poor', 'Untested', 'For parts'];
    const v = ok.includes(body.condition) ? body.condition : null;
    if (changed('condition', v)) { sets.push('condition=?'); vals.push(v); meaningful = true; }
  }
  if ('works' in body && ['yes', 'no', 'unknown'].includes(body.works) && changed('works', body.works)) { sets.push('works=?'); vals.push(body.works); meaningful = true; }
  if ('location' in body) { sets.push('location=?'); vals.push(str(body.location, 120)); }
  if ('ask_price' in body) { sets.push('ask_price=?'); vals.push(numv(body.ask_price)); }
  if ('sold_price' in body) { sets.push('sold_price=?'); vals.push(numv(body.sold_price)); }
  if ('sold_expenses' in body) { sets.push('sold_expenses=?'); vals.push(numv(body.sold_expenses)); }
  if ('is_test' in body) { sets.push('is_test=?'); vals.push(body.is_test ? 1 : 0); }
  if ('listing' in body && body.listing && typeof body.listing === 'object') {
    const cur = parseJSON(it.listing, {}) || {};
    const merged = { ...cur, title: str(body.listing.title, 200) ?? cur.title, description: str(body.listing.description, 6000) ?? cur.description, edited: true };
    sets.push('listing=?'); vals.push(JSON.stringify(merged));
  }
  let wantListing = false;
  if ('status' in body) {
    const st = body.status;
    if (!['new', 'ready', 'listed', 'sold', 'keep', 'trash'].includes(st)) return err('Bad status');
    sets.push('status=?'); vals.push(st);
    sets.push('decided_at=?'); vals.push(st === 'new' ? null : now);
    if (st === 'trash') { sets.push('trash_kind=?'); vals.push(['trash', 'donate'].includes(body.trash_kind) ? body.trash_kind : (it.trash_kind || null)); }
    if (st === 'listed' && !it.listed_at) { sets.push('listed_at=?'); vals.push(now); }
    if (st === 'sold' && !it.sold_at) { sets.push('sold_at=?'); vals.push(now); }
    if ((st === 'ready' || st === 'listed') && !it.listing) wantListing = true;
  } else if ('trash_kind' in body) {
    sets.push('trash_kind=?'); vals.push(['trash', 'donate'].includes(body.trash_kind) ? body.trash_kind : null);
  }
  if (meaningful) sets.push('edit_rev=edit_rev+1');
  sets.push('updated_at=?'); vals.push(now);
  await env.DB.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id=?`).bind(...vals, itemId).run();

  const fresh = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(itemId).first();
  let kick = false;
  if (meaningful && fresh.ai_id) {
    // Corrections make earlier prices outdated. Re-research if the item was being
    // researched, or the owner corrected its name (the old estimate was for the wrong thing).
    const active = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE item_id=? AND kind='research' AND state IN ('queued','blocked','submitted','finishing')`).bind(itemId).first();
    if (fresh.ai_val || active.n || renamed) { await enqueue(env, fresh, 'research', { delayMs: 30000 }); kick = true; }
  }
  if (wantListing) { await enqueue(env, fresh, 'listing'); kick = true; }
  if (kick) ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
  return json({ ok: true, item: await fullItem(env, itemId) });
}

async function deleteItem(env, itemId) {
  const { results } = await env.DB.prepare(`SELECT r2_key FROM photos WHERE item_id=?`).bind(itemId).all();
  if (results.length) await env.PHOTOS.delete(results.map((r) => r.r2_key));
  // Job rows are kept on purpose: they are the spending record for the monthly budget.
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM photos WHERE item_id=?`).bind(itemId),
    env.DB.prepare(`UPDATE jobs SET state='canceled' WHERE item_id=? AND state IN ('queued','blocked')`).bind(itemId),
    env.DB.prepare(`DELETE FROM items WHERE id=?`).bind(itemId),
    env.DB.prepare(`INSERT OR REPLACE INTO deleted (id, at) VALUES (?, ?)`).bind(itemId, Date.now())
  ]);
  return json({ ok: true });
}

const ITEM_COLS = ['id', 'num', 'created_at', 'updated_at', 'status', 'research_state', 'research_error', 'needs_info', 'condition', 'works',
  'user_title', 'user_notes', 'location', 'ai_id', 'ai_id_at', 'ai_val', 'ai_val_at', 'ai_val_rev', 'edit_rev', 'listing', 'listing_at',
  'ask_price', 'trash_kind', 'decided_at', 'listed_at', 'sold_at', 'sold_price', 'sold_expenses', 'cost_total', 'is_test',
  'id_rev', 'ai_id_rev', 'listing_rev'];

// Import is safe to repeat: an item is only replaced if the backup copy is at least as new.
async function importBackup(env, body) {
  if (!body || !Array.isArray(body.items)) return err('Not a JunkSort backup');
  let added = 0, updated = 0, skipped = 0;
  for (const raw of body.items.slice(0, 200)) {
    if (!raw || !raw.id || !/^[A-Za-z0-9-]{8,64}$/.test(raw.id)) { skipped++; continue; }
    const row = {};
    for (const c of ITEM_COLS) {
      let v = raw[c];
      if (['ai_id', 'ai_val', 'listing'].includes(c) && v && typeof v === 'object') v = JSON.stringify(v);
      row[c] = v === undefined ? null : v;
    }
    row.status = row.status || 'new';
    row.research_state = ['queued', 'running', 'budget'].includes(row.research_state) ? (row.ai_id ? 'done' : 'none') : (row.research_state || 'done');
    row.works = row.works || 'unknown';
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
  return json({ ok: true, added, updated, skipped });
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
  const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items`).first();
  return json({
    app: 'JunkSort', schema_version: SCHEMA_VERSION, exported_at: new Date().toISOString(),
    settings: offset === 0 ? await getSettings(env) : undefined,
    items, photos, total: total.n, next: offset + items.length < total.n ? offset + items.length : null
  });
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

  const auth = request.headers.get('Authorization') || '';
  if (!(await checkToken(env, auth.replace(/^Bearer\s+/i, '')))) return err('Unauthorized', 401);

  if ((await getMeta(env, 'origin')) !== origin) await setMeta(env, 'origin', origin);

  if (path === '/api/state' && method === 'GET') {
    await maybeKick(env, ctx, origin);
    const since = parseInt(url.searchParams.get('since') || '0', 10);
    return json(await state(env, since > 0 ? since : 0));
  }
  if (path === '/api/settings' && method === 'PUT') {
    const s = await saveSettings(env, await request.json().catch(() => ({})));
    await refreshBudget(env, s);
    ctx.waitUntil(processJobs(env, origin, { maxMs: 10000 }).catch(() => {})); // budget may have been raised
    return json({ ok: true, settings: s });
  }
  if (path === '/api/export' && method === 'GET') return exportPage(env, Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10)));
  if (path === '/api/import' && method === 'POST') return importBackup(env, await request.json().catch(() => null));
  if (path === '/api/test-items' && method === 'DELETE') {
    const { results } = await env.DB.prepare(`SELECT id FROM items WHERE is_test=1 LIMIT 100`).all();
    for (const r of results) await deleteItem(env, r.id);
    return json({ ok: true, deleted: results.length });
  }

  m = path.match(/^\/api\/items\/([A-Za-z0-9-]+)\/photos\/([A-Za-z0-9-]+)$/);
  if (m && method === 'PUT') return uploadPhoto(env, ctx, request, m[1], m[2], url, origin);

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
    const kind = ['identify', 'research', 'listing'].includes(body.kind) ? body.kind : 'research';
    const it = await env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(m[1]).first();
    if (!it) return err('Not found', 404);
    if (!env.OPENAI_API_KEY) return err('OpenAI key is not set up in Cloudflare yet.', 500);
    if (kind !== 'listing') await env.DB.prepare(`UPDATE items SET research_error=NULL WHERE id=?`).bind(it.id).run();
    await enqueue(env, it, kind, { manual: true });
    if (kind !== 'listing') await setResearchState(env, it.id);
    ctx.waitUntil(processJobs(env, origin, { maxMs: 25000 }).catch(() => {}));
    return json({ ok: true, item: await fullItem(env, it.id) });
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
