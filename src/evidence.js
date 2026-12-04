// eBay Product Research evidence (JunkSort 2.2, Phase A).
//
// The owner opens eBay Product Research in his own logged-in Chrome (JunkSort only builds
// the link), takes screenshots, and uploads them to the item. JunkSort never contacts eBay.
// The AI only READS the screenshots; all counting, duplicate handling and evidence tiers
// are done here in code, so the numbers shown are reproducible.
//
// Observed sales and the AI's recommendation are stored and shown separately. The item's
// preliminary estimate and online research (ai_id / ai_val) are never changed by this.

import { signedEvidenceUrl } from './auth.js';

const S = (type) => ({ type });
const N = { type: ['number', 'null'] };
const STR_N = { type: ['string', 'null'] };
const obj = (props) => ({ type: 'object', additionalProperties: false, properties: props, required: Object.keys(props) });
const arr = (items) => ({ type: 'array', items });
const en = (...vals) => ({ type: 'string', enum: vals });

export const EVIDENCE_SCHEMA = obj({
  page_check: obj({
    looks_like_product_research_sold: S('boolean'),
    search_keywords_seen: STR_N,
    note: STR_N
  }),
  page_average: obj({ avg_sold_price: N, total_sold: N }),
  rows: arr(obj({
    shot: S('integer'),
    row_in_shot: S('integer'),
    title: S('string'),
    avg_sold_price: N,
    avg_shipping: N,
    total_sold: N,
    total_sales: N,
    listing_format: STR_N,
    last_sold_date: STR_N,
    condition: STR_N,
    cut_off: S('boolean'),
    same_as_row_in_previous_shot: N,
    match: en('exact', 'near', 'unrelated'),
    reason: S('string')
  })),
  recommendation: obj({
    quick_sale: N,
    list_price: N,
    confidence: en('high', 'medium', 'low'),
    reasoning: S('string')
  }),
  suggested_keywords: STR_N,
  notes: STR_N
});

export function buildEvidenceRequest(env, item, session, shotUrls) {
  const id = item.ai_id ? JSON.parse(item.ai_id) : null;
  const owner = {
    owner_name_for_item: item.user_title || null,
    owner_notes: item.user_notes || null,
    owner_condition: item.condition || 'not specified',
    ai_identification: id && {
      title: id.title, short_name: id.short_name, brand: id.brand, model: id.model, model_number: id.model_number,
      approx_age: id.approx_age, visible_condition: id.visible_condition, item_type: id.item_type
    },
    search_keywords_used: session.keywords
  };
  const content = [{
    type: 'input_text',
    text: `The owner's item:\n${JSON.stringify(owner)}\n\nThere are ${shotUrls.length} screenshot(s), numbered 1 to ${shotUrls.length} in the order below. They are consecutive screenshots of the same results page, so neighbouring screenshots may overlap.`
  }];
  shotUrls.forEach((url) => content.push({ type: 'input_image', image_url: url, detail: 'high' }));
  return {
    model: env.MODEL_EVIDENCE || env.MODEL_BEST,
    background: true,
    store: true,
    reasoning: { effort: 'medium' },
    max_output_tokens: 6000,
    input: [
      { role: 'developer', content: EVIDENCE_INSTRUCTIONS },
      { role: 'user', content }
    ],
    text: { format: { type: 'json_schema', name: 'ebay_evidence', strict: true, schema: EVIDENCE_SCHEMA } }
  };
}

const EVIDENCE_INSTRUCTIONS = `You read screenshots of eBay Product Research (Sold tab) that the owner took himself, and match each sold row against the owner's item. You are a careful transcriber first and an appraiser second.

TRANSCRIBE every result row you can see, in every screenshot, top to bottom. For each row:
- shot: screenshot number (1-based). row_in_shot: position of the row within that screenshot (1-based, top first).
- title: the listing title exactly as shown (truncated is fine).
- avg_sold_price: the "Avg sold price" for that row in US dollars (the item price, NOT including shipping). avg_shipping: the row's "Avg shipping" (null if not shown; 0 only if it says free or $0.00).
- total_sold: the row's "Total sold" quantity (a row can represent several sales; null if not visible). total_sales: the row's total sales amount if shown, else null.
- listing_format (e.g. "Auction", "Fixed price", "Best offer", "Buy It Now") and last_sold_date exactly as shown, else null. condition if shown, else null.
- cut_off: true if the row is only partly visible at the top or bottom edge so some numbers cannot be read. Do not guess numbers for cut-off rows; use null.
- same_as_row_in_previous_shot: ONLY when this exact row (same title, same numbers, same date) is visibly repeated because this screenshot overlaps the previous one, give its row_in_shot number in the previous screenshot. Otherwise null. Two separate sales with identical details are NOT an overlap: only use this for the same row seen twice at the overlapping edge of consecutive screenshots.
- Never invent rows, prices, dates or quantities. If a number is unreadable, use null.

CLASSIFY each row against the owner's item:
- exact: the same item (same title/edition/year/model/size/variant as far as can be told). Condition differences are noted in reason but do not make it inexact.
- near: a related but different item (different size, year, variant, edition, lot, accessory, reproduction). Explain the difference in reason.
- unrelated: a different item that only matched the keywords. Say why in reason.
When unsure between exact and near, choose near.

page_average: the page's overall "Avg sold price" and "Total sold" summary if visible (it usually mixes unrelated listings; it is recorded only to show it is NOT used).
page_check: whether the screenshots look like eBay Product Research sold results, and the search keywords if visible (they may not be visible; that is fine).

RECOMMEND (separately from the transcription): quick_sale (price likely to sell within about a week) and list_price (a realistic asking price), in US dollars excluding shipping, based ONLY on the exact rows, considering their recency, condition versus the owner's condition, number of sales and listing format. These are recommendations, not observations: they need not equal the lowest or highest sale. If there are no exact rows, set both to null and confidence "low". With only one exact sale, confidence must be "low".
suggested_keywords: a better Product Research search if many rows were unrelated or near (short; may use -word exclusions), else null.
notes: anything the owner should know (e.g. unreadable screenshot, not a Sold tab, wrong item), else null.`;

const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const same = (a, b) => a != null && b != null && Math.abs(Number(a) - Number(b)) < 0.005;

// Turns the AI's transcription into counted evidence. Conservative duplicate rule: a row is
// treated as a screen overlap ONLY if the AI marked it as the same row as one in the
// immediately previous screenshot AND title, price, shipping, quantity and date all match.
// Identical-looking rows that are not marked, or not in consecutive screenshots, are kept.
export function summarize(data, shotCount) {
  const rows = (data.rows || []).map((r, i) => ({ ...r, idx: i }));
  const byShot = new Map();
  for (const r of rows) {
    if (!byShot.has(r.shot)) byShot.set(r.shot, new Map());
    byShot.get(r.shot).set(r.row_in_shot, r);
  }
  for (const r of rows) {
    r.overlap = false; r.overlap_flag = null;
    if (r.same_as_row_in_previous_shot == null) continue;
    const prev = byShot.get(r.shot - 1) && byShot.get(r.shot - 1).get(r.same_as_row_in_previous_shot);
    const identical = prev && norm(prev.title) === norm(r.title) && norm(r.title) !== '' &&
      same(prev.avg_sold_price, r.avg_sold_price) &&
      (prev.avg_shipping == null ? r.avg_shipping == null : same(prev.avg_shipping, r.avg_shipping)) &&
      (prev.total_sold == null ? r.total_sold == null : same(prev.total_sold, r.total_sold)) &&
      String(prev.last_sold_date || '') === String(r.last_sold_date || '');
    if (identical) r.overlap = true;
    else r.overlap_flag = 'The AI thought this row repeats one from the previous screenshot, but the details differ, so it is counted separately.';
  }
  const usable = rows.filter((r) => !r.overlap);
  const exact = usable.filter((r) => r.match === 'exact' && r.avg_sold_price != null && !r.cut_off);
  const exactUnreadable = usable.filter((r) => r.match === 'exact' && (r.avg_sold_price == null || r.cut_off));
  const near = usable.filter((r) => r.match === 'near');
  const unrelated = usable.filter((r) => r.match === 'unrelated');

  const sales = exact.reduce((n, r) => n + (r.total_sold && r.total_sold > 0 ? r.total_sold : 1), 0);
  const prices = exact.map((r) => r.avg_sold_price).sort((a, b) => a - b);
  const weighted = sales ? exact.reduce((t, r) => t + r.avg_sold_price * (r.total_sold && r.total_sold > 0 ? r.total_sold : 1), 0) / sales : null;
  const median = prices.length ? (prices.length % 2 ? prices[(prices.length - 1) / 2] : (prices[prices.length / 2 - 1] + prices[prices.length / 2]) / 2) : null;
  const ships = exact.map((r) => r.avg_shipping).filter((x) => x != null);

  const level = sales === 0 ? 'none' : sales === 1 ? 'limited' : 'multiple';
  let rec = data.recommendation || null;
  if (level === 'none') rec = null; // never a valuation without an exact sale
  else if (rec) {
    rec = { ...rec };
    if (level === 'limited') rec.confidence = 'low';
    if (rec.quick_sale == null && rec.list_price == null) rec = null;
  }

  return {
    level,
    observed: {
      exact_rows: exact.length,
      exact_sales: sales,
      low: prices.length ? prices[0] : null,
      high: prices.length ? prices[prices.length - 1] : null,
      median,
      weighted_avg: weighted,
      shipping_low: ships.length ? Math.min(...ships) : null,
      shipping_high: ships.length ? Math.max(...ships) : null
    },
    exact: exact.map(view), exact_unreadable: exactUnreadable.map(view), near: near.map(view), unrelated: unrelated.map(view),
    overlaps_removed: rows.filter((r) => r.overlap).length,
    overlap_flags: rows.filter((r) => r.overlap_flag).map(view),
    page_average: data.page_average || null,
    page_check: data.page_check || null,
    recommendation: rec,
    ai_recommendation_withheld: level === 'none' && !!(data.recommendation && (data.recommendation.quick_sale != null || data.recommendation.list_price != null)),
    suggested_keywords: data.suggested_keywords || null,
    notes: data.notes || null,
    shots: shotCount
  };
}

function view(r) {
  return {
    shot: r.shot, row: r.row_in_shot, title: r.title, price: r.avg_sold_price, shipping: r.avg_shipping,
    total_sold: r.total_sold, total_sales: r.total_sales, format: r.listing_format, last_sold: r.last_sold_date,
    condition: r.condition, cut_off: !!r.cut_off, reason: r.reason, flag: r.overlap_flag || null
  };
}

// ---------- storage helpers (used by worker.js and jobs.js) ----------

export async function evidenceUrls(env, origin, sessionId) {
  const { results } = await env.DB.prepare(`SELECT id FROM evidence WHERE session_id=? ORDER BY pos, created_at`).bind(sessionId).all();
  const out = [];
  for (const e of results) out.push(await signedEvidenceUrl(env, origin, e.id));
  return out;
}

export async function sessionsFor(env, itemId) {
  const { results: ss } = await env.DB.prepare(
    `SELECT id, keywords, url, created_at, updated_at, state, error, result, result_at, analyzed_shots FROM research_sessions WHERE item_id=? ORDER BY created_at DESC LIMIT 20`
  ).bind(itemId).all();
  const { results: ev } = await env.DB.prepare(`SELECT id, session_id, pos, bytes, created_at FROM evidence WHERE item_id=? ORDER BY pos, created_at`).bind(itemId).all();
  return ss.map((s) => ({
    ...s,
    result: s.result ? JSON.parse(s.result) : null,
    shots: ev.filter((e) => e.session_id === s.id)
  }));
}

// R2 keys and DB statements to remove all research evidence for some items.
export async function evidenceCleanup(env, ids) {
  if (!ids.length) return [];
  const qs = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`SELECT r2_key FROM evidence WHERE item_id IN (${qs})`).bind(...ids).all();
  for (let i = 0; i < results.length; i += 500) await env.PHOTOS.delete(results.slice(i, i + 500).map((r) => r.r2_key));
  return [
    env.DB.prepare(`DELETE FROM evidence WHERE item_id IN (${qs})`).bind(...ids),
    env.DB.prepare(`DELETE FROM research_sessions WHERE item_id IN (${qs})`).bind(...ids),
    env.DB.prepare(`DELETE FROM ebay_checks WHERE item_id IN (${qs})`).bind(...ids) // eBay quick checks (2.3)
  ];
}

export async function applyEvidence(env, job, item, data) {
  const ses = await env.DB.prepare(`SELECT * FROM research_sessions WHERE id=? AND item_id=?`).bind(job.platform, item.id).first();
  if (!ses) return 'superseded';
  // analyzed_shots was recorded when the request was sent (screenshots added later are not in it).
  const result = summarize(data, ses.analyzed_shots);
  result.analyzed_at = new Date().toISOString();
  result.owner_condition = item.condition || null; // the recommendation was made for this condition
  result.model = job.model || null;
  await env.DB.prepare(`UPDATE research_sessions SET state='done', error=NULL, result=?, result_at=?, updated_at=? WHERE id=?`)
    .bind(JSON.stringify(result), Date.now(), Date.now(), ses.id).run();
  await env.DB.prepare(`UPDATE items SET updated_at=? WHERE id=?`).bind(Date.now(), item.id).run();
  return 'ok';
}

export async function evidenceFailed(env, job, msg) {
  if (!job.platform) return;
  await env.DB.prepare(`UPDATE research_sessions SET state='failed', error=?, updated_at=? WHERE id=?`).bind(String(msg).slice(0, 200), Date.now(), job.platform).run();
  await env.DB.prepare(`UPDATE items SET updated_at=? WHERE id=?`).bind(Date.now(), job.item_id).run();
}

// ---------- effective valuation (2.2.1) ----------
// Picks ONE research session to drive the item's value (sessions are never combined, so the
// same sale seen in two searches is never counted twice). Deterministic order:
//   1. sessions whose analyzed screenshots are all still present (not needing revalidation)
//   2. stronger evidence: 2+ exact sales before 1 exact sale
//   3. more exact sales
//   4. more recent analysis
// Sessions with no exact sale never drive the value.
export async function bestEvidence(env, item) {
  const { results } = await env.DB.prepare(
    `SELECT id, keywords, result, result_at, analyzed_shots FROM research_sessions WHERE item_id=? AND result IS NOT NULL`
  ).bind(item.id).all();
  if (!results.length) return null;
  const { results: shots } = await env.DB.prepare(`SELECT session_id, created_at FROM evidence WHERE item_id=?`).bind(item.id).all();
  const cands = [];
  let newerEmpty = null;
  for (const s of results) {
    let r; try { r = JSON.parse(s.result); } catch { continue; }
    if (!r || !r.observed) continue;
    if (!(r.observed.exact_sales >= 1)) { if (!newerEmpty || s.result_at > newerEmpty.result_at) newerEmpty = { id: s.id, keywords: s.keywords, result_at: s.result_at }; continue; }
    const stillThere = shots.filter((e) => e.session_id === s.id && e.created_at <= s.result_at).length;
    const deleted = stillThere < (s.analyzed_shots || 0);
    const condChanged = Object.prototype.hasOwnProperty.call(r, 'owner_condition') && (r.owner_condition || null) !== (item.condition || null);
    cands.push({ id: s.id, keywords: s.keywords, result_at: s.result_at, r, deleted, condChanged });
  }
  if (!cands.length) return null;
  const tier = (c) => (c.r.level === 'multiple' ? 2 : 1);
  cands.sort((a, b) => (a.deleted - b.deleted) || (tier(b) - tier(a)) || (b.r.observed.exact_sales - a.r.observed.exact_sales) || (b.result_at - a.result_at));
  const best = cands[0];
  best.others = cands.length - 1;
  best.newer_without_sales = newerEmpty && newerEmpty.result_at > best.result_at ? newerEmpty : null;
  return best;
}

// The eBay marketplace option implied by the evidence, in the same shape the AI research
// produces, so the existing fee/net/viability code handles it. Selling range = the
// condition-adjusted recommendation (quick sale .. list price), so the expected sale price
// (its middle) always lies between quick sale and list price. Observed sales are kept apart.
export function evidenceOption(ev) {
  const o = ev.r.observed, rec = ev.r.recommendation;
  let lo, hi, list, quick;
  if (rec && (rec.quick_sale != null || rec.list_price != null)) {
    quick = rec.quick_sale != null ? rec.quick_sale : rec.list_price;
    list = rec.list_price != null ? rec.list_price : rec.quick_sale;
    lo = Math.min(quick, list); hi = Math.max(quick, list);
  } else {
    lo = hi = list = o.median; quick = null; // no recommendation: the observed median only
  }
  const ship = o.shipping_low != null ? (o.shipping_low + (o.shipping_high != null ? o.shipping_high : o.shipping_low)) / 2 : null;
  const n = o.exact_sales;
  const ful = fulfillment(ev.r);
  return {
    platform: 'eBay', viable: true, list_price: list, range_low: lo, range_high: hi, quick_sale: quick, min_offer: null,
    shipping_cost: ship, packaging_cost: null, demand: ev.r.level === 'multiple' ? 'strong' : 'moderate', verified_shipped: ful.shipped > 0,
    why: `Based on ${n} exact eBay sale${n === 1 ? '' : 's'} (sold ${fmt(o.low)}${o.high !== o.low ? '–' + fmt(o.high) : ''}, item price)${n === 1 ? ': limited evidence' : ''}.`
  };
}
const fmt = (n) => '$' + Number(n).toFixed(2).replace(/\.00$/, '');

// A sale counts as VERIFIED SHIPPED only when its row shows a shipping charge (including $0 /
// free shipping). A row without shipping information may have been local pickup: unknown.
export function fulfillment(r) {
  const rows = (r && r.exact) || [];
  let shipped = 0, unknown = 0;
  for (const x of rows) {
    const k = x.total_sold && x.total_sold > 0 ? x.total_sold : 1;
    if (x.shipping != null) shipped += k; else unknown += k;
  }
  return { shipped, unknown };
}
