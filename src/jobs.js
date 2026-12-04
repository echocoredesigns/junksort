// Persistent research queue stored in D1.
//
// Job states
//   queued     waiting to be sent
//   blocked    waiting because the monthly budget would be exceeded
//   submitted  sent to OpenAI (background response), budget reserved
//   finishing  result being saved (budget still reserved)
//   done       finished; actual cost recorded
//   failed     finished with an error; cost recorded (0 only if OpenAI clearly refused it)
//   uncertain  we can't tell whether OpenAI ran/billed it; the full reservation is
//              recorded as spent so the budget can never be under-counted
//   canceled   never sent
//
// Budget rule: a job can only move to "submitted" in a single SQL statement that
// also checks  spent + outstanding reservations + this reservation <= limit.
// D1 runs each statement atomically, so two runners can't both use the same money.
import { getSettings, monthKey, parseJSON, uid, getMeta, setMeta } from './db.js';
import {
  maxCost, buildIdentifyRequest, buildResearchRequest, buildListingRequest,
  openai, outputJSON, costFromResponse, cleanValuation
} from './ai.js';
import { signedPhotoUrl } from './auth.js';
import { buildComparison, MARKETS, marketKey, shortTitle, guessCategory, isShippable, BLOCK_NOTES } from './markets.js';
import { buildEvidenceRequest, evidenceUrls, applyEvidence, evidenceFailed, bestEvidence, evidenceOption, fulfillment } from './evidence.js';
// Job kind 'evidence' (eBay screenshot analysis) stores its research-session id in the jobs
// "platform" column, so the existing queue, de-duplication and budget code handle it unchanged.
// It never changes the item's research state, preliminary estimate or online research.

const MAX_RUNNING = 4;
const MAX_ATTEMPTS = 3;
const MAX_UNCERTAIN_RETRIES = 1;
const OPENAI_CALLS_PER_RUN = 40; // Cloudflare allows 50 outgoing requests per invocation

// Money counted against a month: final costs plus live reservations.
const MONTH_SPEND_SQL = `SELECT COALESCE(SUM(CASE
    WHEN state IN ('submitted','finishing') THEN MAX(reserved, cost)
    WHEN state IN ('done','failed','uncertain') THEN cost
    ELSE 0 END), 0) FROM jobs WHERE month=?`;

export async function refreshBudget(env, s) {
  s = s || await getSettings(env);
  const month = monthKey();
  const r = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN state IN ('done','failed','uncertain') THEN cost ELSE 0 END),0) AS spent,
       COALESCE(SUM(CASE WHEN state IN ('submitted','finishing') THEN MAX(reserved,cost) ELSE 0 END),0) AS reserved,
       COUNT(DISTINCT CASE WHEN kind='identify' AND state IN ('done','failed','uncertain') THEN item_id END) AS items,
       COALESCE(SUM(CASE WHEN state IN ('done','failed','uncertain') THEN cost ELSE 0 END),0) AS item_cost
     FROM jobs WHERE month=?`).bind(month).first();
  const b = {
    month, limit: s.budget, spent: r.spent || 0, reserved: r.reserved || 0,
    remaining: Math.max(0, s.budget - (r.spent || 0) - (r.reserved || 0)),
    perItem: r.items ? r.item_cost / r.items : null,
    at: Date.now()
  };
  b.warn = b.spent + b.reserved >= s.budget * 0.8;
  await setMeta(env, 'budget', JSON.stringify(b));
  return b;
}

// Cheap read for frequent polling (one row); recomputed when stale.
export async function budgetStatus(env, s) {
  const b = parseJSON(await getMeta(env, 'budget'));
  s = s || await getSettings(env);
  if (!b || b.month !== monthKey() || b.limit !== s.budget || Date.now() - b.at > 10 * 60000) return refreshBudget(env, s);
  return b;
}

export async function enqueue(env, item, kind, { manual = false, delayMs = 0, platform = null } = {}) {
  const manualVal = manual === 2 ? 2 : (manual ? 1 : 0);
  // Avoid duplicates: if the same job is already waiting, refresh it instead.
  const existing = await env.DB.prepare(
    `SELECT id FROM jobs WHERE item_id=? AND kind=? AND COALESCE(platform,'')=? AND state IN ('queued','blocked')`
  ).bind(item.id, kind, platform || '').first();
  const now = Date.now();
  if (!existing && manualVal !== 2 && (kind === 'research' || kind === 'listing')) {
    // Already being worked on for these exact details (e.g. Update tapped twice): don't pay twice.
    const busy = await env.DB.prepare(
      `SELECT id FROM jobs WHERE item_id=? AND kind=? AND COALESCE(platform,'')=? AND state IN ('submitted','finishing') AND edit_rev>=? AND id_rev>=?`
    ).bind(item.id, kind, platform || '', item.edit_rev, item.id_rev).first();
    if (busy) return;
  }
  if (existing) {
    await env.DB.prepare(`UPDATE jobs SET edit_rev=?, id_rev=?, manual=MAX(manual,?), updated_at=?, next_check_at=? WHERE id=?`)
      .bind(item.edit_rev, item.id_rev, manualVal, now, now + delayMs, existing.id).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO jobs (id,item_id,kind,state,edit_rev,id_rev,month,manual,created_at,updated_at,next_check_at,platform)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(uid(), item.id, kind, 'queued', item.edit_rev, item.id_rev, monthKey(), manualVal, now, now, now + delayMs, platform).run();
  }
  if (kind !== 'listing') await setResearchState(env, item.id);
}

export async function cancelResale(env, itemId) {
  await env.DB.prepare(`UPDATE jobs SET state='canceled', updated_at=? WHERE item_id=? AND kind IN ('research','listing') AND state IN ('queued','blocked')`)
    .bind(Date.now(), itemId).run();
  await setResearchState(env, itemId);
}

async function getItem(env, id) {
  return env.DB.prepare(`SELECT * FROM items WHERE id=?`).bind(id).first();
}

async function photoUrls(env, itemId, origin) {
  const { results } = await env.DB.prepare(`SELECT id FROM photos WHERE item_id=? ORDER BY pos, created_at`).bind(itemId).all();
  const out = [];
  for (const p of results) out.push(await signedPhotoUrl(env, origin, p.id));
  return out;
}

export async function setResearchState(env, itemId) {
  const j = await env.DB.prepare(
    `SELECT
      SUM(CASE WHEN state IN ('submitted','finishing') THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN state='queued' THEN 1 ELSE 0 END) AS queued,
      SUM(CASE WHEN state='blocked' THEN 1 ELSE 0 END) AS blocked
     FROM jobs WHERE item_id=? AND kind NOT IN ('listing','evidence')`).bind(itemId).first();
  const item = await getItem(env, itemId);
  if (!item) return;
  let st = 'done';
  if (j.running) st = 'running';
  else if (j.queued) st = 'queued';
  else if (j.blocked) st = 'budget';
  else if (item.research_error) st = 'failed';
  else if (!item.ai_id) st = 'none';
  if (st !== item.research_state) {
    await env.DB.prepare(`UPDATE items SET research_state=?, updated_at=? WHERE id=?`).bind(st, Date.now(), itemId).run();
  }
}

export async function bundleMembers(env, bundleId) {
  const { results } = await env.DB.prepare(`SELECT * FROM items WHERE bundle_id=? ORDER BY num`).bind(bundleId).all();
  return results;
}

// Which marketplace option is "the" price shown for an item: the owner's choice if
// they picked one, otherwise the recommendation. Old (v1) valuations have no options.
export function mainOption(val, chosen) {
  if (!val) return null;
  const opts = val.comparison || [];
  if (opts.length) return opts.find((o) => o.key === chosen) || opts.find((o) => o.key === val.recommended) || opts[0];
  return {
    key: marketKey(val.recommended_platform), platform: val.recommended_platform, list_price: val.list_price,
    range_low: val.range_low, range_high: val.range_high, quick_sale: val.quick_sale, min_offer: val.min_offer,
    net: val.est_net, fees: val.est_fees, shipping_cost: val.est_shipping, legacy: true
  };
}

// Short, display-ready summary stored on the item so the phone's frequent
// refreshes never have to parse every item's full research.
export async function updateSummary(env, itemId) {
  const it = await getItem(env, itemId);
  if (!it) return;
  const id = parseJSON(it.ai_id), raw = parseJSON(it.ai_val);
  const { val, ev } = await effectiveValuation(env, it);
  const opt = mainOption(val, it.chosen_platform);
  const orig = mainOption(raw, it.chosen_platform);
  let ph = await env.DB.prepare(`SELECT id, COUNT(*) OVER () AS n FROM photos WHERE item_id=? ORDER BY pos, created_at LIMIT 1`).bind(itemId).first();
  let members = null;
  if (it.kind === 'bundle') {
    members = await bundleMembers(env, itemId);
    if (!ph && members.length) {
      ph = await env.DB.prepare(`SELECT id, 0 AS n FROM photos WHERE item_id=? ORDER BY pos, created_at LIMIT 1`).bind(members[0].id).first();
    }
  }
  const sum = {
    v: 4,
    title: shortTitle((id && id.short_name) || (val && val.identified_as) || (id && id.title)) || null,
    model: id ? id.model_number || id.model || null : null,
    category: guessCategory(id),
    verdict: (val && val.verdict) || (id && id.verdict) || null,
    preliminary: !val,
    low: opt ? opt.range_low : id ? id.prelim_low : null,
    high: opt ? opt.range_high : id ? id.prelim_high : null,
    price: (opt && opt.list_price) || (id && id.prelim_high) || null,
    net: opt ? opt.net ?? null : null,
    platform: (opt && opt.platform) || (id && id.suggested_platform) || null,
    collectible: id ? id.collectible_potential : null,
    idconf: id ? id.id_confidence : null,
    identified: !!id || it.kind === 'bundle',
    bundle_hint: !!((val && val.sell_mode === 'bundle') || (!val && id && id.bundle_hint)),
    members: members ? members.map((m) => m.num) : null,
    has_function: id ? id.has_function !== false : true,
    retail_low: id && id.retail_low != null ? id.retail_low : null,
    retail_high: id && id.retail_high != null ? id.retail_high : (id && id.retail_low != null ? id.retail_low : null),
    unexported: 0,
    photo: ph ? ph.id : null,
    photos: ph ? ph.n : 0,
    // 2.2.1: where the value comes from, the eBay sold evidence behind it, and the AI estimate it replaced.
    source: ev ? 'ebay_evidence' : raw ? 'research' : 'preliminary',
    ev: ev ? {
      session: ev.id, level: ev.r.level, sales: ev.r.observed.exact_sales, low: ev.r.observed.low, high: ev.r.observed.high,
      deleted: ev.deleted, cond_changed: ev.condChanged, cond_at: ev.r.owner_condition === undefined ? undefined : ev.r.owner_condition,
      ...fulfillment(ev.r)
    } : null,
    orig: ev ? {
      low: orig ? orig.range_low : id ? id.prelim_low : null, high: orig ? orig.range_high : id ? id.prelim_high : null,
      platform: (orig && orig.platform) || (id && id.suggested_platform) || null, net: orig ? orig.net ?? null : null
    } : null
  };
  {
    const ids = [itemId].concat(members ? members.map((m) => m.id) : []);
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM photos WHERE exported_at IS NULL AND item_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).first();
    sum.unexported = r.n;
  }
  await env.DB.prepare(`UPDATE items SET summary=?, updated_at=? WHERE id=?`).bind(JSON.stringify(sum), Date.now(), itemId).run();
}

function researchWorthIt(id, s) {
  const worth = (id.prelim_high || 0) >= s.minNet * 0.75; // $15 when the minimum is $20
  const rare = id.collectible_potential !== 'none';
  const unsure = id.id_confidence === 'low' || id.value_confidence === 'low';
  return worth || rare || unsure;
}

// ---------- applying finished results (never let an older job overwrite a newer result) ----------
async function applyIdentify(env, job, item, data, s) {
  if (item.ai_id_rev != null && job.id_rev < item.ai_id_rev) return 'superseded';
  const needsInfo = (data.needs_photos && data.needs_photos.length > 0 && data.id_confidence !== 'high') ? 1 : 0;
  await env.DB.prepare(`UPDATE items SET ai_id=?, ai_id_at=?, ai_id_rev=?, needs_info=?, research_error=NULL, updated_at=? WHERE id=?`)
    .bind(JSON.stringify(data), Date.now(), job.id_rev, needsInfo, Date.now(), item.id).run();
  if (job.id_rev < item.id_rev) return 'stale'; // newer photos arrived; a newer identify job is queued
  // Identification is new: any older valuation is now outdated (its rev is lower), so refresh it
  // when research is worthwhile or a valuation already existed.
  const fresh = await getItem(env, item.id);
  // Never start resale research against the owner's decision (Keep / Donate / Trash).
  if (!['new', 'ready', 'listed'].includes(fresh.status)) return 'ok';
  const wantsToSell = ['ready', 'listed'].includes(fresh.status); // e.g. the camera's Sell toggle
  // 2.4: automatic AI price research only when the owner turned it on in Settings (off by default).
  // Identification and listing writing never depend on it; earlier research is kept as is.
  if (s.autoResearch && (wantsToSell || researchWorthIt(data, s) || fresh.ai_val)) await enqueue(env, fresh, 'research');
  return 'ok';
}

function fillMain(val, best) {
  Object.assign(val, {
    recommended_platform: best.platform, range_low: best.range_low, range_high: best.range_high,
    list_price: best.list_price, quick_sale: best.quick_sale, min_offer: best.min_offer, max_price: best.range_high,
    est_net: best.net, est_fees: best.fees, est_shipping: best.shipping_cost, ship_recommended: MARKETS[best.key].ships
  });
}

// ---------- effective valuation (2.2.1) ----------
// The value the app shows and uses everywhere. When the owner's eBay Product Research
// screenshots contain at least one exact sale, an evidence-based eBay option replaces the AI's
// eBay estimate; other marketplaces keep their AI estimates but are marked unsupported, and a
// viable evidence-backed eBay option is recommended over them (an unsupported estimate never
// outranks real sales). Computed from stored data only: never calls the AI. The stored AI
// results (ai_id, ai_val) are never modified, so deleting the evidence restores the old value.
export async function effectiveValuation(env, item, s) {
  const raw = parseJSON(item.ai_val);
  const ev = await bestEvidence(env, item);
  // 2.2.2: stored comparisons are re-evaluated under the current shipping rules (stored data
  // only, never an AI call), so items once blocked as "fragile" get their shipping options back.
  if (!ev && !(raw && Array.isArray(raw.comparison) && raw.comparison.length)) return { val: raw, ev: null };
  s = s || await getSettings(env);
  let idInfo = parseJSON(item.ai_id);
  if (item.kind === 'bundle') {
    const members = await bundleMembers(env, item.id);
    const ids = members.map((m) => parseJSON(m.ai_id)).filter(Boolean);
    idInfo = { size_class: ids.some((x) => !isShippable(x)) ? 'bulky' : 'medium', fragile: false };
  }
  const stored = raw && Array.isArray(raw.comparison) ? raw.comparison.filter((o) => !ev || o.key !== 'ebay').map((o) => {
    // An option blocked only by our own shipping rule is re-checked; one the AI itself judged
    // unsuitable stays unsuitable.
    let why = String(o.why || ''), viable = o.viable;
    for (const n of BLOCK_NOTES) if (why.includes(n)) { why = why.replace(n, '').trim(); viable = true; }
    const econ = /\s*\(Shipping, about \$[\d.]+( estimated)?, would cost more than it sells for\.\)/;
    if (econ.test(why)) { why = why.replace(econ, '').trim(); viable = true; } // re-judged below
    return {
      platform: o.platform, viable, list_price: o.list_price, range_low: o.range_low, range_high: o.range_high,
      quick_sale: o.quick_sale, min_offer: o.min_offer, shipping_cost: o.shipping_cost, packaging_cost: o.packaging, demand: o.demand, why
    };
  }) : [];
  if (!ev) {
    const val = applyComparison({ ...raw, options: stored }, idInfo, s);
    return { val, ev: null };
  }
  const others = stored;
  const merged = { ...(raw || {}), verdict: (raw && raw.verdict) || 'yellow', options: [evidenceOption(ev), ...others] };
  delete merged.comparison;
  const val = applyComparison(merged, idInfo, s);
  const o = ev.r.observed;
  const eb = val.comparison.find((x) => x.key === 'ebay');
  for (const x of val.comparison) {
    if (x.key === 'ebay') x.evidence = { sales: o.exact_sales, level: ev.r.level, low: o.low, high: o.high, ...fulfillment(ev.r) };
    else x.unsupported = true; // AI estimate only, no sold evidence
  }
  if (eb && eb.viable) { val.recommended = 'ebay'; fillMain(val, eb); }
  const main = val.comparison.find((x) => x.key === val.recommended);
  if (main && main.net != null) val.verdict = main.net >= s.minNet ? 'green' : main.net > 0 ? 'yellow' : 'red';
  if (val.verdict === 'green' && ['needs_id', 'not_worth'].includes(val.sell_mode)) val.sell_mode = 'individual';
  val.explanation = `Based on ${o.exact_sales} exact eBay sale${o.exact_sales === 1 ? '' : 's'} from your Product Research screenshots${ev.r.level === 'limited' ? ' (limited evidence: one sale is not an established market value)' : ''}.`;
  val.source = 'ebay_evidence';
  return { val, ev };
}

// Calculates fees/net for each marketplace and picks the recommendation (see markets.js),
// then fills the classic single-recommendation fields so older screens still work.
export function applyComparison(val, idInfo, s) {
  const cmp = buildComparison(val.options, idInfo, s);
  val.comparison = cmp.options;
  val.recommended = cmp.recommended;
  val.shippable = cmp.shippable;
  delete val.options;
  const best = cmp.recommended ? cmp.options.find((o) => o.key === cmp.recommended) : null;
  if (best) {
    fillMain(val, best);
    if (val.verdict !== 'blue') {
      if (val.sell_mode === 'bundle' && best.net < s.minNet) val.verdict = 'yellow';
      else if (best.net >= s.minNet && val.verdict !== 'green') val.verdict = 'green';
      else if (best.net < s.minNet && val.verdict === 'green') val.verdict = 'yellow';
    }
  } else if (val.verdict === 'green') {
    val.verdict = 'blue';
  }
  return val;
}

async function applyResearch(env, job, item, data, resp, s) {
  if (item.ai_val_rev != null && job.edit_rev < item.ai_val_rev) return 'superseded';
  let idInfo = parseJSON(item.ai_id);
  if (item.kind === 'bundle') {
    const members = await bundleMembers(env, item.id);
    const ids = members.map((m) => parseJSON(m.ai_id)).filter(Boolean);
    idInfo = { size_class: ids.some((x) => !isShippable(x)) ? 'bulky' : 'medium', fragile: false };
  }
  const val = applyComparison(cleanValuation(data, resp), idInfo, s);
  await env.DB.prepare(`UPDATE items SET ai_val=?, ai_val_at=?, ai_val_rev=?, research_error=NULL, updated_at=? WHERE id=?`)
    .bind(JSON.stringify(val), Date.now(), job.edit_rev, Date.now(), item.id).run();
  return job.edit_rev < item.edit_rev ? 'stale' : 'ok';
}

function listingWarnings(item) {
  const id = parseJSON(item.ai_id), val = parseJSON(item.ai_val);
  const w = [];
  if (!id) w.push('The item has not been identified yet.');
  else {
    if (id.id_confidence === 'low') w.push('Identification is uncertain: double-check the brand and model.');
    if (item.needs_info) w.push('The AI asked for more photos that have not been taken yet.');
  }
  if (!val) w.push('Price is a preliminary AI estimate (no online research).');
  else if (item.ai_val_rev != null && item.ai_val_rev < item.edit_rev) w.push('Price research is older than your latest changes.');
  return w;
}

// Listings are kept per marketplace. Older single listings are read as belonging to their platform.
export function allListings(item) {
  const map = parseJSON(item.listings, {}) || {};
  const legacy = parseJSON(item.listing);
  if (legacy) {
    const k = marketKey(legacy.platform) || 'facebook';
    if (!map[k]) map[k] = { ...legacy, rev: item.listing_rev ?? 0, legacy: true };
  }
  return map;
}

async function applyListing(env, job, item, data) {
  const key = job.platform || marketKey(data.platform) || 'facebook';
  const map = allListings(item);
  const cur = map[key];
  if (cur && cur.rev != null && job.edit_rev < cur.rev) return 'superseded';
  // Text the owner edited is never replaced except by an explicit "Rewrite" (manual=2).
  if (cur && cur.edited && cur.title && job.manual !== 2) return 'superseded';
  data.warnings = item.kind === 'bundle' ? [] : listingWarnings(item);
  if (item.kind === 'bundle' && !item.ai_val) data.warnings.push('Lot price is not researched yet.');
  map[key] = { ...data, platform: MARKETS[key] ? MARKETS[key].name : data.platform, key, rev: job.edit_rev, at: Date.now(), price: cur && cur.price != null ? cur.price : undefined };
  // Also keep the classic single "listing" column (the main marketplace) so an older app version still works.
  const mainKey = item.chosen_platform || key;
  const main = map[mainKey] || map[key];
  await env.DB.prepare(`UPDATE items SET listings=?, listing=?, listing_at=?, listing_rev=?, updated_at=? WHERE id=?`)
    .bind(JSON.stringify(map), JSON.stringify(main), Date.now(), job.edit_rev, Date.now(), item.id).run();
  return 'ok';
}

// ---------- the worker loop ----------
async function markItemError(env, itemId, kind, msg, job = null) {
  if (kind === 'evidence') { if (job) await evidenceFailed(env, job, msg); return; }
  if (kind === 'listing') return;
  await env.DB.prepare(`UPDATE items SET research_error=?, updated_at=? WHERE id=?`).bind(msg, Date.now(), itemId).run();
}

// Record a request we may have been billed for, at its full reservation, and try once more.
async function markUncertain(env, job, reason) {
  const r = await env.DB.prepare(
    `UPDATE jobs SET state='uncertain', cost=MAX(cost, reserved), reserved=0, error=?, updated_at=? WHERE id=? AND state IN ('submitted','finishing')`
  ).bind(reason.slice(0, 300), Date.now(), job.id).run();
  if (!r.meta || r.meta.changes !== 1) return;
  const prior = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE item_id=? AND kind=? AND state='uncertain'`).bind(job.item_id, job.kind).first();
  const item = await getItem(env, job.item_id);
  const again = job.kind === 'evidence' ? { delayMs: 60000, platform: job.platform } : { delayMs: 60000 };
  if (item && prior.n <= MAX_UNCERTAIN_RETRIES) await enqueue(env, item, job.kind, again);
  else if (item) await markItemError(env, item.id, job.kind, 'Connection problems with OpenAI. Tap Retry.', job);
  if (item && job.kind !== 'listing') await setResearchState(env, item.id);
}

async function submitQueued(env, origin, s, budget) {
  const running = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE state IN ('submitted','finishing')`).first();
  let slots = MAX_RUNNING - (running.n || 0);
  if (slots <= 0) return;
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT * FROM jobs WHERE state IN ('queued','blocked') AND next_check_at<=?
     ORDER BY CASE kind WHEN 'identify' THEN 0 WHEN 'research' THEN 1 WHEN 'evidence' THEN 1 ELSE 2 END, created_at LIMIT 20`
  ).bind(now).all();
  for (const job of results) {
    if (slots <= 0 || budget.calls >= OPENAI_CALLS_PER_RUN) break;
    const item = await getItem(env, job.item_id);
    if (!item) { await env.DB.prepare(`UPDATE jobs SET state='canceled', updated_at=? WHERE id=?`).bind(now, job.id).run(); continue; }
    if (job.kind === 'listing') {
      // Write listings from finished research, not half-finished research.
      const busy = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE item_id=? AND kind NOT IN ('listing','evidence') AND state IN ('queued','submitted','finishing')`).bind(item.id).first();
      if (busy.n) continue;
    }
    let req, shotCount = 0;
    try {
      const members = item.kind === 'bundle' ? await bundleMembers(env, item.id) : null;
      if (job.kind === 'identify') {
        if (item.kind === 'bundle') throw new Error('Lots are not identified from photos');
        req = buildIdentifyRequest(env, item, await photoUrls(env, item.id, origin), s);
      } else if (job.kind === 'research') req = buildResearchRequest(env, item, s, members);
      else if (job.kind === 'evidence') {
        const ses = await env.DB.prepare(`SELECT * FROM research_sessions WHERE id=? AND item_id=?`).bind(job.platform, item.id).first();
        if (!ses) throw new Error('Research session no longer exists');
        const urls = await evidenceUrls(env, origin, ses.id);
        if (!urls.length) throw new Error('No screenshots to analyze');
        if (urls.length > 8) throw new Error('Too many screenshots (max 8). Delete some and analyze again.');
        shotCount = urls.length;
        req = buildEvidenceRequest(env, item, ses, urls);
      }
      else {
        const val = (await effectiveValuation(env, item, s)).val, id = parseJSON(item.ai_id);
        const key = job.platform || item.chosen_platform || (val && (val.recommended || marketKey(val.recommended_platform))) || marketKey(id && id.suggested_platform) || 'ebay';
        const opt = val && (val.comparison || []).find((o) => o.key === key);
        const existing = allListings(item)[key];
        const price = (existing && existing.price) || (key === (item.chosen_platform || (val && val.recommended)) ? item.ask_price : null) || (opt && opt.list_price) || (val && val.list_price) || (id && id.prelim_high) || null;
        if (!job.platform) await env.DB.prepare(`UPDATE jobs SET platform=? WHERE id=?`).bind(key, job.id).run();
        job.platform = key;
        req = buildListingRequest(env, item, s, MARKETS[key] ? MARKETS[key].name : key, price, members);
      }
    } catch (e) {
      await env.DB.prepare(`UPDATE jobs SET state='failed', error=?, updated_at=? WHERE id=?`).bind('Could not build request: ' + e.message, now, job.id).run();
      if (job.kind === 'evidence') await evidenceFailed(env, job, e.message);
      continue;
    }
    const reserve = maxCost(req);
    const month = monthKey();
    // Atomic: claim the job only if the reservation still fits in the budget.
    const claim = await env.DB.prepare(
      `UPDATE jobs SET state='submitted', reserved=?, cost=0, model=?, month=?, attempts=attempts+1, response_id=NULL, error=NULL, updated_at=?, next_check_at=?
       WHERE id=? AND state IN ('queued','blocked') AND (${MONTH_SPEND_SQL}) + ? <= ?`
    ).bind(reserve, req.model, month, now, now + 3000, job.id, month, reserve, s.budget).run();
    if (!claim.meta || claim.meta.changes !== 1) {
      const still = await env.DB.prepare(`SELECT state FROM jobs WHERE id=?`).bind(job.id).first();
      if (still && still.state === 'queued') {
        await env.DB.prepare(`UPDATE jobs SET state='blocked', updated_at=? WHERE id=?`).bind(now, job.id).run();
        if (job.kind === 'evidence') await env.DB.prepare(`UPDATE research_sessions SET state='budget', updated_at=? WHERE id=?`).bind(now, job.platform).run();
        if (job.kind !== 'listing') await setResearchState(env, item.id);
      }
      continue;
    }
    slots--;
    budget.changed = true;
    if (job.kind === 'evidence') {
      await env.DB.prepare(`UPDATE research_sessions SET state='analyzing', error=NULL, analyzed_shots=?, updated_at=? WHERE id=?`).bind(shotCount, now, job.platform).run();
      await env.DB.prepare(`UPDATE items SET updated_at=? WHERE id=?`).bind(now, item.id).run();
    }
    if (job.kind !== 'listing') await setResearchState(env, item.id);
    budget.calls++;
    let resp;
    try {
      resp = await openai(env, 'POST', '/responses', req);
    } catch (e) {
      const st = e.status || 0;
      if (st === 429 && /quota|billing|credit/i.test(e.message)) {
        await env.DB.prepare(`UPDATE jobs SET state='failed', reserved=0, error=?, updated_at=? WHERE id=?`).bind(e.message, Date.now(), job.id).run();
        await markItemError(env, item.id, job.kind, friendlyError(e), job);
      } else if (st === 429 && job.attempts + 1 < MAX_ATTEMPTS) {
        // Rate-limited: OpenAI did not run it. Try again later.
        await env.DB.prepare(`UPDATE jobs SET state='queued', reserved=0, updated_at=?, next_check_at=? WHERE id=?`).bind(Date.now(), Date.now() + 60000, job.id).run();
      } else if (st >= 400 && st < 500 && st !== 408 && st !== 409) {
        // Clearly rejected (bad key, bad model, bad parameter): not run, not billed. No automatic resend.
        await env.DB.prepare(`UPDATE jobs SET state='failed', reserved=0, error=?, updated_at=? WHERE id=?`).bind(e.message, Date.now(), job.id).run();
        await markItemError(env, item.id, job.kind, friendlyError(e), job);
      } else {
        // Timeout, network drop or server error: OpenAI may or may not have started it.
        await markUncertain(env, job, 'Unclear whether OpenAI received the request: ' + (e.message || e));
      }
      if (job.kind !== 'listing') await setResearchState(env, item.id);
      continue;
    }
    await env.DB.prepare(`UPDATE jobs SET response_id=?, updated_at=? WHERE id=?`).bind(resp.id, Date.now(), job.id).run();
    if (['completed', 'failed', 'incomplete', 'cancelled'].includes(resp.status)) {
      await finish(env, { ...job, model: req.model, reserved: reserve, response_id: resp.id }, resp, s);
    }
  }
}

function friendlyError(e) {
  const m = e.message || '';
  if (e.status === 401) return 'OpenAI rejected the API key. Check the OPENAI_API_KEY secret in Cloudflare.';
  if (e.status === 429 && /quota|billing|credit/i.test(m)) return 'OpenAI account is out of credit. Add credit at platform.openai.com (Settings → Billing).';
  if (e.status === 429) return 'OpenAI is busy (rate limit). Tap Retry in a minute.';
  if ((e.status === 404 || e.status === 400) && /model/i.test(m)) return 'The AI model is not available to your OpenAI account: ' + m.slice(0, 120);
  return 'Research failed: ' + m.slice(0, 160);
}

async function finish(env, job, resp, s) {
  const claim = await env.DB.prepare(`UPDATE jobs SET state='finishing', updated_at=? WHERE id=? AND state='submitted'`).bind(Date.now(), job.id).run();
  if (!claim.meta || claim.meta.changes !== 1) return; // another runner is finishing it
  const reserved = job.reserved || 0;
  // Actual cost from usage; if OpenAI reported no usage on a failed run, count the reservation.
  const cost = resp.usage ? costFromResponse(job.model, resp).cost : reserved;
  const item = await getItem(env, job.item_id);
  let state = 'failed', err = null;
  if (resp.status === 'completed') {
    if (!item) { state = 'done'; err = 'Item was deleted'; }
    else {
      try {
        const data = outputJSON(resp);
        let r;
        if (job.kind === 'identify') r = await applyIdentify(env, job, item, data, s);
        else if (job.kind === 'research') r = await applyResearch(env, job, item, data, resp, s);
        else if (job.kind === 'evidence') r = await applyEvidence(env, job, item, data);
        else r = await applyListing(env, job, item, data);
        state = 'done';
        if (r === 'superseded') err = 'Superseded by a newer result';
        await updateSummary(env, item.id);
      } catch (e) { err = 'Could not read AI result: ' + (e.message || e); }
    }
  } else {
    err = (resp.error && resp.error.message) || (resp.incomplete_details && ('Incomplete: ' + resp.incomplete_details.reason)) || ('AI status ' + resp.status);
  }
  await env.DB.prepare(`UPDATE jobs SET state=?, cost=?, reserved=0, error=?, updated_at=? WHERE id=?`)
    .bind(state, cost, err, Date.now(), job.id).run();
  if (item) {
    await env.DB.prepare(`UPDATE items SET cost_total=cost_total+? WHERE id=?`).bind(cost, item.id).run();
    if (state === 'failed') await markItemError(env, item.id, job.kind, ('Research failed: ' + err).slice(0, 200), job);
    if (job.kind !== 'listing') await setResearchState(env, item.id);
    // A listing that was waiting for this research can now be written.
  }
}

async function pollSubmitted(env, s, budget) {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT * FROM jobs WHERE state='submitted' AND response_id IS NOT NULL AND next_check_at<=? ORDER BY next_check_at LIMIT 8`
  ).bind(now).all();
  for (const job of results) {
    if (budget.calls >= OPENAI_CALLS_PER_RUN) break;
    budget.calls++;
    try {
      const resp = await openai(env, 'GET', '/responses/' + encodeURIComponent(job.response_id));
      if (resp.status === 'queued' || resp.status === 'in_progress') {
        const age = now - job.updated_at;
        if (age > 45 * 60000) {
          // Far too long: ask OpenAI to stop it, and count the full reservation.
          budget.calls++;
          await openai(env, 'POST', `/responses/${encodeURIComponent(job.response_id)}/cancel`).catch(() => {});
          await markUncertain(env, job, 'Took too long and was cancelled');
        } else {
          await env.DB.prepare(`UPDATE jobs SET next_check_at=? WHERE id=?`).bind(now + (age > 120000 ? 15000 : 4000), job.id).run();
        }
      } else {
        await finish(env, job, resp, s);
        budget.changed = true;
      }
    } catch (e) {
      if (now - job.updated_at > 45 * 60000) await markUncertain(env, job, 'Lost contact with OpenAI: ' + e.message);
      else await env.DB.prepare(`UPDATE jobs SET next_check_at=? WHERE id=?`).bind(now + 20000, job.id).run();
    }
  }
  // A runner stopped between claiming a job and recording OpenAI's reply: we don't know
  // whether it was sent, so count it as spent and retry once.
  const { results: lost } = await env.DB.prepare(
    `SELECT * FROM jobs WHERE (state='submitted' AND response_id IS NULL AND updated_at<?) OR (state='finishing' AND updated_at<?)`
  ).bind(now - 120000, now - 300000).all();
  for (const job of lost) { await markUncertain(env, job, 'Interrupted mid-request'); budget.changed = true; }
}

export async function processJobs(env, origin, { maxMs = 20000 } = {}) {
  if (!env.OPENAI_API_KEY) return;
  const start = Date.now();
  const s = await getSettings(env);
  if (!origin) origin = await getMeta(env, 'origin');
  if (!origin) return; // need the public URL to give OpenAI signed photo links
  const budget = { calls: 0, changed: false };
  try {
    do {
      await pollSubmitted(env, s, budget);
      await submitQueued(env, origin, s, budget);
      if (budget.calls >= OPENAI_CALLS_PER_RUN) break;
      // Keep looping only while something is running or due within seconds.
      const pending = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM jobs WHERE state IN ('submitted','finishing') OR (state='queued' AND next_check_at<=?)`
      ).bind(Date.now() + 5000).first();
      if (!pending.n) break;
      await new Promise((r) => setTimeout(r, 4000));
    } while (Date.now() - start < maxMs);
  } finally {
    if (budget.changed) await refreshBudget(env, s);
  }
}

// Throttled kick used from normal requests so results appear quickly while the app is open.
export async function maybeKick(env, ctx, origin) {
  const last = parseInt((await getMeta(env, 'last_kick')) || '0', 10);
  if (Date.now() - last < 3500) return;
  const active = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued','submitted','finishing')`).first();
  if (!active.n) return;
  await setMeta(env, 'last_kick', String(Date.now()));
  ctx.waitUntil(processJobs(env, origin, { maxMs: 8000 }).catch(() => {}));
}
