// Turns fresh snapshots into warnings, each paired with a random control pool of similar size.

import { marketRules, tokenRules, signStates } from './rules.js';
import {
  latestSnapshot, snapshotAtOrBefore, poolRow, cachedTokenInfo, saveTokenInfo,
  hasOpenSignal, hasOpenDecline, insertSignal, saveReview, recentVeto, snapshotsBetween, markPoolHealth,
} from './db.js';
import { candidateFacts } from './review.js';
import { walletShare } from './holders.js';
import { recordSignal } from './events.js';

const HOUR_MS = 60 * 60 * 1000;

export async function tokenInfo(client, db, cfg, token, now, rpc = null) {
  const fresh = cachedTokenInfo(db, token, now - cfg.rules.token_info_cache_hours * HOUR_MS);
  const info = fresh ?? (await client.get(`/onchain/networks/${cfg.network}/tokens/${token}/info`))?.data?.attributes ?? {};
  // Only when the overall share passes the line is it worth asking who the top holders are.
  const all = Number(info?.holders?.distribution_percentage?.top_10);
  const needsWallets = Number.isFinite(all) && all <= 100 && all >= cfg.rules.top10_pct && info.wallet_top10_pct == null;
  if (needsWallets) {
    const w = await walletShare({ client, rpc, cfg, token });
    if (w) info.wallet_top10_pct = Math.round(w.walletTop10 * 100) / 100;
  }
  if (!fresh || needsWallets) saveTokenInfo(db, token, info, fresh ? cachedFetchedAt(db, token) : now);
  return info;
}

function cachedFetchedAt(db, token) {
  return db.prepare('SELECT fetched_at FROM token_info WHERE token = ?').get(token)?.fetched_at;
}

function baseline(snap) {
  return { baseLiquidity: snap.liquidity_usd, basePrice: snap.price_usd, baseVolume24: snap.volume_h24 };
}

// How far apart two pools are in size: the larger of the liquidity and valuation ratios, as a
// log factor (0 = same size). Valuation is skipped when either pool does not report it.
export function sizeDistance(a, b) {
  const ratio = (x, y) => (x > 0 && y > 0 ? Math.abs(Math.log(x / y)) : null);
  const liq = ratio(a.liquidity_usd, b.liquidity_usd);
  const fdv = ratio(a.fdv_usd, b.fdv_usd);
  return Math.max(liq ?? Infinity, fdv ?? 0);
}

// A control drawn from pools of similar size, so warned and random pools are compared fairly:
// random among those within the first band (a size factor) that has any, else the closest one.
export function pickControl(candidates, target, bands = [2, 4], random = Math.random) {
  if (!candidates.length) return null;
  const scored = candidates.map((c) => ({ c, d: sizeDistance(c.latest, target) }));
  for (const band of bands) {
    const close = scored.filter((x) => x.d <= Math.log(band));
    if (close.length) return close[Math.floor(random() * close.length)].c;
  }
  return scored.reduce((best, x) => (x.d < best.d ? x : best)).c;
}

// The long tail is small tokens. Large, well-known ones are not what this agent is for.
export function isLarge(snap, rules) {
  return (rules.max_fdv_usd > 0 && snap.fdv_usd > rules.max_fdv_usd)
    || (rules.max_liquidity_usd > 0 && snap.liquidity_usd > rules.max_liquidity_usd);
}

// Numbers that have not moved at all for hours mean the data source has stopped updating
// this pool (a dead or migrated pool), not that the market is calm. Such pools are skipped.
export function isFrozen(db, pool, now, hours) {
  if (!hours) return false;
  const snaps = snapshotsBetween(db, pool, now - hours * HOUR_MS, now);
  if (snaps.length < 4) return false;
  const key = (x) => `${x.liquidity_usd}|${x.price_usd}|${x.volume_h24}`;
  return snaps.every((x) => key(x) === key(snaps[0]));
}

async function evaluatePool(ctx, pool) {
  const { client, db, cfg, now } = ctx;
  const latest = latestSnapshot(db, pool);
  if (!latest || latest.ts !== now) return { kind: 'stale' };
  // An already empty pool is past the point of a warning (and often a dead or migrated pool
  // whose numbers no longer move). It can be neither a warning nor a control.
  if (!(latest.liquidity_usd >= (cfg.rules.min_liquidity_at_warning_usd ?? 0))) return { kind: 'empty', pool };
  if (isFrozen(db, pool, now, cfg.rules.frozen_hours ?? 0)) return { kind: 'frozen', pool };
  if (isLarge(latest, cfg.rules)) return { kind: 'large', pool };
  const earlier = snapshotAtOrBefore(db, pool, now - cfg.rules.lookback_hours * HOUR_MS);
  const market = marketRules(latest, earlier, cfg.rules);
  if (!market.length) return { kind: 'quiet', latest, earlier };
  if (hasOpenSignal(db, pool)) return { kind: 'open', latest };
  const token = poolRow(db, pool)?.base_token;
  // Token facts that can't be fetched right now count as no token signs, not a failed cycle.
  const info = token ? await tokenInfo(client, db, cfg, token, now, ctx.rpc).catch(() => null) : null;
  const fired = info ? [...market, ...tokenRules(info, cfg.rules)] : market;
  if (fired.length < cfg.rules.min_rules_for_candidate) return { kind: 'weak', latest, fired: fired.map((f) => f.rule) };
  return { kind: 'candidate', pool, token, name: poolRow(db, pool)?.name ?? null, latest, earlier, info, rules: fired };
}

// Where the pools of one cycle dropped out, and which danger signs fired on the ones that got
// that far, so a cycle with no warnings can be told apart from a cycle that saw nothing.
export function funnel(results) {
  const kinds = {};
  const fired = {};
  for (const r of results) {
    kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
    for (const rule of r.fired ?? r.rules?.map((f) => f.rule) ?? []) fired[rule] = (fired[rule] ?? 0) + 1;
  }
  return { kinds, fired };
}

export async function detect({ client, db, cfg, now, pools, review, rpc = null, random = Math.random }) {
  const ctx = { client, db, cfg, now, rpc };
  const results = [];
  for (const pool of pools) results.push({ pool, ...(await evaluatePool(ctx, pool)) });
  for (const r of results) {
    if (r.kind === 'stale') continue;
    markPoolHealth(db, r.pool, r.kind !== 'empty' && r.kind !== 'frozen', now);
  }
  const quiet = results.filter((r) => r.kind === 'quiet' && !hasOpenSignal(db, r.pool));
  const created = [];
  const vetoMs = (cfg.ai?.veto_hours ?? 6) * HOUR_MS;
  let vetoed = 0;
  for (const c of results.filter((r) => r.kind === 'candidate')) {
    // A pool the reviewer declined recently is not sent again on every 15-minute cycle.
    if (review && recentVeto(db, c.pool, now - vetoMs)) continue;
    const verdict = review ? await review(c) : { warn: true, reason: null, reviewer: 'rules' };
    if (review) saveReview(db, { pool: c.pool, ts: now, ...verdict, facts: candidateFacts(c) });
    if (!verdict.warn) {
      vetoed++;
      // The AI's "no" is sealed and graded too, once per pool while it is open.
      if (verdict.reviewer?.startsWith('ai:') && !hasOpenDecline(db, c.pool)) {
        const declinedId = insertSignal(db, {
          pool: c.pool, token: c.token, detectedAt: now, rules: c.rules, declined: true,
          signs: signStates(c.latest, c.earlier, c.info, cfg.rules),
          reason: verdict.reason, reviewer: verdict.reviewer, rulesVersion: cfg.rules.version, ...baseline(c.latest),
        });
        recordSignal(db, declinedId, now);
      }
      continue;
    }
    const id = insertSignal(db, {
      pool: c.pool, token: c.token, detectedAt: now, rules: c.rules, signs: signStates(c.latest, c.earlier, c.info, cfg.rules),
      reason: verdict.reason, reviewer: verdict.reviewer, rulesVersion: cfg.rules.version, ...baseline(c.latest),
    });
    created.push(id);
    recordSignal(db, id, now);
    const control = pickControl(quiet.filter((q) => !hasOpenSignal(db, q.pool)), c.latest, cfg.grading.control_match_bands, random);
    if (control) {
      // The random pool's signs are read the same way, so a collapse we missed shows which signs it had.
      const controlToken = poolRow(db, control.pool)?.base_token;
      const controlInfo = controlToken ? await tokenInfo(client, db, cfg, controlToken, now, rpc).catch(() => null) : null;
      const controlId = insertSignal(db, {
        pool: control.pool, token: controlToken, isControl: true, pairedWith: id,
        detectedAt: now, rules: [], signs: signStates(control.latest, control.earlier, controlInfo, cfg.rules), reviewer: 'control', rulesVersion: cfg.rules.version, ...baseline(control.latest),
      });
      recordSignal(db, controlId, now);
    }
  }
  // Pools inside the universe this cycle, for the experiment on young pools.
  const eligible = results.filter((r) => r.latest && ['quiet', 'weak', 'open', 'candidate'].includes(r.kind)).map((r) => ({ pool: r.pool, latest: r.latest }));
  return { evaluated: results.length, signals: created.length, vetoed, funnel: funnel(results), eligible };
}
