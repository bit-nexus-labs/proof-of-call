// Replay: run the current rules over the agent's own stored snapshots, after the fact.
//
// This is NOT the sealed record. Nothing here was published in advance, so it can be tuned to
// look good; it exists only to check whether the danger signs tell us anything at all, on far
// more pairs than the live record has yet. It never writes to the database.

import { marketRules, tokenRules } from './rules.js';
import { firstBreach } from './grader.js';
import { isLarge, pickControl } from './detector.js';

const HOUR = 3600e3;
const COLS = 'ts, liquidity_usd, price_usd, fdv_usd, volume_h24, buys_h6, sells_h6';

// A small seeded generator, so the same data always draws the same control pools.
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The last snapshot at or before ts, by binary search over a pool's sorted snapshots.
function atOrBefore(snaps, ts) {
  let lo = 0;
  let hi = snaps.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (snaps[mid].ts <= ts) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

function frozen(snaps, i, t, hours) {
  if (!hours) return false;
  const key = (x) => `${x.liquidity_usd}|${x.price_usd}|${x.volume_h24}`;
  const window = [];
  for (let j = i; j >= 0 && snaps[j].ts >= t - hours * HOUR; j--) window.push(snaps[j]);
  return window.length >= 4 && window.every((x) => key(x) === key(window[0]));
}

const rate = (hits, n) => (n ? Number((hits / n).toFixed(3)) : null);

function tally() {
  return { pairs: 0, warned: { hits: 0, faded: 0 }, control: { hits: 0, faded: 0 } };
}

function finish(t) {
  return {
    pairs: t.pairs,
    warnedCameTrue: t.warned.hits,
    controlCameTrue: t.control.hits,
    warnedRate: rate(t.warned.hits, t.pairs),
    controlRate: rate(t.control.hits, t.pairs),
    warnedFaded: t.warned.faded,
    controlFaded: t.control.faded,
  };
}

export function replay(db, cfg, { stepHours = 1, horizonHours = 24, freshMinutes = 20, seed = 7 } = {}) {
  const r = cfg.rules;
  const g = cfg.grading;
  const random = seeded(seed);
  const pools = db.prepare('SELECT address, base_token FROM pools').all();
  const tokenInfo = new Map(db.prepare('SELECT token, json FROM token_info').all().map((x) => [x.token, JSON.parse(x.json)]));
  const series = new Map();
  for (const p of pools) {
    const snaps = db.prepare(`SELECT ${COLS} FROM snapshots WHERE pool = ? ORDER BY ts`).all(p.address);
    if (snaps.length >= 2) series.set(p.address, { token: p.base_token, snaps });
  }
  let first = Infinity;
  let last = -Infinity;
  for (const { snaps } of series.values()) {
    first = Math.min(first, snaps[0].ts);
    last = Math.max(last, snaps[snaps.length - 1].ts);
  }
  const start = Math.ceil((first + r.lookback_hours * HOUR) / HOUR) * HOUR;
  const end = last - horizonHours * HOUR;

  const groups = { live: tally(), R1: tally(), R2: tally(), 'R1+R2': tally() };
  const base = { poolHours: 0, cameTrue: 0 };
  // The same figures split by how much money was in the warned pool, to see where the signs work.
  const bands = [[10e3, 50e3], [50e3, 250e3], [250e3, 1e6]];
  const bandName = ([lo, hi]) => `$${lo / 1e3}k-${hi / 1e3}k`;
  const LARGE = 'large (over $1M or valued over $20M, skipped by the live agent)';
  const byBand = Object.fromEntries([...bands.map(bandName), LARGE].map((b) => [b, { anySign: tally(), live: tally(), base: { poolHours: 0, cameTrue: 0 } }]));
  const bandOf = (snap) => (isLarge(snap, r) ? LARGE : (() => { const b = bands.find(([lo, hi]) => snap.liquidity_usd >= lo && snap.liquidity_usd < hi); return b && bandName(b); })());
  const blockedUntil = new Map();
  let checkpoints = 0;

  for (let t = start; t <= end; t += stepHours * HOUR) {
    checkpoints++;
    const quiet = [];
    const fired = [];
    for (const [pool, { token, snaps }] of series) {
      const i = atOrBefore(snaps, t);
      if (i < 0 || t - snaps[i].ts > freshMinutes * 60e3) continue;
      const latest = snaps[i];
      if (!(latest.liquidity_usd >= (r.min_liquidity_at_warning_usd ?? 0))) continue;
      if (frozen(snaps, i, t, r.frozen_hours ?? 0)) continue;
      const large = isLarge(latest, r);
      const future = snaps.filter((s) => s.ts > t && s.ts <= t + horizonHours * HOUR);
      // Only pools still being watched near the end of the window can be graded.
      if (!future.length || future[future.length - 1].ts < t + (horizonHours - 4) * HOUR) continue;
      const ref = { base_liquidity: latest.liquidity_usd, base_price: latest.price_usd, base_volume24: latest.volume_h24 };
      const outcome = {
        cameTrue: Boolean(firstBreach(ref, future, g, { countVolume: false })),
        faded: future.some((s) => ref.base_volume24 > 0 && s.volume_h24 !== null && s.volume_h24 <= ref.base_volume24 * g.volume_floor_ratio),
      };
      if (!large) { base.poolHours++; if (outcome.cameTrue) base.cameTrue++; }
      const band = bandOf(latest);
      if (band) { const bb = byBand[band].base; bb.poolHours++; if (outcome.cameTrue) bb.cameTrue++; }
      const j = atOrBefore(snaps, t - r.lookback_hours * HOUR);
      const market = marketRules(latest, j >= 0 ? snaps[j] : null, r);
      const entry = { pool, latest, outcome, large };
      if (!market.length) { quiet.push(entry); continue; }
      if ((blockedUntil.get(pool) ?? 0) > t) continue;
      const info = tokenInfo.get(token);
      const all = info ? [...market, ...tokenRules(info, r)] : market;
      fired.push({ ...entry, market: market.map((m) => m.rule).sort().join('+'), live: all.length >= r.min_rules_for_candidate });
    }
    for (const w of fired) {
      blockedUntil.set(w.pool, t + horizonHours * HOUR);
      const control = pickControl(quiet.filter((q) => q.large === w.large), w.latest, g.control_match_bands, random);
      if (!control) continue;
      // Large pools are compared only with large quiet pools, and only in their own group.
      const band = bandOf(w.latest);
      const targets = w.large ? [] : [groups[w.market], w.live && groups.live];
      if (band) targets.push(byBand[band].anySign, w.live && byBand[band].live);
      for (const tl of targets) {
        if (!tl) continue;
        tl.pairs++;
        if (w.outcome.cameTrue) tl.warned.hits++;
        if (w.outcome.faded) tl.warned.faded++;
        if (control.outcome.cameTrue) tl.control.hits++;
        if (control.outcome.faded) tl.control.faded++;
      }
    }
  }

  return {
    note: 'Replay of the current rules over stored snapshots, after the fact. Not sealed, not part of the score.',
    rulesVersion: r.version ?? null,
    from: start,
    to: end,
    checkpoints,
    stepHours,
    horizonHours,
    pools: series.size,
    tokenInfoKnown: tokenInfo.size,
    baseRate: { poolHours: base.poolHours, cameTrue: base.cameTrue, rate: rate(base.cameTrue, base.poolHours) },
    groups: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, finish(v)])),
    byPoolSize: Object.fromEntries(Object.entries(byBand).map(([k, v]) => [k, {
      baseRate: { poolHours: v.base.poolHours, cameTrue: v.base.cameTrue, rate: rate(v.base.cameTrue, v.base.poolHours) },
      anySign: finish(v.anySign),
      live: finish(v.live),
    }])),
  };
}
