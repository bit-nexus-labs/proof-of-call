// Turns fresh snapshots into warnings, each paired with a random control pool.

import { marketRules, tokenRules } from './rules.js';
import {
  latestSnapshot, snapshotAtOrBefore, poolRow, cachedTokenInfo, saveTokenInfo,
  hasOpenSignal, insertSignal,
} from './db.js';
import { recordSignal } from './events.js';

const HOUR_MS = 60 * 60 * 1000;

async function tokenInfo(client, db, cfg, token, now) {
  const fresh = cachedTokenInfo(db, token, now - cfg.rules.token_info_cache_hours * HOUR_MS);
  if (fresh) return fresh;
  const body = await client.get(`/onchain/networks/${cfg.network}/tokens/${token}/info`);
  const info = body?.data?.attributes ?? {};
  saveTokenInfo(db, token, info, now);
  return info;
}

function baseline(snap) {
  return { baseLiquidity: snap.liquidity_usd, basePrice: snap.price_usd, baseVolume24: snap.volume_h24 };
}

export function pickControl(candidates, random = Math.random) {
  if (!candidates.length) return null;
  return candidates[Math.floor(random() * candidates.length)];
}

async function evaluatePool(ctx, pool) {
  const { client, db, cfg, now } = ctx;
  const latest = latestSnapshot(db, pool);
  if (!latest || latest.ts !== now) return { kind: 'stale' };
  const earlier = snapshotAtOrBefore(db, pool, now - cfg.rules.lookback_hours * HOUR_MS);
  const market = marketRules(latest, earlier, cfg.rules);
  if (!market.length) return { kind: 'quiet', latest };
  if (hasOpenSignal(db, pool)) return { kind: 'open' };
  const token = poolRow(db, pool)?.base_token;
  const fired = token ? [...market, ...tokenRules(await tokenInfo(client, db, cfg, token, now), cfg.rules)] : market;
  if (fired.length < cfg.rules.min_rules_for_candidate) return { kind: 'weak' };
  return { kind: 'candidate', pool, token, latest, rules: fired };
}

export async function detect({ client, db, cfg, now, pools, review, random = Math.random }) {
  const ctx = { client, db, cfg, now };
  const results = [];
  for (const pool of pools) results.push({ pool, ...(await evaluatePool(ctx, pool)) });
  const quiet = results.filter((r) => r.kind === 'quiet' && !hasOpenSignal(db, r.pool));
  const created = [];
  for (const c of results.filter((r) => r.kind === 'candidate')) {
    const verdict = review ? await review(c) : { warn: true, reason: null, reviewer: 'rules' };
    if (!verdict.warn) continue;
    const id = insertSignal(db, {
      pool: c.pool, token: c.token, detectedAt: now, rules: c.rules,
      reason: verdict.reason, reviewer: verdict.reviewer, ...baseline(c.latest),
    });
    created.push(id);
    recordSignal(db, id, now);
    const control = pickControl(quiet.filter((q) => !hasOpenSignal(db, q.pool)), random);
    if (control) {
      const controlId = insertSignal(db, {
        pool: control.pool, token: poolRow(db, control.pool)?.base_token, isControl: true, pairedWith: id,
        detectedAt: now, rules: [], reviewer: 'control', ...baseline(control.latest),
      });
      recordSignal(db, controlId, now);
    }
  }
  return { evaluated: results.length, signals: created.length };
}
