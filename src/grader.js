// Grades warnings and control pools against later snapshots.

import { openSignals, snapshotsBetween, updateSignal, signalById } from './db.js';
import { recordGradeIfChanged } from './events.js';

const HOUR_MS = 60 * 60 * 1000;

export function firstBreach(signal, snaps, g) {
  for (const s of snaps) {
    if (signal.base_liquidity > 0 && s.liquidity_usd !== null && s.liquidity_usd <= signal.base_liquidity * (1 - g.liquidity_drop)) {
      return { at: s.ts, by: 'liquidity' };
    }
    if (signal.base_price > 0 && s.price_usd !== null && s.price_usd <= signal.base_price * (1 - g.price_drop)) {
      return { at: s.ts, by: 'price' };
    }
    if (signal.base_volume24 > 0 && s.volume_h24 !== null && s.volume_h24 <= signal.base_volume24 * g.volume_floor_ratio) {
      return { at: s.ts, by: 'volume' };
    }
  }
  return null;
}

export function gradeSignal(signal, snaps, g, now) {
  const early = signal.detected_at + g.early_check_hours * HOUR_MS;
  const end = signal.detected_at + g.window_days * 24 * HOUR_MS;
  const breach = firstBreach(signal, snaps.filter((s) => s.ts <= end), g);
  const f = {
    state: breach ? 'confirmed' : 'monitoring',
    confirmedAt: breach?.at ?? null,
    confirmedBy: breach?.by ?? null,
    outcome24h: signal.outcome_24h,
    outcome7d: null,
    gradedAt: now,
  };
  if (!f.outcome24h && now >= early) f.outcome24h = breach && breach.at <= early ? 'confirmed' : 'not_yet';
  if (now >= end) {
    if (!snaps.length) f.outcome7d = 'no_data';
    else f.outcome7d = breach ? 'confirmed' : 'invalidated';
    if (!breach) f.state = f.outcome7d === 'no_data' ? 'no_data' : 'invalidated';
  }
  return f;
}

export function gradeAll({ db, cfg, now }) {
  let graded = 0;
  for (const signal of openSignals(db)) {
    const end = signal.detected_at + cfg.grading.window_days * 24 * HOUR_MS;
    const snaps = snapshotsBetween(db, signal.pool, signal.detected_at, Math.min(now, end));
    updateSignal(db, signal.id, gradeSignal(signal, snaps, cfg.grading, now));
    recordGradeIfChanged(db, signal, signalById(db, signal.id), now);
    graded++;
  }
  return graded;
}

// Only pairs where both the warning and its control still had money in the pool at the moment
// count. Before 9 Dec 2026 the agent also warned on pools that were already empty; those stay
// on the record (they are sealed on Solana) but are left out of the score.
export function countedPairs(db, minLiquidity) {
  return db.prepare(`
    SELECT s.id AS w, c.id AS c FROM signals s JOIN signals c ON c.paired_with = s.id AND c.is_control = 1
    WHERE s.is_control = 0 AND s.base_liquidity >= ? AND c.base_liquidity >= ?
  `).all(minLiquidity, minLiquidity);
}

export function accuracy(db, minLiquidity = 0) {
  const pairs = countedPairs(db, minLiquidity);
  const counted = new Set(pairs.flatMap((p) => [p.w, p.c]));
  const rows = db.prepare(`
    SELECT id, is_control, outcome_24h, outcome_7d, state FROM signals
  `).all().filter((r) => counted.has(r.id));
  const summarize = (list) => {
    const final = list.filter((r) => r.outcome_7d === 'confirmed' || r.outcome_7d === 'invalidated');
    const early = list.filter((r) => r.outcome_24h);
    return {
      total: list.length,
      confirmedSoFar: list.filter((r) => r.state === 'confirmed').length,
      early: { graded: early.length, confirmed: early.filter((r) => r.outcome_24h === 'confirmed').length },
      final: { graded: final.length, confirmed: final.filter((r) => r.outcome_7d === 'confirmed').length },
    };
  };
  const all = db.prepare('SELECT COUNT(*) AS n FROM signals WHERE is_control = 0').get().n;
  return {
    warnings: summarize(rows.filter((r) => !r.is_control)),
    control: summarize(rows.filter((r) => r.is_control)),
    excludedWarnings: all - pairs.length,
    minLiquidity,
  };
}
