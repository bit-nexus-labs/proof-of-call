// Misses: every pool in the agent's own universe that collapsed, warned about or not, and which
// signs showed in the day before it went. After the fact, over stored snapshots; not sealed, not
// part of the score. It never writes to the database.

import { marketRules } from './rules.js';
import { isLarge } from './detector.js';

const HOUR = 3600e3;
const COLS = 'ts, liquidity_usd, price_usd, fdv_usd, volume_h24, buys_h6, sells_h6';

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

const change = (a, b) => (b > 0 && a != null ? (a - b) / b : null);

// A crash already under way: money and price both down a lot over the lookback. Not a live rule;
// tested here only, as an idea for a later version.
export function crashUnderWay(latest, earlier, drop = 0.3) {
  const liq = change(latest?.liquidity_usd, earlier?.liquidity_usd);
  const price = change(latest?.price_usd, earlier?.price_usd);
  return liq !== null && price !== null && liq <= -drop && price <= -drop;
}

function eligible(s, r) {
  return s.liquidity_usd >= (r.min_liquidity_at_warning_usd ?? 0) && !isLarge(s, r);
}

// The first moment the pool lost half its money, or 70% of its price, compared with a moment in
// the agent's universe within the previous horizon. Returns { at, from } indexes or null.
export function firstCollapse(snaps, r, g, horizonHours = 24) {
  let best = null;
  for (let i = 0; i < snaps.length; i++) {
    const s = snaps[i];
    if (!eligible(s, r)) continue;
    if (best && s.ts >= snaps[best.at].ts) break;
    for (let k = i + 1; k < snaps.length && snaps[k].ts <= s.ts + horizonHours * HOUR; k++) {
      const f = snaps[k];
      const hit = (f.liquidity_usd != null && f.liquidity_usd <= s.liquidity_usd * (1 - g.liquidity_drop))
        || (f.price_usd != null && f.price_usd <= s.price_usd * (1 - g.price_drop));
      // A collapse must still be there at the next snapshot; a single odd reading is not one.
      const next = snaps[k + 1];
      const stays = next && next.ts <= f.ts + 2 * HOUR
        && ((next.liquidity_usd <= s.liquidity_usd * (1 - g.liquidity_drop)) || (next.price_usd <= s.price_usd * (1 - g.price_drop)));
      if (hit && stays) {
        if (!best || f.ts < snaps[best.at].ts) best = { at: k, from: i };
        break;
      }
    }
  }
  return best;
}

export function misses(db, cfg, { horizonHours = 24, freshMinutes = 20, limit = 60 } = {}) {
  const r = cfg.rules;
  const g = cfg.grading;
  const pools = db.prepare('SELECT address, name, base_token FROM pools').all();
  const inRecord = new Map();
  for (const x of db.prepare('SELECT id, pool, is_control, declined, detected_at, rules_version FROM signals ORDER BY id').all()) {
    if (!inRecord.has(x.pool)) inRecord.set(x.pool, []);
    inRecord.get(x.pool).push(x);
  }
  const rows = [];
  // Every hourly moment of every pool, to see how often each sign is followed by a collapse.
  const after = { base: [0, 0], R1: [0, 0], R2: [0, 0], 'R1 or R2': [0, 0], crash: [0, 0] };
  for (const p of pools) {
    // A reading of exactly zero money or price is a gap in the data (it shows up even while the
    // price rises), not a collapse; such readings are left out.
    const snaps = db.prepare(`SELECT ${COLS} FROM snapshots WHERE pool = ? ORDER BY ts`).all(p.address)
      .filter((s) => s.liquidity_usd > 0 && s.price_usd > 0);
    if (snaps.length < 4) continue;
    let lastHour = -1;
    for (let i = 0; i < snaps.length; i++) {
      const s = snaps[i];
      const hour = Math.floor(s.ts / HOUR);
      if (hour === lastHour || !eligible(s, r)) continue;
      lastHour = hour;
      const end = atOrBefore(snaps, s.ts + horizonHours * HOUR);
      if (end <= i || snaps[end].ts < s.ts + (horizonHours - 4) * HOUR) continue;
      const future = snaps.slice(i + 1, end + 1);
      const low = (f) => f.liquidity_usd <= s.liquidity_usd * (1 - g.liquidity_drop) || f.price_usd <= s.price_usd * (1 - g.price_drop);
      const hit = future.some((f, k) => low(f) && future[k + 1] && low(future[k + 1]));
      const j = atOrBefore(snaps, s.ts - r.lookback_hours * HOUR);
      const earlier = j >= 0 ? snaps[j] : null;
      const fired = new Set(marketRules(s, earlier, r).map((m) => m.rule));
      const add = (k) => { after[k][0]++; if (hit) after[k][1]++; };
      add('base');
      if (fired.has('R1')) add('R1');
      if (fired.has('R2')) add('R2');
      if (fired.size) add('R1 or R2');
      if (crashUnderWay(s, earlier)) add('crash');
    }

    const c = firstCollapse(snaps, r, g, horizonHours);
    if (!c) continue;
    const at = snaps[c.at];
    // The money in the pool before it went: the most it had in the day before, inside the universe.
    let peak = snaps[c.from];
    const signs = { R1: null, R2: null, crash: null };
    let watchedHours = 0;
    for (let i = c.from; i < c.at; i++) {
      const s = snaps[i];
      if (s.ts < at.ts - horizonHours * HOUR) continue;
      if (eligible(s, r) && s.liquidity_usd > peak.liquidity_usd) peak = s;
      const j = atOrBefore(snaps, s.ts - r.lookback_hours * HOUR);
      const earlier = j >= 0 ? snaps[j] : null;
      for (const m of marketRules(s, earlier, r)) if (signs[m.rule] === null) signs[m.rule] = s.ts;
      if (signs.crash === null && crashUnderWay(s, earlier)) signs.crash = s.ts;
    }
    watchedHours = (at.ts - snaps[c.from].ts) / HOUR;
    const gapBefore = c.at > 0 ? (at.ts - snaps[c.at - 1].ts) / 60e3 : null;
    const lead = (t) => (t === null ? null : Number(((at.ts - t) / HOUR).toFixed(1)));
    const rec = (inRecord.get(p.address) ?? []).filter((x) => x.detected_at <= at.ts && x.detected_at >= at.ts - 7 * 24 * HOUR);
    rows.push({
      pool: p.address,
      name: p.name,
      collapsedAt: at.ts,
      moneyBefore: Math.round(peak.liquidity_usd),
      moneyAfter: Math.round(at.liquidity_usd ?? 0),
      priceChange: Number((change(at.price_usd, peak.price_usd) ?? 0).toFixed(3)),
      watchedHoursBefore: Number(watchedHours.toFixed(1)),
      minutesSincePreviousSnapshot: gapBefore === null ? null : Math.round(gapBefore),
      hoursOfWarning: { R1: lead(signs.R1), R2: lead(signs.R2), crashUnderWay: lead(signs.crash) },
      inOurRecord: rec.map((x) => ({ id: x.id, as: x.is_control ? 'random pool' : x.declined ? 'AI said no' : 'warning', rulesVersion: x.rules_version ?? 'v1' })),
    });
  }
  rows.sort((a, b) => b.collapsedAt - a.collapsedAt);
  const n = rows.length;
  // The signs compare with 6 hours earlier, so only pools watched that long before the collapse
  // could have shown them at all.
  const judgeable = rows.filter((x) => x.watchedHoursBefore >= r.lookback_hours);
  const countIn = (list, f) => list.filter(f).length;
  const count = (f) => countIn(rows, f);
  const signCounts = (list) => ({
    R1: countIn(list, (x) => x.hoursOfWarning.R1 !== null),
    R2: countIn(list, (x) => x.hoursOfWarning.R2 !== null),
    'R1 or R2': countIn(list, (x) => x.hoursOfWarning.R1 !== null || x.hoursOfWarning.R2 !== null),
    crashUnderWay: countIn(list, (x) => x.hoursOfWarning.crashUnderWay !== null),
    none: countIn(list, (x) => x.hoursOfWarning.R1 === null && x.hoursOfWarning.R2 === null && x.hoursOfWarning.crashUnderWay === null),
  });
  const watched = rows.filter((x) => x.minutesSincePreviousSnapshot !== null && x.minutesSincePreviousSnapshot <= freshMinutes);
  const rate = ([total, hits]) => ({ moments: total, collapsedWithin24h: hits, rate: total ? Number((hits / total).toFixed(3)) : null });
  return {
    note: 'After the fact, over stored snapshots. Not sealed, not part of the score.',
    collapses: n,
    seenAsItHappened: watched.length,
    hadSignBefore: signCounts(rows),
    watchedAtLeast6hBefore: judgeable.length,
    hadSignBeforeAmongWatched6h: signCounts(judgeable),
    inOurRecordAmongWatched6h: {
      asWarning: countIn(judgeable, (x) => x.inOurRecord.some((y) => y.as === 'warning')),
      asRandomPool: countIn(judgeable, (x) => x.inOurRecord.some((y) => y.as === 'random pool')),
      notAtAll: countIn(judgeable, (x) => !x.inOurRecord.length),
    },
    inOurRecord: {
      asWarning: count((x) => x.inOurRecord.some((y) => y.as === 'warning')),
      asRandomPool: count((x) => x.inOurRecord.some((y) => y.as === 'random pool')),
      asAiNo: count((x) => x.inOurRecord.some((y) => y.as === 'AI said no')),
      notAtAll: count((x) => !x.inOurRecord.length),
    },
    howOftenASignIsFollowedByACollapse: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, rate(v)])),
    latestWatched6h: judgeable.slice(0, limit),
  };
}

// Which look-back suits the liquidity sign best: R1 (money down, price holding) worked out with
// several windows over the same hourly moments, each against the base rate of those moments, split
// by pool age and by exchange. After the fact; meant to choose one window to seal and test live.
export function windows(db, cfg, { hours = [1, 2, 3, 6], horizonHours = 24 } = {}) {
  const r = cfg.rules;
  const g = cfg.grading;
  const pools = db.prepare('SELECT address, dex FROM pools').all();
  const blank = () => ({ moments: 0, collapsed: 0, fired: 0, firedCollapsed: 0 });
  const out = {};
  for (const w of hours) out[`${w}h`] = { all: blank(), young: blank(), older: blank() };
  const byDex = {};
  for (const p of pools) {
    const snaps = db.prepare(`SELECT ${COLS} FROM snapshots WHERE pool = ? ORDER BY ts`).all(p.address)
      .filter((s) => s.liquidity_usd > 0 && s.price_usd > 0);
    if (snaps.length < 4) continue;
    const first = snaps[0].ts;
    let lastHour = -1;
    for (let i = 0; i < snaps.length; i++) {
      const s = snaps[i];
      const hour = Math.floor(s.ts / HOUR);
      if (hour === lastHour || !eligible(s, r)) continue;
      lastHour = hour;
      const end = atOrBefore(snaps, s.ts + horizonHours * HOUR);
      if (end <= i || snaps[end].ts < s.ts + (horizonHours - 4) * HOUR) continue;
      const future = snaps.slice(i + 1, end + 1);
      const low = (f) => f.liquidity_usd <= s.liquidity_usd * (1 - g.liquidity_drop) || f.price_usd <= s.price_usd * (1 - g.price_drop);
      const hit = future.some((f, k) => low(f) && future[k + 1] && low(future[k + 1]));
      const dex = p.dex ?? 'unknown';
      byDex[dex] ??= { moments: 0, collapsed: 0 };
      byDex[dex].moments++;
      if (hit) byDex[dex].collapsed++;
      const age = s.ts - first < r.lookback_hours * HOUR ? 'young' : 'older';
      for (const w of hours) {
        const j = atOrBefore(snaps, s.ts - w * HOUR);
        if (j < 0 || snaps[j].ts < s.ts - (w + 0.5) * HOUR) continue;
        const liq = change(s.liquidity_usd, snaps[j].liquidity_usd);
        const price = change(s.price_usd, snaps[j].price_usd);
        const fired = liq !== null && price !== null && liq <= -r.liquidity_drop && price > -r.max_price_drop_while_draining;
        for (const bucket of [out[`${w}h`].all, out[`${w}h`][age]]) {
          bucket.moments++;
          if (hit) bucket.collapsed++;
          if (fired) { bucket.fired++; if (hit) bucket.firedCollapsed++; }
        }
      }
    }
  }
  const rate = (a, b) => (b ? Number((a / b).toFixed(3)) : null);
  const shape = (b) => ({ ...b, baseRate: rate(b.collapsed, b.moments), rateAfterSign: rate(b.firedCollapsed, b.fired),
    lift: b.fired && b.collapsed ? Number(((b.firedCollapsed / b.fired) / (b.collapsed / b.moments)).toFixed(2)) : null });
  return {
    note: 'After the fact, over stored snapshots; hourly moments of the same pool overlap. Not sealed, not part of the score.',
    sign: 'R1: money down 30% or more while the price fell less than 30%, over the window',
    windows: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { all: shape(v.all), young: shape(v.young), older: shape(v.older) }])),
    collapseRateByExchange: Object.fromEntries(Object.entries(byDex).sort((a, b) => b[1].moments - a[1].moments)
      .map(([k, v]) => [k, { ...v, rate: rate(v.collapsed, v.moments) }])),
  };
}
