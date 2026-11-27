// Database schema, migrations and small helpers.
// The schema is created/upgraded automatically on first request, so there is
// no separate "run migrations" step for the owner to perform.

export const SCHEMA_VERSION = 1;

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

const migrated = new WeakSet();

export async function ensureSchema(env) {
  if (migrated.has(env.DB)) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`).run();
  const row = await env.DB.prepare(`SELECT value FROM meta WHERE key='schema_version'`).first();
  let current = row ? parseInt(row.value, 10) : 0;
  while (current < SCHEMA_VERSION) {
    const next = current + 1;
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
  shipPref: 'local',          // local | balanced | shipping
  budget: 10,                 // US dollars per calendar month (hard cap)
  idQuality: 'best',          // best | economy
  autoResearch: true,
  priceDrops: true,
  dropEveryDays: 7,
  dropPercent: 15,
  giveUpDays: 21,
  testMode: false
};

export async function getSettings(env) {
  const raw = await getMeta(env, 'settings');
  let s = {};
  try { s = raw ? JSON.parse(raw) : {}; } catch { s = {}; }
  return { ...DEFAULT_SETTINGS, ...s };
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
  if ('testMode' in patch) clean.testMode = !!patch.testMode;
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
