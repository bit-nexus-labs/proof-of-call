// Experiment (rules x1): young pools, compared with an hour earlier.
//
// The live signs compare with 6 hours earlier, so they cannot fire on a pool the agent has watched
// for less than that, and most small pools collapse within hours of appearing. This track looks at
// exactly those pools. Its rules are sealed on Solana before its first warning, its warnings are
// paired with random young pools of a similar size and graded like the main ones, and it has a
// score of its own: it never enters the main score.

import { insertSignal, hasOpenSignal, snapshotAtOrBefore, poolRow } from './db.js';
import { recordSignal, recordRules, rulesEvent } from './events.js';
import { pickControl } from './detector.js';

const HOUR = 3600e3;

const change = (a, b) => (b > 0 && a != null ? (a - b) / b : null);

// The two experimental signs, yes or no, from the pool now and an hour ago.
export function youngStates(latest, hourAgo, x) {
  const liq = change(latest?.liquidity_usd, hourAgo?.liquidity_usd);
  const price = change(latest?.price_usd, hourAgo?.price_usd);
  if (liq === null || price === null) return null;
  const detail = { liquidityChange: liq, priceChange: price };
  const draining = liq <= -x.liquidity_drop && price > -x.max_price_drop_while_draining;
  const crashing = liq <= -x.crash_drop && price <= -x.crash_drop;
  return [
    { rule: 'Y1', state: draining ? 'yes' : 'no', detail },
    { rule: 'Y2', state: crashing ? 'yes' : 'no', detail },
  ];
}

const LABEL = { Y1: 'Money leaving while the price holds (last hour)', Y2: 'Crash under way (last hour)' };

function fired(states) {
  return states.filter((s) => s.state === 'yes').map((s) => ({ rule: s.rule, label: LABEL[s.rule], ...s.detail }));
}

function reason(rules) {
  const r = rules[0];
  const pct = (v) => `${Math.abs(Math.round(v * 100))}%`;
  const price = r.priceChange <= 0 ? `the price fell ${pct(r.priceChange)}` : `the price rose ${pct(r.priceChange)}`;
  return `In the last hour the pool lost ${pct(r.liquidityChange)} of its money and ${price}.`;
}

function baseline(s) {
  return { baseLiquidity: s.liquidity_usd, basePrice: s.price_usd, baseVolume24: s.volume_h24 };
}

// A pool is young while the agent has no snapshot of it from `young_hours` ago; the hour-ago
// snapshot must exist and be recent enough to compare with.
function judge(db, e, now, x) {
  if (snapshotAtOrBefore(db, e.pool, now - x.young_hours * HOUR)) return null;
  const ago = snapshotAtOrBefore(db, e.pool, now - x.lookback_hours * HOUR);
  if (!ago || ago.ts < now - (x.lookback_hours + 0.5) * HOUR) return null;
  const states = youngStates(e.latest, ago, x);
  return states ? { ...e, states } : null;
}

export function detectYoung({ db, cfg, now, eligible, random = Math.random }) {
  const x = (cfg.experiments ?? []).find((e) => e.young_hours != null);
  if (!x?.enabled) return { signals: 0, judged: 0 };
  // The rules go into the sealed record before the first warning made under them.
  if (!rulesEvent(db, x.version)) recordRules(db, x.version, x, now);
  const judged = eligible.map((e) => judge(db, e, now, x)).filter(Boolean);
  const quiet = judged.filter((e) => !fired(e.states).length && !hasOpenSignal(db, e.pool, x.version));
  let signals = 0;
  for (const c of judged) {
    const rules = fired(c.states);
    if (!rules.length || hasOpenSignal(db, c.pool, x.version)) continue;
    const id = insertSignal(db, {
      pool: c.pool, token: poolRow(db, c.pool)?.base_token, detectedAt: now, rules, signs: c.states,
      reason: reason(rules), reviewer: 'rules', rulesVersion: x.version, ...baseline(c.latest),
    });
    recordSignal(db, id, now);
    signals++;
    const control = pickControl(quiet.filter((q) => !hasOpenSignal(db, q.pool, x.version)), c.latest, cfg.grading.control_match_bands, random);
    if (control) {
      const controlId = insertSignal(db, {
        pool: control.pool, token: poolRow(db, control.pool)?.base_token, isControl: true, pairedWith: id, detectedAt: now,
        rules: [], signs: control.states, reviewer: 'control', rulesVersion: x.version, ...baseline(control.latest),
      });
      recordSignal(db, controlId, now);
    }
  }
  return { signals, judged: judged.length };
}
