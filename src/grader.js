// Grades warnings and control pools against later snapshots.

import { openSignals, snapshotsBetween, updateSignal, signalById } from './db.js';
import { recordGradeIfChanged } from './events.js';

const HOUR_MS = 60 * 60 * 1000;

// countVolume: under the first rules a collapse in trading also counted as the warning coming
// true. Since v2 it does not (a quiet token is not a rug); it is recorded as a fade instead.
export function firstBreach(signal, snaps, g, { countVolume = true } = {}) {
  for (const s of snaps) {
    if (signal.base_liquidity > 0 && s.liquidity_usd !== null && s.liquidity_usd <= signal.base_liquidity * (1 - g.liquidity_drop)) {
      return { at: s.ts, by: 'liquidity' };
    }
    if (signal.base_price > 0 && s.price_usd !== null && s.price_usd <= signal.base_price * (1 - g.price_drop)) {
      return { at: s.ts, by: 'price' };
    }
    if (countVolume && faded(signal, s, g)) return { at: s.ts, by: 'volume' };
  }
  return null;
}

function faded(signal, s, g) {
  return signal.base_volume24 > 0 && s.volume_h24 !== null && s.volume_h24 <= signal.base_volume24 * g.volume_floor_ratio;
}

export function gradeSignal(signal, snaps, g, now) {
  const early = signal.detected_at + g.early_check_hours * HOUR_MS;
  const end = signal.detected_at + g.window_days * 24 * HOUR_MS;
  const inWindow = snaps.filter((s) => s.ts <= end);
  const firstRules = !signal.rules_version;
  const breach = firstBreach(signal, inWindow, g, { countVolume: firstRules });
  const fade = firstRules ? null : inWindow.find((s) => faded(signal, s, g));
  const f = {
    state: breach ? 'confirmed' : 'monitoring',
    confirmedAt: breach?.at ?? null,
    confirmedBy: breach?.by ?? null,
    outcome24h: signal.outcome_24h,
    outcome7d: null,
    gradedAt: now,
    fadedAt: fade?.ts ?? null,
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

// Only pairs made under the current rules, where both pools still had money in them, count.
// Earlier warnings (on pools that were already empty before 9 Dec 2026, or on large tokens with
// a control of any size before 10 Dec 2026) stay on the sealed record but are left out of the score.
export function countedPairs(db, minLiquidity, rulesVersion = null) {
  return db.prepare(`
    SELECT s.id AS w, c.id AS c FROM signals s JOIN signals c ON c.paired_with = s.id AND c.is_control = 1
    WHERE s.is_control = 0 AND s.declined IS NULL AND s.base_liquidity >= ? AND c.base_liquidity >= ?
      AND (? IS NULL OR s.rules_version = ? OR s.rules_version LIKE ? || '.%')
  `).all(minLiquidity, minLiquidity, rulesVersion, rulesVersion, rulesVersion);
}

export function accuracy(db, minLiquidity = 0, rulesVersion = null) {
  const pairs = countedPairs(db, minLiquidity, rulesVersion);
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
  const all = db.prepare('SELECT COUNT(*) AS n FROM signals WHERE is_control = 0 AND declined IS NULL').get().n;
  const declined = db.prepare(`
    SELECT id, is_control, outcome_24h, outcome_7d, state FROM signals
    WHERE declined = 1 AND base_liquidity >= ? AND (? IS NULL OR rules_version = ? OR rules_version LIKE ? || '.%')
  `).all(minLiquidity, rulesVersion, rulesVersion, rulesVersion);
  return {
    warnings: summarize(rows.filter((r) => !r.is_control)),
    control: summarize(rows.filter((r) => r.is_control)),
    declinedByAi: summarize(declined),
    excludedWarnings: all - pairs.length,
    minLiquidity,
    rulesVersion,
  };
}
