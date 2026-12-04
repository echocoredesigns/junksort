// eBay quick check (JunkSort 2.3, personal use).
//
// The owner taps "Research on eBay" on an item. JunkSort opens an eBay SOLD search in his own
// logged-in Chrome, tagged with the item ID and a check ID. On that page he taps one Chrome
// bookmark ("JunkSort eBay"), which reads the results already on his screen and opens JunkSort
// again with them in the address fragment. The app then sends them here.
//
// JunkSort never contacts eBay itself, never signs in, and never sends these results to the AI.
// Results are stored in their own table (ebay_checks). Nothing here changes the item's value,
// the AI research, or the Product Research screenshot evidence.

export const QC_ID = /^[A-Za-z0-9-]{8,64}$/;
const EBAY_SEARCH = /^https:\/\/www\.ebay\.com\/sch\/i\.html\?/;
export const MIN_BELOW = 3;      // matching sales needed before "Below threshold" is allowed
const MAX_ROWS = 240;            // eBay shows at most 240 results per page

export async function migrateV5(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ebay_checks (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      query TEXT NOT NULL,
      url TEXT,
      created_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'open',
      imported_at INTEGER,
      outcome TEXT,
      reason TEXT,
      threshold REAL,
      read_count INTEGER,
      matched_count INTEGER,
      bad_rows INTEGER,
      results TEXT,
      late INTEGER NOT NULL DEFAULT 0
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS qc_item ON ebay_checks(item_id, created_at)`),
    env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '5')`)
  ]);
}

// ---- matching ----
const norm = (s) => String(s || '').toLowerCase().replace(/[‘’‛′]/g, "'").replace(/[“”″]/g, '"').replace(/\s+/g, ' ').trim();

// Quoted phrases must all appear in the title. Without quotes, every word must. "-word" excludes.
export function queryTerms(query) {
  const q = norm(query);
  const must = [], not = [];
  const rest = q.replace(/(-?)"([^"]+)"/g, (_, neg, phrase) => { (neg ? not : must).push(phrase.trim()); return ' '; });
  for (const w of rest.split(' ')) {
    if (!w) continue;
    if (w.startsWith('-')) { if (w.length > 1) not.push(w.slice(1)); }
    else must.push(w);
  }
  return { must: must.filter(Boolean), not: not.filter(Boolean) };
}

export function isMatch(title, terms) {
  const t = norm(title);
  if (!terms.must.length) return false;
  return terms.must.every((p) => t.includes(p)) && !terms.not.some((p) => t.includes(p));
}

const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);

// Rows arrive as [ebayItemId, title, soldDate, price, shipping|null].
export function cleanRows(raw) {
  const rows = [], seen = new Set();
  let bad = 0;
  for (const r of (Array.isArray(raw) ? raw.slice(0, MAX_ROWS) : [])) {
    if (!Array.isArray(r)) { bad++; continue; }
    const [id, title, date, price, ship] = r;
    const p = num(price, 0.01, 1e6);
    const s = ship === null ? null : num(ship, 0, 1e5);
    if (!/^\d{9,15}$/.test(String(id)) || typeof title !== 'string' || !title.trim() || p === undefined || s === undefined) { bad++; continue; }
    if (seen.has(String(id))) continue; // same listing twice on the page: counted once
    seen.add(String(id));
    rows.push({ id: String(id), t: title.slice(0, 200), d: typeof date === 'string' ? date.slice(0, 20) : '', p, s, tot: Math.round((p + (s || 0)) * 100) / 100 });
  }
  if (Array.isArray(raw) && raw.length > MAX_ROWS) bad += raw.length - MAX_ROWS;
  return { rows, bad };
}

// The simple sorting rule. "Below threshold" needs complete, trustworthy evidence; otherwise Uncertain.
export function decide({ query, rows, bad, threshold, sop, sold, complete }) {
  const terms = queryTerms(query);
  const matched = rows.filter((r) => isMatch(r.t, terms)).sort((a, b) => b.tot - a.tot);
  const best = matched[0];
  let outcome, reason;
  if (!terms.must.length) { outcome = 'uncertain'; reason = 'The search had no words to match.'; }
  else if (best && best.tot >= threshold) { outcome = 'selling'; reason = `At least one matching sale at or above $${threshold} (item + shipping).`; }
  else if (!sold || !complete) { outcome = 'uncertain'; reason = 'The eBay page was not showing Sold + Completed results.'; }
  else if (sop !== '16') { outcome = 'uncertain'; reason = 'The eBay page was not sorted by Price + Shipping: highest first.'; }
  else if (bad > 0) { outcome = 'uncertain'; reason = `${bad} result(s) could not be read, so the check is incomplete.`; }
  else if (!matched.length) { outcome = 'uncertain'; reason = rows.length ? 'No result matched every search phrase.' : 'No sold results on the page.'; }
  else if (matched.some((r) => r.s == null)) {
    // Shipping not shown: the real total could be at or above the threshold, so no "Below" verdict.
    outcome = 'uncertain'; reason = `Shipping was not shown for ${matched.filter((r) => r.s == null).length} matching sale(s), so the total could be $${threshold} or more.`;
  }
  else if (matched.length < MIN_BELOW) { outcome = 'uncertain'; reason = `Only ${matched.length} matching sale(s), all under $${threshold}. ${MIN_BELOW} are needed to call it below threshold.`; }
  else { outcome = 'below'; reason = `${matched.length} matching sales, the highest ${best.tot.toFixed(2)} (item + shipping), all under $${threshold}.`; }
  return { outcome, reason, matched };
}

// ---- storage ----
export async function checksFor(env, itemId) {
  const { results } = await env.DB.prepare(`SELECT * FROM ebay_checks WHERE item_id=? ORDER BY created_at DESC LIMIT 5`).bind(itemId).all();
  return results.map((c) => ({ ...c, results: c.results ? JSON.parse(c.results) : [] }));
}

export async function createCheck(env, itemId, body) {
  const id = String(body.id || ''), query = String(body.query || '').trim().slice(0, 300), url = String(body.url || '');
  if (!QC_ID.test(id) || !QC_ID.test(itemId)) return { error: 'Bad id', status: 400 };
  if (!query) return { error: 'Enter what to search for first', status: 400 };
  if (url && !EBAY_SEARCH.test(url)) return { error: 'Bad link', status: 400 };
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO ebay_checks (id, item_id, query, url, created_at, state)
     SELECT ?, ?, ?, ?, ?, 'open' WHERE EXISTS (SELECT 1 FROM items WHERE id=?)`
  ).bind(id, itemId, query, url || null, Date.now(), itemId).run();
  if (!r.meta || !r.meta.changes) {
    const ex = await env.DB.prepare(`SELECT item_id FROM ebay_checks WHERE id=?`).bind(id).first();
    if (!ex || ex.item_id !== itemId) return { error: 'Item not found', status: 404 };
  }
  return { ok: true };
}

// Validates everything that came back through the bookmark before saving anything.
export async function importCheck(env, checkId, body, threshold) {
  if (!QC_ID.test(checkId)) return { error: 'Bad check id', status: 400 };
  if (!body || body.v !== 2) return { error: 'Unknown data format. Update the JunkSort bookmark (Settings).', status: 400 };
  const itemId = String(body.item || '');
  if (!QC_ID.test(itemId)) return { error: 'Bad item id', status: 400 };
  const item = await env.DB.prepare(`SELECT id FROM items WHERE id=?`).bind(itemId).first();
  if (!item) return { error: 'That item no longer exists, so the eBay results were not saved.', status: 404 };
  const query = String(body.q || '').trim().slice(0, 300);
  let check = await env.DB.prepare(`SELECT * FROM ebay_checks WHERE id=?`).bind(checkId).first();
  if (check && check.item_id !== itemId) return { error: 'These eBay results belong to a different item. Nothing was saved.', status: 409 };
  if (check && check.state === 'done') return { ok: true, duplicate: true };
  if (check && norm(check.query) !== norm(query)) {
    return { error: 'The eBay search was changed after it was opened from JunkSort. Nothing was saved; tap Research on eBay again.', status: 409 };
  }
  const { rows, bad } = cleanRows(body.rows);
  const d = decide({ query, rows, bad, threshold, sop: String(body.sop || ''), sold: body.sold === true, complete: body.complete === true });
  const now = Date.now();
  if (!check) {
    // The check was opened but never registered (phone was offline when Research was tapped).
    if (!query) return { error: 'Missing search', status: 400 };
    await env.DB.prepare(
      `INSERT OR IGNORE INTO ebay_checks (id, item_id, query, url, created_at, state, late) SELECT ?, ?, ?, NULL, ?, 'open', 1 WHERE EXISTS (SELECT 1 FROM items WHERE id=?)`
    ).bind(checkId, itemId, query, now, itemId).run();
  }
  // Saved only once per check: a repeated or racing import never overwrites the first one.
  const u = await env.DB.prepare(
    `UPDATE ebay_checks SET state='done', imported_at=?, outcome=?, reason=?, threshold=?, read_count=?, matched_count=?, bad_rows=?, results=?
     WHERE id=? AND item_id=? AND state='open'`
  ).bind(now, d.outcome, d.reason, threshold, rows.length, d.matched.length, bad, JSON.stringify(d.matched.slice(0, 5)), checkId, itemId).run();
  if (!u.meta || !u.meta.changes) return { ok: true, duplicate: true };
  return { ok: true, outcome: d.outcome };
}

export async function deleteCheck(env, checkId) {
  const c = await env.DB.prepare(`SELECT item_id FROM ebay_checks WHERE id=?`).bind(checkId).first();
  if (!c) return null;
  await env.DB.prepare(`DELETE FROM ebay_checks WHERE id=?`).bind(checkId).run();
  return c.item_id;
}

export async function importChecksFromBackup(env, list) {
  let n = 0;
  for (const c of (Array.isArray(list) ? list.slice(0, 1000) : [])) {
    if (!c || !QC_ID.test(c.id || '') || !QC_ID.test(c.item_id || '')) continue;
    const res = typeof c.results === 'object' && c.results ? JSON.stringify(c.results) : (c.results || null);
    const r = await env.DB.prepare(
      `INSERT OR IGNORE INTO ebay_checks (id, item_id, query, url, created_at, state, imported_at, outcome, reason, threshold, read_count, matched_count, bad_rows, results, late)
       SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM items WHERE id=?)`
    ).bind(c.id, c.item_id, String(c.query || '').slice(0, 300), c.url || null, c.created_at || Date.now(), c.state === 'done' ? 'done' : 'open',
      c.imported_at || null, c.outcome || null, c.reason || null, c.threshold ?? null, c.read_count ?? null, c.matched_count ?? null,
      c.bad_rows ?? null, res, c.late ? 1 : 0, c.item_id).run();
    if (r.meta && r.meta.changes) n++;
  }
  return n;
}
