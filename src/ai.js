// OpenAI request builders, structured-output schemas and cost accounting.
// Uses the OpenAI Responses API with background mode so long research jobs
// never depend on the phone staying open.

// Approximate prices in US$ per 1M tokens. Deliberately on the high side of
// published figures so the in-app budget overestimates rather than under.
export const PRICES = {
  'gpt-6.1-terra': { in: 1.0, cached: 0.05, out: 5.0 },
  'gpt-6-luna': { in: 0.10, cached: 0.01, out: 0.50 },
  default: { in: 2.0, cached: 0.2, out: 10.0 }
};
export const SEARCH_CALL_PRICE = 0.01; // $10 per 1,000 web search calls

// Worst-case cost of a request, reserved against the monthly budget before it
// is sent and replaced by the actual cost when it finishes.
// Deliberately pessimistic: images counted at 3,000 tokens, each search assumed
// to add 12,000 content tokens that are re-read on every later step, two extra
// searches beyond max_tool_calls (reports exist of the cap being exceeded),
// the full max_output_tokens, plus a 25% margin.
export function maxCost(req) {
  const p = priceFor(req.model);
  let chars = 0, hi = 0, lo = 0;
  for (const m of req.input || []) {
    if (typeof m.content === 'string') chars += m.content.length;
    else for (const c of m.content || []) {
      if (c.type === 'input_text') chars += c.text.length;
      if (c.type === 'input_image') c.detail === 'low' ? lo++ : hi++;
    }
  }
  chars += JSON.stringify(req.text || {}).length;
  const baseIn = chars / 3 + hi * 3000 + lo * 300;
  const searches = req.tools && req.tools.length ? (req.max_tool_calls || 4) + 2 : 0;
  const inTokens = (baseIn + searches * 12000) * (1 + searches);
  const cost = (inTokens * p.in + (req.max_output_tokens || 8000) * p.out) / 1e6 + searches * SEARCH_CALL_PRICE;
  return Math.round(cost * 1.25 * 10000) / 10000;
}

export function priceFor(model) {
  return PRICES[model] || PRICES.default;
}

export function costFromResponse(model, resp) {
  const p = priceFor(model);
  const u = resp && resp.usage ? resp.usage : {};
  const input = u.input_tokens || 0;
  const cached = (u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0;
  const output = u.output_tokens || 0;
  let searches = 0;
  for (const o of (resp && resp.output) || []) {
    if (o.type === 'web_search_call' && (!o.action || o.action.type === 'search' || !o.action.type)) searches++;
  }
  const tokenCost = ((input - cached) * p.in + cached * p.cached + output * p.out) / 1e6;
  return { cost: tokenCost + searches * SEARCH_CALL_PRICE, searches, input, output };
}

// ---------- JSON schemas (strict structured outputs) ----------
const S = (type) => ({ type });
const N = { type: ['number', 'null'] };
const STR_N = { type: ['string', 'null'] };
const obj = (props) => ({ type: 'object', additionalProperties: false, properties: props, required: Object.keys(props) });
const arr = (items) => ({ type: 'array', items });
const en = (...vals) => ({ type: 'string', enum: vals });

export const ID_SCHEMA = obj({
  item_type: S('string'),
  short_name: S('string'),
  title: S('string'),
  category: S('string'),
  brand: STR_N,
  manufacturer: STR_N,
  model: STR_N,
  model_number: STR_N,
  approx_age: STR_N,
  materials: STR_N,
  visible_condition: S('string'),
  accessories_seen: arr(S('string')),
  missing_components: arr(S('string')),
  collectible_potential: en('none', 'possible', 'likely'),
  id_confidence: en('high', 'medium', 'low'),
  needs_photos: arr(obj({ what: S('string'), why: S('string') })),
  size_class: en('small', 'medium', 'large', 'bulky'),
  fragile: S('boolean'),
  est_weight_lb: N,
  prelim_low: N,
  prelim_high: N,
  prelim_basis: S('string'),
  value_confidence: en('high', 'medium', 'low'),
  suggested_platform: S('string'),
  ship_recommended: S('boolean'),
  bundle_hint: S('boolean'),
  has_function: S('boolean'),
  retail_low: N,
  retail_high: N,
  retail_basis: STR_N,
  verdict: en('green', 'yellow', 'red', 'blue'),
  donate_ok: S('boolean'),
  summary: S('string')
});

const OPTION = obj({
  platform: S('string'),
  viable: S('boolean'),
  list_price: N,
  range_low: N,
  range_high: N,
  quick_sale: N,
  min_offer: N,
  shipping_cost: N,
  shipping_paid_by: en('buyer', 'seller', 'none'),
  packaging_cost: N,
  demand: en('strong', 'moderate', 'weak'),
  why: S('string')
});

export const VAL_SCHEMA = obj({
  identified_as: S('string'),
  evidence: arr(obj({
    kind: en('sold', 'asking', 'retail', 'comparable'),
    platform: S('string'),
    title: S('string'),
    price: N,
    url: STR_N,
    date: STR_N,
    note: STR_N
  })),
  options: arr(OPTION),
  verdict: en('green', 'yellow', 'red', 'blue'),
  sell_mode: en('individual', 'bundle', 'not_worth', 'needs_id'),
  confidence: en('high', 'medium', 'low'),
  explanation: S('string'),
  donate_suggestion: S('boolean'),
  caveats: STR_N
});

export const LISTING_SCHEMA = obj({
  platform: S('string'),
  title: S('string'),
  description: S('string'),
  condition_line: S('string'),
  keywords: arr(S('string')),
  category: STR_N
});

const RULES = `Hard rules:
- Never invent model numbers, specifications, dates, materials or condition details. If something is not visible or not known, use null or say "unknown".
- OWNER-CONFIRMED FACTS (owner_condition, works, owner notes, corrected name) ALWAYS override anything in ai_identification, including its visible_condition, missing_components and uncertainty notes.
- "New — factory sealed" means unopened in the original manufacturer seal: describe and price it as new and sealed, assume contents are complete as packaged, and never mention testing, missing parts or checking the contents. "New — open box" means new and unused but opened.
- Never state or imply the item works unless the owner confirmed "works: yes". If works is "unknown" and the item is not factory sealed, treat it as untested.
- Never invent prices, sales, listings, links or sources. Never claim you saw Facebook Marketplace listings unless a search result actually showed them.
- Avoid false precision: round prices to sensible whole dollars and give ranges. Do not give numeric probabilities of selling or guaranteed selling times.
- Never recommend trashing an item that could be rare, collectible or valuable just because an early estimate is low; use verdict "blue" (needs more research) instead.
- Prefer donating usable items over trashing them, and suggest bundling (bundle_hint / sell_mode "bundle") when low-value items would sell better as a lot with similar items.`;

const MKT_NAMES = { ebay: 'eBay', facebook: 'Facebook Marketplace', vinted: 'Vinted', mercari: 'Mercari', poshmark: 'Poshmark', craigslist: 'Craigslist', offerup: 'OfferUp' };
export const enabledMarkets = (s) => Object.keys(MKT_NAMES).filter((k) => s.markets && s.markets[k]).map((k) => MKT_NAMES[k]);

const SELLING = (s) => `Owner context:
- Location: ${s.city || ''} ${s.region || ''} ZIP ${s.zip} (USA).
- Marketplaces the owner uses: ${enabledMarkets(s).join(', ')}. Only consider these.
- Preference: ${s.marketPref === 'ebay' ? 'PREFER eBay for anything reasonably easy to ship: its national audience means items actually sell. Use local pickup for heavy, bulky or cheap items that are impractical to ship; fragile items can still ship when packed carefully.' : s.marketPref === 'local' ? 'prefer local pickup when practical; ship only when clearly better.' : 'balanced: pick whatever is most likely to sell for a good net amount.'}
- Minimum worthwhile net proceeds: $${s.minNet}. The owner is decluttering, not running a business: an item that actually sells beats a slightly higher theoretical profit that sits unsold for months.
Marketplace rules:
- Facebook Marketplace, Craigslist and OfferUp: LOCAL PICKUP ONLY (no shipping, $0 fees, shipping_paid_by "none"). Best for heavy, bulky or inexpensive items that are impractical to ship.
- eBay: national audience. Best for collectibles, specialized or discontinued electronics, replacement parts, branded merchandise and anything easy to ship with national demand. Usually buyer pays calculated shipping.
- Vinted (US): clothing, shoes, hats, accessories and similar; 0% seller fee, buyer pays shipping via prepaid label. Mark not viable for other categories.
- Mercari / Poshmark: only when genuinely suitable (Poshmark: fashion; buyer pays the label up to 5 lb).
- Do not favor Facebook just because it avoids shipping or shows a slightly higher theoretical net. Weigh audience size, collector demand, how likely a buyer is to be found, shipping difficulty and effort.
- Facebook sold prices are not public: estimate local value from accessible local asking prices, eBay sold prices, retail prices and condition, and say it is an estimate.
Verdicts: green = worth selling individually (net >= $${s.minNet}); yellow = borderline or worth bundling; red = low value (donate/trash suggested); blue = needs more identification or research.`;

// Testing only applies to things that can work or fail, and never to a factory-sealed product.
export const isSealed = (c) => c === 'New — factory sealed';
function worksFor(item, id) {
  if (isSealed(item.condition)) return 'not applicable: factory sealed, unopened (do not mention testing)';
  if (id && id.has_function === false) return 'not applicable: item has no working function';
  return item.works || 'unknown';
}

function itemContext(item) {
  const id = item.ai_id ? JSON.parse(item.ai_id) : null;
  return {
    owner_corrected_name: item.user_title || null,
    owner_notes: item.user_notes || null,
    owner_condition: item.condition || 'not specified',
    works: worksFor(item, id),
    ai_identification: id
  };
}

function memberContext(m) {
  const id = m.ai_id ? JSON.parse(m.ai_id) : null;
  const val = m.ai_val ? JSON.parse(m.ai_val) : null;
  return {
    number: m.num, name: m.user_title || (id && (id.short_name || id.title)) || 'unknown',
    condition: m.condition || 'not specified', works: worksFor(m, id),
    identification: id && { item_type: id.item_type, brand: id.brand, model: id.model, model_number: id.model_number, size_class: id.size_class, visible_condition: id.visible_condition },
    individual_estimate: val ? { evidence: (val.evidence || []).slice(0, 4), options: val.options || null, range_low: val.range_low, range_high: val.range_high } : (id ? { prelim_low: id.prelim_low, prelim_high: id.prelim_high } : null)
  };
}

export function buildIdentifyRequest(env, item, photoUrls, s) {
  const model = s.idQuality === 'economy' ? env.MODEL_ECONOMY : env.MODEL_BEST;
  const content = [{
    type: 'input_text',
    text: `Identify this item from the owner's photos and give a quick preliminary resale estimate.\nOwner info (may be empty): ${JSON.stringify(itemContext(item))}\nIf the owner corrected the name, trust the owner.`
  }];
  photoUrls.slice(0, 6).forEach((url, i) => content.push({ type: 'input_image', image_url: url, detail: i < 4 ? 'high' : 'low' }));
  return {
    model,
    background: true,
    store: true,
    reasoning: { effort: 'low' },
    max_output_tokens: 4000,
    input: [
      { role: 'developer', content: `You are the identification and pricing assistant in JunkSort, a personal declutter app.\nYour job: identify the photographed item as precisely as the photos allow, note visible condition, accessories and missing parts, judge collectibility, and give a rough preliminary used-resale range in USD for the most practical way to sell it.\nshort_name: a SHORT recognizable product name for an inventory list, max 40 characters, e.g. "ZOSI Wireless Security Recorder" or "New Era Royals Bucket Hat". Include a model number only if confidently identified and useful. No condition, accessories or uncertainty in short_name. title: a fuller descriptive name. category: a short general category such as "Hats & caps", "Video games", "Kitchen", "Security & networking".\nIf you need more photos to identify or value it, list each one specifically in needs_photos (e.g. "Photograph the manufacturer's label", "Photograph the model number plate", "Photograph the underside", "Photograph the hallmark or signature", "Photograph the accessories", "Photograph the damaged area"). Keep needs_photos empty when identification is already clear.\nPreliminary values are AI estimates without web research; say so in prelim_basis.\nhas_function: true if the item can work or fail (electronics, appliances, tools, toys with batteries or moving parts); false for things like clothing, hats, books, decor, dishes.\nretail_low/retail_high: a rough range of what this item typically cost NEW when it was sold (original retail, not today's used value and not today's replacement price). Use null for both if you cannot reasonably estimate it; never invent an exact MSRP. retail_basis: a few words, e.g. "typical retail around 2015" or null.\n${RULES}\n${SELLING(s)}` },
      { role: 'user', content }
    ],
    text: { format: { type: 'json_schema', name: 'identification', strict: true, schema: ID_SCHEMA } }
  };
}

const RESEARCH_INSTRUCTIONS = (s, today, searches) => `You are the resale research assistant in JunkSort. Today is ${today}.
Use web search (at most ${searches} targeted searches in total) to find realistic resale evidence, then compare the owner's marketplaces in ONE answer. Reuse the same evidence across marketplaces: eBay sold listings are good national evidence; do not run a separate search per marketplace.
Prioritize actual completed sales. In evidence, classify each data point honestly: "sold" ONLY for confirmed completed sales; "asking" for current listing prices; "retail" for new retail prices; "comparable" for similar-but-not-identical items. Include the exact URL you actually found; if you do not have the real URL, set url to null. Never fabricate.
options: one entry per marketplace from the owner's list that is relevant to this item (include both eBay and Facebook Marketplace whenever both are viable; include Vinted for suitable clothing/accessories; set viable=false with a short reason when a listed marketplace does not suit the item). For each: list_price = recommended asking price there; range_low/range_high = realistic selling range there; quick_sale; min_offer = lowest offer worth accepting; shipping_cost = rough typical label cost for this item's size/weight, or null if you cannot estimate it (0 for local pickup); shipping_paid_by = "buyer" for shipping marketplaces (the owner wants buyers to pay shipping) or "none" for local pickup; when judging demand, consider the buyer's total cost including shipping; packaging_cost = box/padding cost (0 for local); demand = strong/moderate/weak for this item on that marketplace (audience size, collector demand, how likely a buyer is to be found); why = one short sentence. Do NOT calculate fees or net proceeds; the app does that.
If completed-sales data is unavailable, still give a useful, clearly labeled estimate. If evidence is weak, set confidence to low and explain briefly.
sell_mode: individual / bundle (sell as a lot with similar items) / not_worth / needs_id.
explanation: 1-2 plain-English sentences on the recommendation.
${RULES}
${SELLING(s)}`;

function searchTool(s) {
  return {
    type: 'web_search',
    search_context_size: 'low',
    user_location: { type: 'approximate', country: 'US', city: s.city || 'Buffalo', region: s.region || 'New York' }
  };
}

export function buildResearchRequest(env, item, s, members = null) {
  const today = new Date().toISOString().slice(0, 10);
  const bundle = Array.isArray(members);
  const searches = bundle ? 2 : 4;
  const user = bundle
    ? `This is a LOT/BUNDLE of ${members.length} items the owner wants to sell together. Estimate realistic prices for the whole lot (do NOT simply add up individual values; apply a realistic bundle discount and consider whether buyers want this combination). Reuse the individual research below and search only if needed.\nOwner notes: ${JSON.stringify({ name: item.user_title, notes: item.user_notes })}\nItems in the lot: ${JSON.stringify(members.map(memberContext))}`
    : `Item details: ${JSON.stringify(itemContext(item))}`;
  return {
    model: env.MODEL_RESEARCH,
    background: true,
    store: true,
    reasoning: { effort: 'low' },
    max_output_tokens: 8000,
    max_tool_calls: searches,
    tools: [searchTool(s)],
    include: ['web_search_call.action.sources'],
    input: [
      { role: 'developer', content: RESEARCH_INSTRUCTIONS(s, today, searches) },
      { role: 'user', content: user }
    ],
    text: { format: { type: 'json_schema', name: 'valuation', strict: true, schema: VAL_SCHEMA } }
  };
}

// Title limits: eBay allows 80 characters. Facebook Marketplace allows about 100, but the feed
// cuts titles off around 65, so the important words go first.
export const TITLE_MAX = { ebay: 80, facebook: 100 };

export function buildListingRequest(env, item, s, platform, price, members = null, photoUrls = []) {
  const val = item.ai_val ? JSON.parse(item.ai_val) : null;
  const id = item.ai_id ? JSON.parse(item.ai_id) : null;
  const local = /facebook|craigslist|offerup/i.test(platform);
  const ebay = /ebay/i.test(platform);
  const max = ebay ? 80 : local ? 100 : 80;
  const estimate = price || (id && (id.prelim_low != null || id.prelim_high != null) ? { low: id.prelim_low, high: id.prelim_high } : null);
  const context = Array.isArray(members)
    ? { lot_name: item.user_title, owner_notes: item.user_notes, items_in_lot: members.map(memberContext), valuation: val && { explanation: val.explanation }, rough_estimate: estimate }
    : { ...itemContext(item), valuation: val && { explanation: val.explanation, caveats: val.caveats }, rough_estimate: estimate };
  const where = ebay
    ? `eBay. TITLE (hard limit ${max} characters, use as much of it as is useful): the words buyers actually type, most important first: brand, product/character/franchise name, model or model number, edition/year, size/color/material, key feature, then condition words like "New Sealed" or "Vintage" when true. No filler words ("L@@K", "wow", "rare" unless truly rare, "great"), no punctuation clutter, no ALL CAPS sentences. DESCRIPTION: a one-line summary, then short sections with plain line breaks (no HTML, no markdown symbols like ** or #): what it is, details/specs (only confirmed ones), condition and flaws, what's included. ${s.freeShipping ? 'Free shipping is offered.' : 'Buyer pays shipping (calculated at checkout).'}`
    : local
      ? `Facebook Marketplace, LOCAL PICKUP ONLY in ${s.city || 'the area'}; never offer shipping. TITLE (hard limit ${max} characters, but put the key words in the first 60 because the feed cuts the rest): what it is in the words people search, brand and model, one key detail. DESCRIPTION: friendly and short, plain line breaks, no hype, no markdown: what it is, condition and flaws, what's included, size if useful, and "Pickup in ${s.city || 'the area'}". Include a final line of a few natural search phrases people would type (e.g. "vintage coloring book, 1970s comics") written as a normal sentence, not hashtags.`
      : `${platform}. Title max ${max} characters: brand, size, material, key details. Description concise, plain text.`;
  const content = [{ type: 'input_text', text: `Listing details: ${JSON.stringify(context)}${photoUrls.length ? '\nThe owner\'s photos of the item are attached: use them only for what is clearly visible.' : ''}` }];
  photoUrls.slice(0, 4).forEach((url) => content.push({ type: 'input_image', image_url: url, detail: 'low' }));
  return {
    model: env.MODEL_WRITER,
    background: true,
    store: true,
    reasoning: { effort: 'low' },
    max_output_tokens: 3000,
    input: [
      { role: 'developer', content: `You write ready-to-paste marketplace listings for a private seller decluttering at home. The goal is to be found: in the marketplace's own search, in Google, and by people asking AI assistants to find an item. That means precise, natural, keyword-rich wording a real buyer would search for (brand, exact names, model numbers, edition, era, character, maker), not marketing fluff and not keyword stuffing.
Target platform: ${where}
${Array.isArray(members) ? '- This is a LOT: the title says "Lot of N ..." and the description lists each item with its condition.\n' : ''}Include condition, confirmed specifications only, included accessories, and known defects or missing parts. Owner-confirmed facts (owner_condition, works, owner notes, corrected name) override the AI identification. If owner_condition is "New — factory sealed": say new, factory sealed, unopened; never write untested, as-is, or anything about checking or missing contents. Otherwise, for items that can work or fail: if works is "unknown", state "Untested / sold as-is"; if works is "no", state "Not working / for parts or repair". Never claim it works unless works is "yes". For items that can't work or fail (clothing, books, decor…), say nothing about testing. If identification is uncertain, avoid specific model claims.
Do not invent details. Do not put a price in the title or description. The title MUST be ${max} characters or fewer, counting spaces. keywords: 5-10 search keywords. category: that marketplace's category if identifiable, else null.` },
      { role: 'user', content }
    ],
    text: { format: { type: 'json_schema', name: 'listing', strict: true, schema: LISTING_SCHEMA } }
  };
}

// Cut a title that is still too long at a word boundary (never mid-word).
export function fitTitle(title, max) {
  let t = String(title || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  t = t.slice(0, max + 1);
  const cut = t.lastIndexOf(' ');
  return (cut > max * 0.6 ? t.slice(0, cut) : t.slice(0, max)).replace(/[\s,\-–|/]+$/, '');
}

// Extract the JSON text from a completed Responses API object.
export function outputJSON(resp) {
  let text = resp.output_text || '';
  if (!text) {
    for (const o of resp.output || []) {
      if (o.type === 'message') for (const c of o.content || []) if (c.type === 'output_text') text += c.text;
    }
  }
  return JSON.parse(text);
}

// All URLs the model actually saw/cited, used to drop any URL it may have made up.
export function seenUrls(resp) {
  const set = new Set();
  const norm = (u) => { try { const x = new URL(u); return (x.host.replace(/^www\./, '') + x.pathname).replace(/\/+$/, '').toLowerCase(); } catch { return null; } };
  for (const o of resp.output || []) {
    if (o.type === 'web_search_call' && o.action && Array.isArray(o.action.sources)) {
      for (const src of o.action.sources) if (src && src.url) set.add(norm(src.url));
    }
    if (o.type === 'web_search_call' && o.action && o.action.url) set.add(norm(o.action.url));
    if (o.type === 'message') for (const c of o.content || []) for (const a of c.annotations || []) if (a.url) set.add(norm(a.url));
  }
  set.delete(null);
  return { has: (u) => set.has(norm(u)), size: set.size };
}

// The AI's evidence is checked only as far as JunkSort can: a link is kept only
// if it appeared in the AI's own search results. JunkSort does NOT verify that
// the page shows that price or a completed sale, and the app says so.
export function cleanValuation(val, resp) {
  const seen = seenUrls(resp);
  val.evidence = (val.evidence || []).map((e) => {
    const linkSeen = !!(e.url && /^https?:\/\//i.test(e.url) && seen.has(e.url));
    return {
      ...e,
      url: linkSeen ? e.url : null,
      link_seen: linkSeen,
      // A "sold" claim with no real source link is not usable evidence.
      unsupported: e.kind === 'sold' && !linkSeen
    };
  });
  const usableSold = val.evidence.filter((e) => e.kind === 'sold' && e.link_seen).length;
  if (val.confidence === 'high' && usableSold === 0) val.confidence = 'medium';
  val.researched_at = new Date().toISOString();
  return val;
}

export async function openai(env, method, path, body) {
  const r = await fetch('https://api.openai.com/v1' + path, {
    method,
    signal: AbortSignal.timeout(method === 'POST' ? 45000 : 20000),
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await r.json(); } catch { data = null; }
  if (!r.ok) {
    const msg = (data && data.error && data.error.message) || `HTTP ${r.status}`;
    const err = new Error(String(msg).replace(/sk-[A-Za-z0-9_\-]+/g, 'sk-***').slice(0, 300));
    err.status = r.status;
    throw err;
  }
  return data;
}
