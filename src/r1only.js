// Experiment (rules x2): the liquidity sign alone.
//
// A check of the agent's own data showed that sell pressure (R2) is followed by a collapse less
// often than chance, while money leaving the pool as the price holds (R1) was followed by one more
// than twice as often, and both main warnings that came true had it. This track warns on R1 by
// itself, on the same pools as the main rules (watched for at least 6 hours), with no AI review.
// Its rules are sealed on Solana before its first warning, each warning gets a random pool of a
// similar size, grading is the same, and it has a score of its own.

import { insertSignal, hasOpenSignal, snapshotAtOrBefore, poolRow } from './db.js';
import { recordSignal, recordRules, rulesEvent } from './events.js';
import { pickControl } from './detector.js';
import { liquidityDraining, signStates } from './rules.js';

const HOUR = 3600e3;

function baseline(s) {
  return { baseLiquidity: s.liquidity_usd, basePrice: s.price_usd, baseVolume24: s.volume_h24 };
}

function reason(r1) {
  const pct = (v) => `${Math.abs(Math.round(v * 100))}%`;
  const price = r1.priceChange <= 0 ? `the price fell only ${pct(r1.priceChange)}` : `the price rose ${pct(r1.priceChange)}`;
  return `In the last 6 hours the pool lost ${pct(r1.liquidityChange)} of its money while ${price}.`;
}

export function detectR1Only({ db, cfg, now, eligible, random = Math.random }) {
  const x = (cfg.experiments ?? []).find((e) => e.kind === 'liquidity-only');
  if (!x?.enabled) return { signals: 0, judged: 0 };
  if (!rulesEvent(db, x.version)) recordRules(db, x.version, x, now);
  const r = { ...cfg.rules, liquidity_drop: x.liquidity_drop, max_price_drop_while_draining: x.max_price_drop_while_draining };
  const judged = [];
  for (const e of eligible) {
    const earlier = snapshotAtOrBefore(db, e.pool, now - r.lookback_hours * HOUR);
    if (!earlier) continue; // young pools belong to the other experiment
    judged.push({ ...e, earlier, r1: liquidityDraining(e.latest, earlier, r) });
  }
  const quiet = judged.filter((e) => !e.r1 && !hasOpenSignal(db, e.pool, x.version));
  let signals = 0;
  for (const c of judged) {
    if (!c.r1 || hasOpenSignal(db, c.pool, x.version)) continue;
    const id = insertSignal(db, {
      pool: c.pool, token: poolRow(db, c.pool)?.base_token, detectedAt: now, rules: [c.r1],
      signs: signStates(c.latest, c.earlier, null, r).filter((s) => s.rule === 'R1'),
      reason: reason(c.r1), reviewer: 'rules', rulesVersion: x.version, ...baseline(c.latest),
    });
    recordSignal(db, id, now);
    signals++;
    const control = pickControl(quiet.filter((q) => !hasOpenSignal(db, q.pool, x.version)), c.latest, cfg.grading.control_match_bands, random);
    if (control) {
      const controlId = insertSignal(db, {
        pool: control.pool, token: poolRow(db, control.pool)?.base_token, isControl: true, pairedWith: id, detectedAt: now,
        rules: [], signs: signStates(control.latest, control.earlier, null, r).filter((s) => s.rule === 'R1'),
        reviewer: 'control', rulesVersion: x.version, ...baseline(control.latest),
      });
      recordSignal(db, controlId, now);
    }
  }
  return { signals, judged: judged.length };
}
