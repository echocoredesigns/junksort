// Marketplace rules, fees and the recommendation logic.
// Fees checked 27 Nov 2026 (US, private seller, no store). They change, so they
// live here in one place.
//   eBay:      13.6% of total sale (item + shipping + sales tax) + $0.30 (orders <= $10) / $0.40 per order
//   Facebook:  local pickup only in JunkSort (cash/in-person): $0 fees, no shipping
//   Vinted:    0% seller fee (buyer pays a fee + shipping via prepaid label); US domestic only
//   Mercari:   10% of item price + buyer-paid shipping
//   Poshmark:  $2.95 under $15, 20% at $15+; buyer pays the label (up to 5 lb)
//   Craigslist / OfferUp: local pickup only in JunkSort, $0 fees

export const MARKETS = {
  ebay: { name: 'eBay', ships: true, local: false, url: 'https://www.ebay.com/sl/sell' },
  facebook: { name: 'Facebook Marketplace', ships: false, local: true, url: 'https://www.facebook.com/marketplace/create/item' },
  vinted: { name: 'Vinted', ships: true, local: false, url: 'https://www.vinted.com/items/new' },
  mercari: { name: 'Mercari', ships: true, local: false, url: 'https://www.mercari.com/sell/' },
  poshmark: { name: 'Poshmark', ships: true, local: false, url: 'https://poshmark.com/create-listing' },
  craigslist: { name: 'Craigslist', ships: false, local: true, url: 'https://post.craigslist.org/' },
  offerup: { name: 'OfferUp', ships: false, local: true, url: 'https://offerup.com/' }
};

const TAX_ON_FEE = 1.07; // eBay charges its % on sales tax too; ~7% average assumed

export function marketKey(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('ebay')) return 'ebay';
  if (n.includes('facebook') || n === 'fb') return 'facebook';
  if (n.includes('vinted')) return 'vinted';
  if (n.includes('mercari')) return 'mercari';
  if (n.includes('poshmark')) return 'poshmark';
  if (n.includes('craigslist')) return 'craigslist';
  if (n.includes('offerup')) return 'offerup';
  return null;
}

export function feesFor(key, price, buyerShipping) {
  const p = Math.max(0, price || 0), sh = Math.max(0, buyerShipping || 0);
  switch (key) {
    case 'ebay': return round2((p + sh) * TAX_ON_FEE * 0.136 + (p + sh <= 10 ? 0.30 : 0.40));
    case 'mercari': return round2((p + sh) * 0.10);
    case 'poshmark': return round2(p < 15 ? 2.95 : p * 0.20);
    default: return 0; // facebook, craigslist, offerup (local), vinted (buyer pays)
  }
}

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// Turn the AI's per-marketplace prices into a consistent comparison:
// fees and net are rough estimates calculated here, not by the AI.
// Shipping: the buyer pays by default (owner's preference). Buyer-paid postage is NOT
// deducted from the seller's money; only the marketplace fee charged on it is.
// Seller-paid ("free") shipping is used only if the owner turned it on in Settings.
export function buildComparison(aiOptions, idInfo, s) {
  const enabled = s.markets || {};
  const shipEstimate = estimateShipping(idInfo);
  const shippable = true; // 2.2.2: no blanket ban; each shipping option is judged on its economics below
  const sellerPays = !!s.freeShipping;
  const out = [];
  const seen = new Set();
  for (const o of aiOptions || []) {
    const key = marketKey(o.platform);
    if (!key || seen.has(key) || !enabled[key]) continue;
    seen.add(key);
    const m = MARKETS[key];
    const low = num(o.range_low), high = num(o.range_high);
    const priced = low != null || high != null;
    const expected = priced ? (low != null && high != null ? (low + high) / 2 : (low ?? high)) : null;
    // Shipping estimate: null means unknown (shown as "unknown", never silently $0).
    const shipCost = m.local ? 0 : (num(o.shipping_cost) != null && num(o.shipping_cost) > 0 ? num(o.shipping_cost) : null);
    const paidBy = m.local ? 'none' : (sellerPays && key !== 'vinted' && key !== 'poshmark' ? 'seller' : 'buyer');
    const packaging = m.local ? 0 : (num(o.packaging_cost) != null ? Math.max(0, num(o.packaging_cost)) : 1);
    let fees = null, net = null, buyerTotal = null;
    if (expected != null) {
      fees = feesFor(key, expected, paidBy === 'buyer' ? (shipCost || 0) : 0);
      const sellerShip = paidBy === 'seller' ? (shipCost || 0) : 0;
      net = round2(expected - fees - sellerShip - packaging);
      buyerTotal = round2(expected + (paidBy === 'buyer' && shipCost ? shipCost : 0));
    }
    // A marketplace can't be "viable" without a price, and shipping marketplaces aren't
    // viable for items that are impractical to ship.
    let viable = o.viable !== false && priced;
    let why = String(o.why || '').slice(0, 240);
    // 2.2.2 shipping practicality = economics, not a size/fragility/weight rule.
    // Shipping cost used: the marketplace's own estimate, else a rough estimate from size/weight.
    // Not practical when shipping would cost more than the item sells for, UNLESS exact sales
    // show buyers actually paid shipping for it (verified shipped sales).
    let shipNote = null;
    const shipForTest = shipCost != null ? shipCost : shipEstimate;
    if (viable && m.ships && expected != null && shipForTest != null) {
      if (shipForTest > expected && !o.verified_shipped) {
        viable = false;
        why = (why ? why + ' ' : '') + `(Shipping, about ${usd(shipForTest)}${shipCost == null ? ' estimated' : ''}, would cost more than it sells for.)`;
      } else if (shipForTest > expected * 0.5) {
        shipNote = `Shipping (about ${usd(shipForTest)}${shipCost == null ? ', estimated' : ''}) is a large share of the price; local pickup may sell more easily.`;
      }
    }
    if (viable && m.ships && o.verified_shipped) shipNote = (shipNote ? shipNote + ' ' : '') + 'Exact sales show buyers paid shipping for this item.';
    const fragileNote = m.ships && idInfo && idInfo.fragile ? FRAGILE_NOTE : null;
    out.push({
      key, platform: m.name, local_only: m.local, viable,
      list_price: num(o.list_price), range_low: low, range_high: high, quick_sale: num(o.quick_sale), min_offer: num(o.min_offer),
      expected: expected != null ? round2(expected) : null, fees, shipping_cost: shipCost, shipping_known: m.local || shipCost != null,
      shipping_paid_by: paidBy, packaging, net, buyer_total: buyerTotal,
      demand: ['strong', 'moderate', 'weak'].includes(o.demand) ? o.demand : 'moderate',
      why, fee_note: !m.local && shipCost == null && key === 'ebay' ? 'Fee on shipping not included (shipping unknown)' : null,
      fragile_note: fragileNote, ship_note: shipNote, ship_estimate: shipCost == null && m.ships ? shipEstimate : null
    });
  }
  // Score viable options only: estimated net, adjusted for buyer reach/demand and the
  // owner's preference. Never favour Facebook just for having no fees.
  for (const o of out) {
    if (!o.viable) { o.score = null; continue; }
    let f = { strong: 1.15, moderate: 1.0, weak: 0.75 }[o.demand];
    const shipsHere = MARKETS[o.key].ships;
    if (s.marketPref === 'ebay') {
      if (shipsHere) f *= o.key === 'ebay' ? 1.35 : 1.15;
      else f *= 0.8; // national reach beats a small local audience for shippable items
    } else if (s.marketPref === 'local') {
      if (!shipsHere) f *= 1.3;
    } else if (o.key === 'ebay') {
      f *= 1.1;
    }
    // Buyers balk when shipping is a big share of what they pay.
    if (shipsHere && o.expected > 0 && o.shipping_cost != null && o.shipping_cost > 0.4 * o.expected) f *= 0.85;
    o.score = round2(Math.max(0, o.net) * f);
  }
  const viable = out.filter((o) => o.viable).sort((a, b) => b.score - a.score || b.net - a.net);
  const unsuitable = out.filter((o) => !o.viable);
  // Items that are impractical to ship can only be recommended for local pickup (enforced
  // above by marking shipping options not viable).
  return { options: viable.concat(unsuitable), recommended: viable.length ? viable[0].key : null, shippable };
}

// 2.2.2: the AI's size, fragility and weight guesses never disqualify shipping by themselves.
// They only feed a ROUGH shipping-cost estimate (US ground, buyer-paid), used when the
// marketplace option has no shipping cost of its own; the economics then decide.
export function estimateShipping(id) {
  if (!id) return null;
  const w = num(id.est_weight_lb);
  let c;
  if (w != null) c = w <= 1 ? 6 : w <= 5 ? 12 : w <= 20 ? 25 : w <= 70 ? 25 + (w - 20) * 1.2 : 150; // > 70 lb: freight
  else c = { small: 6, medium: 12, large: 25, bulky: 120 }[id.size_class] ?? null;
  if (c != null && id.fragile) c += 3; // extra packing
  return c == null ? null : round2(c);
}
// Used only to describe a lot made of several items (size of its largest member).
export function isShippable(id) {
  return !id || id.size_class !== 'bulky';
}
// Text older versions appended when they blocked a shipping marketplace by rule, so stored
// comparisons can be re-evaluated under the current rules without any AI call.
export const BLOCK_NOTES = ['(Too large, heavy or fragile to ship sensibly.)', '(Too large or heavy to ship sensibly.)'];
const usd = (n) => '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, '');
const FRAGILE_NOTE = 'Fragile: pack it carefully (padding and a sturdy box).';

// Short, recognizable inventory name.
export function shortTitle(s) {
  if (!s) return null;
  let t = String(s).replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  t = t.split(/\s[-–—|]\s|[,;:]\s| with | for | featuring | including /i)[0].trim();
  if (t.length > 44) { t = t.slice(0, 44); t = t.slice(0, t.lastIndexOf(' ') > 20 ? t.lastIndexOf(' ') : 44); }
  return t.replace(/[.,;:\-–]+$/, '').trim();
}

// Simple, free category guess for bundle suggestions (no AI call).
const CATS = [
  ['Hats & caps', /\b(hat|cap|beanie|bucket hat|snapback|fitted)\b/i],
  ['Clothing', /\b(shirt|t-shirt|tee|jacket|hoodie|sweater|jeans|pants|dress|coat|jersey|shorts)\b/i],
  ['Shoes', /\b(shoe|sneaker|boot|sandal|cleat)\b/i],
  ['Funko & figures', /\b(funko|figure|figurine|action figure|pop!?)\b/i],
  ['Video games', /\b(video game|nintendo|playstation|xbox|sega|game cartridge|ps[1-5]|switch game)\b/i],
  ['DVDs, CDs & records', /\b(dvd|blu-?ray|cd|vinyl|record|cassette|vhs)\b/i],
  ['Books', /\b(book|novel|comic|magazine)\b/i],
  ['Cables & chargers', /\b(cable|charger|adapter|power supply|cord)\b/i],
  ['Security & networking', /\b(camera|dvr|nvr|router|modem|switch|security)\b/i],
  ['Kitchen', /\b(kitchen|pan|pot|mixer|blender|food processor|toaster|mug|plate|bowl)\b/i],
  ['Tools', /\b(tool|drill|saw|wrench|socket|hammer|screwdriver)\b/i],
  ['Toys', /\b(toy|lego|doll|puzzle|board game)\b/i],
  ['Sports memorabilia', /\b(mlb|nfl|nba|nhl|baseball|football|basketball|hockey|jersey)\b/i]
];
export function guessCategory(id) {
  if (!id) return null;
  if (id.category) return String(id.category).slice(0, 40);
  const text = [id.item_type, id.title, id.short_name].filter(Boolean).join(' ');
  for (const [name, re] of CATS) if (re.test(text)) return name;
  return id.item_type ? String(id.item_type).slice(0, 40) : null;
}
