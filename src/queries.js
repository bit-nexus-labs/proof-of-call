import { signStates } from './rules.js';
import { snapshotAtOrBefore } from './db.js';
// Read-only queries for the web pages.

const HOUR_MS = 60 * 60 * 1000;

function signalEvents(db, signalId) {
  return db.prepare(`
    SELECT e.id, e.kind, e.created_at, b.id AS batch_id, b.signature, b.cluster, b.created_at AS anchored_at
    FROM events e LEFT JOIN batches b ON b.id = e.batch_id
    WHERE e.signal_id = ? ORDER BY e.id
  `).all(signalId);
}

function shape(row) {
  if (!row) return null;
  const rules = JSON.parse(row.rules_json || '[]');
  const signs = row.signs_json ? JSON.parse(row.signs_json) : null;
  const { rules_json: _r, signs_json: _s, ...rest } = row;
  return { ...rest, rules, signs };
}

export function listSignals(db, { limit = 50, offset = 0, minLiquidity = 0, rulesVersion = null, declined = false } = {}) {
  const rows = db.prepare(`
    SELECT s.*, p.name AS pool_name, p.dex,
      c.id AS control_id, c.pool AS control_pool, c.state AS control_state,
      c.outcome_24h AS control_24h, c.outcome_7d AS control_7d, cp.name AS control_name
    FROM signals s
    LEFT JOIN pools p ON p.address = s.pool
    LEFT JOIN signals c ON c.paired_with = s.id AND c.is_control = 1
    LEFT JOIN pools cp ON cp.address = c.pool
    WHERE s.is_control = 0 AND (s.declined IS NULL) = ? AND COALESCE(s.base_liquidity, 0) >= ?
      AND (? IS NULL OR s.rules_version = ? OR s.rules_version LIKE ? || '.%')
    ORDER BY s.detected_at DESC, s.id DESC
    LIMIT ? OFFSET ?
  `).all(declined ? 0 : 1, minLiquidity, rulesVersion, rulesVersion, rulesVersion, limit, offset);
  return rows.map((r) => {
    const first = db.prepare(`
      SELECT e.id AS event_id, b.signature, b.cluster FROM events e LEFT JOIN batches b ON b.id = e.batch_id
      WHERE e.signal_id = ? AND e.kind = 'signal' ORDER BY e.id LIMIT 1
    `).get(r.id) ?? {};
    return { ...shape(r), proof: first };
  });
}

// Records sealed before every sign was kept: the market signs worked out later from the same
// snapshots the agent had at that moment; token signs are unknown.
function withSigns(db, s, r) {
  if (!s || s.signs || !r) return s;
  const latest = snapshotAtOrBefore(db, s.pool, s.detected_at);
  const earlier = snapshotAtOrBefore(db, s.pool, s.detected_at - r.lookback_hours * HOUR_MS);
  return { ...s, signs: signStates(latest, earlier, null, r), signsWorkedOutLater: true };
}

export function signalDetail(db, id, r = null) {
  const s = shape(db.prepare(`
    SELECT s.*, p.name AS pool_name, p.dex, p.base_token FROM signals s
    LEFT JOIN pools p ON p.address = s.pool WHERE s.id = ?
  `).get(id));
  if (!s) return null;
  const pairId = s.is_control ? s.paired_with : db.prepare('SELECT id FROM signals WHERE paired_with = ? AND is_control = 1').get(id)?.id;
  const pair = pairId ? shape(db.prepare(`
    SELECT s.*, p.name AS pool_name FROM signals s LEFT JOIN pools p ON p.address = s.pool WHERE s.id = ?
  `).get(pairId)) : null;
  const series = db.prepare(`
    SELECT ts, liquidity_usd, price_usd, volume_h24 FROM snapshots
    WHERE pool = ? AND ts >= ? AND ts <= ? ORDER BY ts
  `).all(s.pool, s.detected_at - 6 * HOUR_MS, s.detected_at + 7 * 24 * HOUR_MS);
  return { signal: withSigns(db, s, r), pair: withSigns(db, pair, r), series, events: signalEvents(db, id) };
}

export function batches(db, limit = 20) {
  return db.prepare('SELECT id, created_at, count, root, signature, cluster FROM batches ORDER BY id DESC LIMIT ?').all(limit);
}

// When the agent last finished a full check of its pools (0 if never).
export function lastCheckAt(db) {
  return db.prepare('SELECT finished_at FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1').get()?.finished_at ?? 0;
}

export function lastRunStartedAt(db) {
  return db.prepare('SELECT started_at FROM runs ORDER BY id DESC LIMIT 1').get()?.started_at ?? 0;
}

// Pools with an open warning, keyed by base token, for the wallet check.
export function openWarningsByToken(db, tokens) {
  if (!tokens.length) return [];
  const marks = tokens.map(() => '?').join(',');
  return db.prepare(`
    SELECT s.id, s.token, s.pool, s.state, s.detected_at, s.reason, s.rules_json, p.name AS pool_name
    FROM signals s LEFT JOIN pools p ON p.address = s.pool
    WHERE s.is_control = 0 AND s.declined IS NULL AND s.outcome_7d IS NULL AND s.token IN (${marks})
    ORDER BY s.detected_at DESC
  `).all(...tokens).map(shape);
}
