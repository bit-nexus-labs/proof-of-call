import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pools (
  address        TEXT PRIMARY KEY,
  name           TEXT,
  base_token     TEXT,
  dex            TEXT,
  source         TEXT,
  created_at     TEXT,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
  pool           TEXT NOT NULL,
  ts             INTEGER NOT NULL,
  liquidity_usd  REAL,
  price_usd      REAL,
  fdv_usd        REAL,
  volume_h1      REAL,
  volume_h6      REAL,
  volume_h24     REAL,
  buys_h1        INTEGER,
  sells_h1       INTEGER,
  buys_h6        INTEGER,
  sells_h6       INTEGER,
  buyers_h6      INTEGER,
  sellers_h6     INTEGER,
  PRIMARY KEY (pool, ts)
);
CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots (ts);
CREATE TABLE IF NOT EXISTS token_info (
  token          TEXT PRIMARY KEY,
  fetched_at     INTEGER NOT NULL,
  json           TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signals (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  pool           TEXT NOT NULL,
  token          TEXT,
  is_control     INTEGER NOT NULL DEFAULT 0,
  paired_with    INTEGER,
  detected_at    INTEGER NOT NULL,
  rules_json     TEXT NOT NULL,
  reason         TEXT,
  reviewer       TEXT NOT NULL,
  base_liquidity REAL,
  base_price     REAL,
  base_volume24  REAL,
  state          TEXT NOT NULL,
  confirmed_at   INTEGER,
  confirmed_by   TEXT,
  outcome_24h    TEXT,
  outcome_7d     TEXT,
  last_graded_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_signals_pool ON signals (pool);
CREATE TABLE IF NOT EXISTS events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL,
  signal_id      INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  json           TEXT NOT NULL,
  leaf           TEXT NOT NULL,
  batch_id       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_events_batch ON events (batch_id);
CREATE TABLE IF NOT EXISTS batches (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     INTEGER NOT NULL,
  root           TEXT NOT NULL,
  count          INTEGER NOT NULL,
  memo           TEXT NOT NULL,
  signature      TEXT NOT NULL,
  cluster        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviews (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  pool           TEXT NOT NULL,
  ts             INTEGER NOT NULL,
  reviewer       TEXT NOT NULL,
  warn           INTEGER NOT NULL,
  reason         TEXT,
  facts_json     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reviews_pool ON reviews (pool, ts);
CREATE TABLE IF NOT EXISTS runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER,
  pools_tracked  INTEGER,
  snapshots      INTEGER,
  api_calls      INTEGER,
  error          TEXT
);
`;

export function openDb(dataDir) {
  if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true });
  const file = dataDir === ':memory:' ? ':memory:' : path.join(dataDir, 'proof-of-call.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  // Added 9 Dec 2026: when a pool went empty or its data froze. Older databases get the column here.
  try { db.exec('ALTER TABLE pools ADD COLUMN dead_since INTEGER'); } catch { /* already there */ }
  // Which rule set made a warning (NULL = the first rules), and when trading in the pool faded.
  try { db.exec('ALTER TABLE signals ADD COLUMN rules_version TEXT'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE signals ADD COLUMN faded_at INTEGER'); } catch { /* already there */ }
  // 1 = a candidate the AI reviewer turned down. It is sealed and graded like a warning, so the
  // reviewer's own judgement gets a public score too. NULL for warnings and controls.
  try { db.exec('ALTER TABLE signals ADD COLUMN declined INTEGER'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE signals ADD COLUMN signs_json TEXT'); } catch { /* already there */ }
  return db;
}

export function upsertPool(db, pool, source, now) {
  db.prepare(`
    INSERT INTO pools (address, name, base_token, dex, source, created_at, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(address) DO UPDATE SET last_seen_at = excluded.last_seen_at, dead_since = NULL
  `).run(pool.address, pool.name, pool.baseToken, pool.dex, source, pool.createdAt, now, now);
}

// Pools to snapshot: seen within the tracking window, and not empty or frozen for longer than
// deadBefore allows. Pools with an open warning are added by the caller, so grading never stops.
export function trackedPools(db, sinceMs, limit, deadBefore = 0) {
  return db.prepare(`
    SELECT address FROM pools
    WHERE first_seen_at >= ? AND (dead_since IS NULL OR dead_since > ?)
    ORDER BY last_seen_at DESC LIMIT ?
  `).all(sinceMs, deadBefore, limit).map((r) => r.address);
}

export function markPoolHealth(db, pool, alive, now) {
  db.prepare(`UPDATE pools SET dead_since = CASE WHEN ? THEN NULL ELSE COALESCE(dead_since, ?) END WHERE address = ?`)
    .run(alive ? 1 : 0, now, pool);
}

export function insertSnapshot(db, s) {
  db.prepare(`
    INSERT OR IGNORE INTO snapshots
      (pool, ts, liquidity_usd, price_usd, fdv_usd, volume_h1, volume_h6, volume_h24,
       buys_h1, sells_h1, buys_h6, sells_h6, buyers_h6, sellers_h6)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(s.pool, s.ts, s.liquidityUsd, s.priceUsd, s.fdvUsd, s.volumeH1, s.volumeH6, s.volumeH24,
    s.buysH1, s.sellsH1, s.buysH6, s.sellsH6, s.buyersH6, s.sellersH6);
}

export function startRun(db, now) {
  return Number(db.prepare('INSERT INTO runs (started_at) VALUES (?)').run(now).lastInsertRowid);
}

export function finishRun(db, id, result) {
  db.prepare(`
    UPDATE runs SET finished_at = ?, pools_tracked = ?, snapshots = ?, api_calls = ?, error = ? WHERE id = ?
  `).run(result.finishedAt, result.poolsTracked, result.snapshots, result.apiCalls, result.error ?? null, id);
}

export function status(db) {
  const count = (sql) => db.prepare(sql).get().n;
  return {
    pools: count('SELECT COUNT(*) n FROM pools'),
    snapshots: count('SELECT COUNT(*) n FROM snapshots'),
    signals: count('SELECT COUNT(*) n FROM signals WHERE is_control = 0'),
    lastRun: db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get() ?? null,
  };
}

export function latestSnapshot(db, pool) {
  return db.prepare('SELECT * FROM snapshots WHERE pool = ? ORDER BY ts DESC LIMIT 1').get(pool) ?? null;
}

export function snapshotAtOrBefore(db, pool, ts) {
  return db.prepare('SELECT * FROM snapshots WHERE pool = ? AND ts <= ? ORDER BY ts DESC LIMIT 1').get(pool, ts) ?? null;
}

export function snapshotsBetween(db, pool, from, to) {
  return db.prepare('SELECT * FROM snapshots WHERE pool = ? AND ts > ? AND ts <= ? ORDER BY ts').all(pool, from, to);
}

export function poolRow(db, address) {
  return db.prepare('SELECT * FROM pools WHERE address = ?').get(address) ?? null;
}

export function cachedTokenInfo(db, token, freshAfter) {
  const row = db.prepare('SELECT json FROM token_info WHERE token = ? AND fetched_at >= ?').get(token, freshAfter);
  return row ? JSON.parse(row.json) : null;
}

export function saveTokenInfo(db, token, info, now) {
  db.prepare(`
    INSERT INTO token_info (token, fetched_at, json) VALUES (?, ?, ?)
    ON CONFLICT(token) DO UPDATE SET fetched_at = excluded.fetched_at, json = excluded.json
  `).run(token, now, JSON.stringify(info));
}

// A declined candidate does not stop a later warning on the same pool.
// Open records of one track only: the main rules, or one experiment (its rules version, x1, x2...),
// so the tracks never block each other.
export function hasOpenSignal(db, pool, track = 'main') {
  const main = track === 'main';
  const which = main ? "(rules_version IS NULL OR rules_version NOT LIKE 'x%')" : 'rules_version = ?';
  const args = main ? [pool] : [pool, track];
  return !!db.prepare(`SELECT 1 FROM signals WHERE pool = ? AND declined IS NULL AND state IN ('detected','monitoring','confirmed') AND outcome_7d IS NULL AND ${which}`).get(...args);
}

export function hasOpenDecline(db, pool) {
  return !!db.prepare('SELECT 1 FROM signals WHERE pool = ? AND declined = 1 AND outcome_7d IS NULL').get(pool);
}

export function insertSignal(db, s) {
  return Number(db.prepare(`
    INSERT INTO signals (pool, token, is_control, paired_with, detected_at, rules_json, reason, reviewer,
      base_liquidity, base_price, base_volume24, state, rules_version, declined, signs_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'detected', ?, ?, ?)
  `).run(s.pool, s.token, s.isControl ? 1 : 0, s.pairedWith ?? null, s.detectedAt, JSON.stringify(s.rules),
    s.reason ?? null, s.reviewer, s.baseLiquidity, s.basePrice, s.baseVolume24, s.rulesVersion ?? null, s.declined ? 1 : null, s.signs ? JSON.stringify(s.signs) : null).lastInsertRowid);
}

export function openSignals(db) {
  return db.prepare('SELECT * FROM signals WHERE outcome_7d IS NULL').all();
}

export function updateSignal(db, id, f) {
  db.prepare(`
    UPDATE signals SET state = ?, confirmed_at = ?, confirmed_by = ?, outcome_24h = ?, outcome_7d = ?, last_graded_at = ?,
      faded_at = ?
    WHERE id = ?
  `).run(f.state, f.confirmedAt ?? null, f.confirmedBy ?? null, f.outcome24h ?? null, f.outcome7d ?? null, f.gradedAt,
    f.fadedAt ?? null, id);
}

export function insertEvent(db, e) {
  db.prepare('INSERT INTO events (kind, signal_id, created_at, json, leaf) VALUES (?, ?, ?, ?, ?)')
    .run(e.kind, e.signalId, e.createdAt, e.json, e.leaf);
}

export function pendingEvents(db) {
  return db.prepare('SELECT * FROM events WHERE batch_id IS NULL ORDER BY id').all();
}

export function saveBatch(db, b, eventIds) {
  db.exec('BEGIN');
  try {
    const id = Number(db.prepare(`
      INSERT INTO batches (created_at, root, count, memo, signature, cluster) VALUES (?, ?, ?, ?, ?, ?)
    `).run(b.createdAt, b.root, b.count, b.memo, b.signature, b.cluster).lastInsertRowid);
    const mark = db.prepare('UPDATE events SET batch_id = ? WHERE id = ?');
    for (const eid of eventIds) mark.run(id, eid);
    db.exec('COMMIT');
    return id;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function lastBatch(db) {
  return db.prepare('SELECT * FROM batches ORDER BY id DESC LIMIT 1').get() ?? null;
}

export function eventWithBatch(db, eventId) {
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
  if (!event) return null;
  const batch = event.batch_id ? db.prepare('SELECT * FROM batches WHERE id = ?').get(event.batch_id) : null;
  const leaves = batch ? db.prepare('SELECT leaf FROM events WHERE batch_id = ? ORDER BY id').all(batch.id).map((r) => r.leaf) : [];
  const ids = batch ? db.prepare('SELECT id FROM events WHERE batch_id = ? ORDER BY id').all(batch.id).map((r) => r.id) : [];
  return { event, batch, leaves, index: ids.indexOf(event.id) };
}

export function signalById(db, id) {
  return db.prepare('SELECT * FROM signals WHERE id = ?').get(id) ?? null;
}

export function saveReview(db, r) {
  db.prepare('INSERT INTO reviews (pool, ts, reviewer, warn, reason, facts_json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(r.pool, r.ts, r.reviewer, r.warn ? 1 : 0, r.reason ?? null, JSON.stringify(r.facts ?? {}));
}

export function recentVeto(db, pool, since) {
  return db.prepare('SELECT id FROM reviews WHERE pool = ? AND warn = 0 AND ts >= ? LIMIT 1').get(pool, since) ?? null;
}

export function reviewStats(db) {
  return db.prepare(`SELECT reviewer, SUM(warn) AS warned, SUM(1 - warn) AS vetoed FROM reviews GROUP BY reviewer`).all();
}
