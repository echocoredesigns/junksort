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
  title: S('string'),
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
  verdict: en('green', 'yellow', 'red', 'blue'),
  donate_ok: S('boolean'),
  summary: S('string')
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
  range_low: N,
  range_high: N,
  quick_sale: N,
  list_price: N,
  max_price: N,
  min_offer: N,
  recommended_platform: S('string'),
  ship_recommended: S('boolean'),
  est_fees: N,
  est_shipping: N,
  est_net: N,
  alternatives: arr(obj({ platform: S('string'), price_low: N, price_high: N, est_net: N, note: STR_N })),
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
- Never state or imply the item works unless the owner confirmed "works: yes". If works is "unknown", treat it as untested.
- Never invent prices, sales, listings, links or sources.
- Avoid false precision: round prices to sensible whole dollars and give ranges.
- Never recommend trashing an item that could be rare, collectible or valuable just because an early estimate is low; use verdict "blue" (needs more research) instead.
- Prefer donating usable items over trashing them.`;

const SELLING = (s) => `Owner context:
- Local market: ${s.city || ''} ${s.region || ''} ZIP ${s.zip} (USA). Local pickup is preferred.
- Shipping preference: ${s.shipPref === 'local' ? 'strongly prefer local pickup; recommend shipping only when net proceeds are clearly higher or the item is small and easy to ship' : s.shipPref === 'balanced' ? 'balanced between local pickup and shipping' : 'happy to ship when it nets more money'}.
- Minimum worthwhile net proceeds: $${s.minNet}.
- The owner is decluttering, not running a business: weigh selling effort and time heavily.
Marketplace guidance (examples, not rigid rules):
- Facebook Marketplace (local, cash, ~0% fees for local pickup): bulky appliances, furniture, heavy tools, lawn equipment, large household items, anything awkward to package.
- eBay (approx. 13-15% total fees, buyer usually pays shipping or seller pays ~$5-20 for small items): collectibles, watches, small electronics, video games, rare items, replacement parts, small items with nationwide demand.
- Mercari (approx. 10-13%), Poshmark (approx. 20%), Vinted (no seller fee) for clothing/accessories where appropriate. Craigslist/OfferUp as local alternatives.
- Do not recommend eBay just because its advertised prices are higher. Compare estimated NET proceeds after fees, shipping and packaging, and the effort involved. Heavy, bulky or fragile items need a much larger advantage to justify shipping; small easy-to-ship items need only a modest advantage.
- Facebook Marketplace sold prices are usually not public. Estimate local value from local asking prices, comparable used prices, completed sales elsewhere, retail price, age, condition and brand, and label it as an estimate.
Verdicts: green = worth selling individually (net >= $${s.minNet}); yellow = borderline or better bundled; red = low value (donate/trash suggested); blue = needs more identification or research.`;

function itemContext(item, s) {
  const id = item.ai_id ? JSON.parse(item.ai_id) : null;
  return {
    owner_corrected_name: item.user_title || null,
    owner_notes: item.user_notes || null,
    owner_condition: item.condition || 'not specified',
    works: item.works || 'unknown',
    ai_identification: id
  };
}

export function buildIdentifyRequest(env, item, photoUrls, s) {
  const model = s.idQuality === 'economy' ? env.MODEL_ECONOMY : env.MODEL_BEST;
  const content = [{
    type: 'input_text',
    text: `Identify this item from the owner's photos and give a quick preliminary resale estimate.\nOwner info (may be empty): ${JSON.stringify(itemContext(item, s))}\nIf the owner corrected the name, trust the owner.`
  }];
  photoUrls.slice(0, 6).forEach((url, i) => content.push({ type: 'input_image', image_url: url, detail: i < 4 ? 'high' : 'low' }));
  return {
    model,
    background: true,
    store: true,
    reasoning: { effort: 'low' },
    max_output_tokens: 4000,
    input: [
      { role: 'developer', content: `You are the identification and pricing assistant in JunkSort, a personal declutter app.\nYour job: identify the photographed item as precisely as the photos allow, note visible condition, accessories and missing parts, judge collectibility, and give a rough preliminary used-resale range in USD for the most practical way to sell it.\nIf you need more photos to identify or value it, list each one specifically in needs_photos (e.g. "Photograph the manufacturer's label", "Photograph the model number plate", "Photograph the underside", "Photograph the hallmark or signature", "Photograph the accessories", "Photograph the damaged area"). Keep needs_photos empty when identification is already clear.\nPreliminary values are AI estimates without web research; say so in prelim_basis.\n${RULES}\n${SELLING(s)}` },
      { role: 'user', content }
    ],
    text: { format: { type: 'json_schema', name: 'identification', strict: true, schema: ID_SCHEMA } }
  };
}

export function buildResearchRequest(env, item, s) {
  const today = new Date().toISOString().slice(0, 10);
  return {
    model: env.MODEL_RESEARCH,
    background: true,
    store: true,
    reasoning: { effort: 'low' },
    max_output_tokens: 8000,
    max_tool_calls: 4,
    tools: [{
      type: 'web_search',
      search_context_size: 'low',
      user_location: { type: 'approximate', country: 'US', city: s.city || 'Buffalo', region: s.region || 'New York' }
    }],
    include: ['web_search_call.action.sources'],
    input: [
      { role: 'developer', content: `You are the resale research assistant in JunkSort. Today is ${today}.\nUse web search (at most 4 targeted searches) to find realistic resale evidence for the item, then recommend the easiest way for the owner to realistically get the most net money.\nChoose sources appropriate to the item: e.g. eBay sold/completed and current listings, Facebook Marketplace or Craigslist/OfferUp listings when publicly visible, Mercari, Poshmark, Vinted, specialist resale sites, and current retail prices. Do not search every marketplace.\nPrioritize actual completed sales. In evidence, classify each data point honestly: "sold" ONLY for confirmed completed sales; "asking" for current listing prices; "retail" for new retail prices; "comparable" for similar-but-not-identical items. Include the exact URL you actually found for each point; if you do not have the real URL, set url to null. Never fabricate.\nIf completed-sales data is unavailable, still give a useful, clearly labeled estimate based on the available evidence. If evidence is weak, set confidence to low and explain the uncertainty briefly.\nPrices: range_low/range_high = realistic selling range on the recommended platform; quick_sale = price likely to sell within days; list_price = recommended asking price; max_price = realistic best case; min_offer = lowest offer worth accepting; est_net = expected money in hand after fees, shipping and packaging.\nalternatives = 1-3 other realistic platforms with their ranges and estimated net.\nsell_mode: individual / bundle (sell with similar items) / not_worth / needs_id.\nexplanation: 1-2 plain-English sentences, e.g. "Bulky appliance. Local pickup avoids shipping and packaging costs."\n${RULES}\n${SELLING(s)}` },
      { role: 'user', content: `Item details: ${JSON.stringify(itemContext(item, s))}` }
    ],
    text: { format: { type: 'json_schema', name: 'valuation', strict: true, schema: VAL_SCHEMA } }
  };
}

export function buildListingRequest(env, item, s) {
  const val = item.ai_val ? JSON.parse(item.ai_val) : null;
  const id = item.ai_id ? JSON.parse(item.ai_id) : null;
  const platform = (val && val.recommended_platform) || (id && id.suggested_platform) || 'Facebook Marketplace';
  const price = item.ask_price || (val && val.list_price) || (id && id.prelim_high) || null;
  return {
    model: env.MODEL_WRITER,
    background: true,
    store: true,
    reasoning: { effort: 'low' },
    max_output_tokens: 3000,
    input: [
      { role: 'developer', content: `You write ready-to-paste marketplace listings for a private seller decluttering at home.\nWrite for the target platform: ${platform}.\n- Facebook Marketplace / Craigslist / OfferUp: friendly, straightforward local-selling language, mention local pickup in ${s.city || 'the area'}, short paragraphs, no hype.\n- eBay: accurate, searchable title (brand, model, model number, key specs, max 80 characters), clear item specifics in the description.\n- Clothing platforms: brand, size, material, measurements if known.\nInclude condition, confirmed specifications only, included accessories, and known defects or missing parts. If works is "unknown", state "Untested / sold as-is". If works is "no", state "Not working / for parts or repair". Never claim it works unless works is "yes".\nDo not invent details. Keep the description concise. Do not include the price in the description unless natural for the platform. keywords: 5-10 search keywords. category: marketplace category if identifiable, else null.` },
      { role: 'user', content: `Item: ${JSON.stringify({ ...itemContext(item, s), valuation: val, asking_price: price })}` }
    ],
    text: { format: { type: 'json_schema', name: 'listing', strict: true, schema: LISTING_SCHEMA } }
  };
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
