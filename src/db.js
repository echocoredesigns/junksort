// Database schema, migrations and small helpers.
// The schema is created/upgraded automatically on first request, so there is
// no separate "run migrations" step for the owner to perform.

import { migrateV5 } from './quickcheck.js';

export const SCHEMA_VERSION = 6;

const MIGRATIONS = {
  1: [
    `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
    `CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      num INTEGER UNIQUE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      research_state TEXT NOT NULL DEFAULT 'queued',
      research_error TEXT,
      needs_info INTEGER NOT NULL DEFAULT 0,
      condition TEXT,
      works TEXT NOT NULL DEFAULT 'unknown',
      user_title TEXT,
      user_notes TEXT,
      location TEXT,
      ai_id TEXT,
      ai_id_at INTEGER,
      ai_val TEXT,
      ai_val_at INTEGER,
      ai_val_rev INTEGER,
      edit_rev INTEGER NOT NULL DEFAULT 0,
      listing TEXT,
      listing_at INTEGER,
      ask_price REAL,
      trash_kind TEXT,
      decided_at INTEGER,
      listed_at INTEGER,
      sold_at INTEGER,
      sold_price REAL,
      sold_expenses REAL,
      cost_total REAL NOT NULL DEFAULT 0,
      is_test INTEGER NOT NULL DEFAULT 0,
      id_rev INTEGER NOT NULL DEFAULT 0,
      ai_id_rev INTEGER,
      listing_rev INTEGER,
      summary TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS items_updated ON items(updated_at)`,
    `CREATE TABLE IF NOT EXISTS deleted (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS deleted_at ON deleted(at)`,
    `CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      pos INTEGER NOT NULL DEFAULT 0,
      r2_key TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS photos_item ON photos(item_id, pos)`,
    `CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      edit_rev INTEGER NOT NULL DEFAULT 0,
      id_rev INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      response_id TEXT,
      reserved REAL NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      month TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      manual INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      next_check_at INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state, next_check_at)`,
    `CREATE INDEX IF NOT EXISTS jobs_item ON jobs(item_id, kind, state)`,
    `CREATE INDEX IF NOT EXISTS jobs_month ON jobs(month)`
  ]
};

// Version 2 (JunkSort 2.0): marketplaces, bundles, archiving. Additive only:
// older code keeps working with these columns present, so a rollback is safe.
// Each column is added only if missing, so re-running is harmless.
const V2_COLUMNS = [
  ['items', 'kind', "TEXT NOT NULL DEFAULT 'item'"],
  ['items', 'bundle_id', 'TEXT'],
  ['items', 'archived_at', 'INTEGER'],
  ['items', 'done_at', 'INTEGER'],
  ['items', 'chosen_platform', 'TEXT'],
  ['items', 'listings', 'TEXT'],
  ['items', 'listed_on', 'TEXT'],
  ['jobs', 'platform', 'TEXT']
];

// Safe if two Worker instances migrate at the same moment: each column is added on
// its own, "duplicate column" errors from a parallel run are ignored, and the version
// number is only written after re-checking that every column really exists.
async function columnsOf(env, table) {
  const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(results.map((c) => c.name));
}

// Version 3 (JunkSort 2.1): per-photo export records, item export folder, donation
// details, manual original price. Additive only; status values are unchanged, so
// 2.0.1 keeps working on a v3 database (rollback-safe).
const V3_COLUMNS = [
  ['photos', 'exported_at', 'INTEGER'],
  ['photos', 'export_name', 'TEXT'],
  ['photos', 'export_hash', 'TEXT'],
  ['items', 'export_folder', 'TEXT'],
  ['items', 'donated_on', 'TEXT'],
  ['items', 'charity', 'TEXT'],
  ['items', 'original_price', 'REAL']
];

async function addColumns(env, list) {
  for (const [table, col, def] of list) {
    if ((await columnsOf(env, table)).has(col)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run();
    } catch (e) {
      if (!/duplicate column/i.test(String(e && e.message))) throw e; // a parallel instance added it first
    }
  }
  for (const [table, col] of list) {
    if (!(await columnsOf(env, table)).has(col)) throw new Error(`Upgrade incomplete: ${table}.${col} missing`);
  }
}

async function migrateV3(env) {
  await addColumns(env, V3_COLUMNS);
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('inventory_gen', '1')`),
    env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('needs_summary_refresh', '1')`),
    env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')`)
  ]);
}

// Version 4 (JunkSort 2.2): eBay Product Research evidence. Two NEW tables only; nothing
// existing is altered or removed, so 2.1.x keeps working on a v4 database (rollback-safe).
//   research_sessions: one per "Open eBay Product Research" tap (keywords, link, AI analysis)
//   evidence: the owner's screenshots for a session, stored in R2 under evidence/... and
//             kept completely separate from item photos (never identified, exported or listed).
async function migrateV4(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS research_sessions (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      keywords TEXT NOT NULL,
      url TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'open',
      error TEXT,
      result TEXT,
      result_at INTEGER,
      analyzed_shots INTEGER NOT NULL DEFAULT 0
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS rs_item ON research_sessions(item_id, created_at)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS evidence (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      pos INTEGER NOT NULL DEFAULT 0,
      r2_key TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS ev_item ON evidence(item_id)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS ev_session ON evidence(session_id, pos)`),
    env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '4')`)
  ]);
}

// Version 6 (JunkSort 2.4): per-item "Sell on" choice (eBay / Facebook / Both). Additive only;
// NULL means "use the remembered choice from Home", so 2.3 keeps working on a v6 database.
async function migrateV6(env) {
  await addColumns(env, [['items', 'sell_mode', 'TEXT']]);
  await env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '6')`).run();
}

async function migrateV2(env) {
  for (const [table, col, def] of V2_COLUMNS) {
    if ((await columnsOf(env, table)).has(col)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run();
    } catch (e) {
      if (!/duplicate column/i.test(String(e && e.message))) throw e; // another instance added it first
    }
  }
  for (const [table, col] of V2_COLUMNS) {
    if (!(await columnsOf(env, table)).has(col)) throw new Error(`Upgrade incomplete: ${table}.${col} missing`);
  }
  await env.DB.batch([
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS items_bundle ON items(bundle_id)`),
    env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('needs_summary_refresh', '1')`),
    env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')`)
  ]);
}

const migrated = new WeakSet();

export async function ensureSchema(env) {
  if (migrated.has(env.DB)) return;
  try {
    await runMigrations(env);
  } catch (e) {
    // A parallel instance may have been migrating at the same time: re-check once.
    await new Promise((r) => setTimeout(r, 300));
    await runMigrations(env);
  }
}

async function runMigrations(env) {
  if (migrated.has(env.DB)) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`).run();
  const row = await env.DB.prepare(`SELECT value FROM meta WHERE key='schema_version'`).first();
  let current = row ? parseInt(row.value, 10) : 0;
  while (current < SCHEMA_VERSION) {
    const next = current + 1;
    if (next === 2) { await migrateV2(env); current = 2; continue; }
    if (next === 3) { await migrateV3(env); current = 3; continue; }
    if (next === 4) { await migrateV4(env); current = 4; continue; }
    if (next === 5) { await migrateV5(env); current = 5; continue; }
    if (next === 6) { await migrateV6(env); current = 6; continue; }
    const stmts = MIGRATIONS[next].map((s) => env.DB.prepare(s));
    stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`).bind(String(next)));
    await env.DB.batch(stmts);
    current = next;
  }
  migrated.add(env.DB);
}

export async function getMeta(env, key) {
  const r = await env.DB.prepare(`SELECT value FROM meta WHERE key=?`).bind(key).first();
  return r ? r.value : null;
}

export async function setMeta(env, key, value) {
  await env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).bind(key, value).run();
}

export const DEFAULT_SETTINGS = {
  zip: '14212',
  city: 'Cheektowaga',
  region: 'New York',
  minNet: 20,
  shipPref: 'local',          // legacy (v1); replaced by marketPref
  marketPref: 'ebay',         // ebay | balanced | local
  markets: { ebay: true, facebook: true, vinted: true, mercari: false, poshmark: false, craigslist: false, offerup: false },
  camera: 'phone',            // phone (phone's camera app, default since 2.4) | batch (in-app camera)
  freeShipping: false,        // false = buyer pays shipping (default); true = owner offers free shipping
  budget: 10,                 // US dollars per calendar month (hard cap)
  idQuality: 'best',          // best | economy
  autoResearch: false,        // 2.4: identification only; AI price research runs only when asked
  priceDrops: true,
  dropEveryDays: 7,
  dropPercent: 15,
  giveUpDays: 21,
  testMode: false,
  sellMode: 'ebay',           // 2.4: remembered "Sell on" choice on Home: ebay | facebook | both
  ebayThreshold: 30           // eBay quick check: one matching sale at/above this (item + shipping) = worth selling
};

export async function getSettings(env) {
  const raw = await getMeta(env, 'settings');
  let s = {};
  try { s = raw ? JSON.parse(raw) : {}; } catch { s = {}; }
  return { ...DEFAULT_SETTINGS, ...s, markets: { ...DEFAULT_SETTINGS.markets, ...(s.markets || {}) } };
}

export async function saveSettings(env, patch) {
  const cur = await getSettings(env);
  const clean = { ...cur };
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  if ('zip' in patch) clean.zip = String(patch.zip || '').replace(/[^0-9]/g, '').slice(0, 5) || cur.zip;
  if ('city' in patch) clean.city = String(patch.city || '').slice(0, 60);
  if ('region' in patch) clean.region = String(patch.region || '').slice(0, 60);
  if ('minNet' in patch) clean.minNet = num(patch.minNet, 1, 10000, cur.minNet);
  if ('shipPref' in patch && ['local', 'balanced', 'shipping'].includes(patch.shipPref)) clean.shipPref = patch.shipPref;
  if ('budget' in patch) clean.budget = num(patch.budget, 0, 500, cur.budget);
  if ('idQuality' in patch && ['best', 'economy'].includes(patch.idQuality)) clean.idQuality = patch.idQuality;
  if ('autoResearch' in patch) clean.autoResearch = !!patch.autoResearch;
  if ('priceDrops' in patch) clean.priceDrops = !!patch.priceDrops;
  if ('dropEveryDays' in patch) clean.dropEveryDays = num(patch.dropEveryDays, 1, 90, cur.dropEveryDays);
  if ('dropPercent' in patch) clean.dropPercent = num(patch.dropPercent, 1, 75, cur.dropPercent);
  if ('marketPref' in patch && ['ebay', 'balanced', 'local'].includes(patch.marketPref)) clean.marketPref = patch.marketPref;
  if ('freeShipping' in patch) clean.freeShipping = !!patch.freeShipping;
  if ('camera' in patch && ['batch', 'phone'].includes(patch.camera)) clean.camera = patch.camera;
  if (patch.markets && typeof patch.markets === 'object') {
    const m = { ...clean.markets };
    for (const k of Object.keys(DEFAULT_SETTINGS.markets)) if (k in patch.markets) m[k] = !!patch.markets[k];
    if (!Object.values(m).some(Boolean)) m.ebay = true; // at least one marketplace
    clean.markets = m;
  }
  if ('testMode' in patch) clean.testMode = !!patch.testMode;
  if ('sellMode' in patch && ['ebay', 'facebook', 'both'].includes(patch.sellMode)) clean.sellMode = patch.sellMode;
  if ('ebayThreshold' in patch) clean.ebayThreshold = num(patch.ebayThreshold, 1, 100000, cur.ebayThreshold);
  if ('giveUpDays' in patch) clean.giveUpDays = num(patch.giveUpDays, 3, 365, cur.giveUpDays);
  await setMeta(env, 'settings', JSON.stringify(clean));
  return clean;
}

export function monthKey(ts = Date.now()) {
  // Budget months follow US Eastern time closely enough by using UTC-5.
  const d = new Date(ts - 5 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function parseJSON(s, fallback = null) {
  if (!s) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

export function uid() {
  return crypto.randomUUID();
}
