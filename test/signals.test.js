import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, upsertPool, insertSnapshot, saveTokenInfo } from '../src/db.js';
import { marketRules, tokenRules } from '../src/rules.js';
import { detect, pickControl } from '../src/detector.js';
import { gradeSignal, gradeAll, accuracy } from '../src/grader.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const info = JSON.parse(readFileSync(new URL('./fixtures/token_info.json', import.meta.url), 'utf8')).data.attributes;
const H = 60 * 60 * 1000;

function snap(pool, ts, o = {}) {
  return {
    pool, ts, liquidityUsd: o.liq ?? 100000, priceUsd: o.price ?? 1, fdvUsd: o.fdv ?? null,
    volumeH1: null, volumeH6: null, volumeH24: o.vol ?? 50000,
    buysH1: null, sellsH1: null, buysH6: o.buys ?? 50, sellsH6: o.sells ?? 50, buyersH6: null, sellersH6: null,
  };
}

const row = (s) => ({
  liquidity_usd: s.liquidityUsd, price_usd: s.priceUsd, buys_h6: s.buysH6, sells_h6: s.sellsH6,
});

test('R1 fires when liquidity drains but price holds, not when price already crashed', () => {
  const r = cfg.rules;
  assert.equal(marketRules(row(snap('p', 0, { liq: 60000, price: 0.9 })), row(snap('p', 0)), r)[0].rule, 'R1');
  assert.equal(marketRules(row(snap('p', 0, { liq: 60000, price: 0.5 })), row(snap('p', 0)), r).length, 0);
});

test('R2 needs enough trades and a 2x sell skew', () => {
  const r = cfg.rules;
  assert.equal(marketRules(row(snap('p', 0, { buys: 20, sells: 45 })), null, r)[0].rule, 'R2');
  assert.equal(marketRules(row(snap('p', 0, { buys: 5, sells: 12 })), null, r).length, 0);
});

test('token rules read real token info (concentration and open authorities)', () => {
  assert.deepEqual(tokenRules(info, cfg.rules).map((x) => x.rule), ['R4'], 'no wallet share known: R3 is not judged');
  assert.deepEqual(tokenRules({ ...info, wallet_top10_pct: 61 }, cfg.rules).map((x) => x.rule), ['R3', 'R4']);
  assert.deepEqual(tokenRules({ ...info, wallet_top10_pct: 22 }, cfg.rules).map((x) => x.rule), ['R4'], 'the rest sits in pool accounts');
});

function seed(db, now) {
  for (const p of ['bad', 'calm1', 'calm2']) {
    upsertPool(db, { address: p, name: p, baseToken: `tok_${p}`, dex: 'x', createdAt: null }, 'trending', now - 7 * H);
    insertSnapshot(db, snap(p, now - 6 * H));
  }
  insertSnapshot(db, snap('bad', now, { liq: 60000, price: 0.95, buys: 20, sells: 60 }));
  insertSnapshot(db, snap('calm1', now));
  insertSnapshot(db, snap('calm2', now));
  saveTokenInfo(db, 'tok_bad', {}, now);
}

test('detector creates one warning and one paired control', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  seed(db, now);
  const r = await detect({ client: null, db, cfg, now, pools: ['bad', 'calm1', 'calm2'], random: () => 0 });
  assert.equal(r.signals, 1);
  const rows = db.prepare('SELECT pool, is_control, paired_with FROM signals ORDER BY id').all();
  assert.equal(rows[0].pool, 'bad');
  assert.equal(rows[1].is_control, 1);
  assert.equal(rows[1].paired_with, 1);
  const signs = db.prepare('SELECT signs_json FROM signals ORDER BY id').all().map((x) => JSON.parse(x.signs_json));
  assert.deepEqual(signs.map((x) => x.map((y) => y.rule)), [['R1', 'R2', 'R3', 'R4'], ['R1', 'R2', 'R3', 'R4']], 'both sides keep all four signs');
  assert.equal(signs[1].find((y) => y.rule === 'R4').state, 'unknown', 'no token facts without a client');
  const again = await detect({ client: null, db, cfg, now, pools: ['bad'], random: () => 0 });
  assert.equal(again.signals, 0, 'no duplicate warning while one is open');
});

test('grading: confirmed by liquidity, 24h and 7d outcomes, invalidated control', () => {
  const g = cfg.grading;
  const sig = { detected_at: 0, base_liquidity: 100000, base_price: 1, base_volume24: 50000, outcome_24h: null };
  const later = [{ ts: 30 * H, liquidity_usd: 40000, price_usd: 0.9, volume_h24: 40000 }];
  const at2d = gradeSignal(sig, later, g, 48 * H);
  assert.equal(at2d.state, 'confirmed');
  assert.equal(at2d.confirmedBy, 'liquidity');
  assert.equal(at2d.outcome24h, 'not_yet');
  const at8d = gradeSignal({ ...sig, outcome_24h: 'not_yet' }, later, g, 8 * 24 * H);
  assert.equal(at8d.outcome7d, 'confirmed');
  const calm = gradeSignal(sig, [{ ts: 30 * H, liquidity_usd: 95000, price_usd: 1, volume_h24: 45000 }], g, 8 * 24 * H);
  assert.equal(calm.state, 'invalidated');
});

test('accuracy keeps warnings and control apart', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  seed(db, now);
  await detect({ client: null, db, cfg, now, pools: ['bad', 'calm1', 'calm2'], random: () => 0 });
  insertSnapshot(db, snap('bad', now + 2 * H, { liq: 20000 }));
  gradeAll({ db, cfg, now: now + 3 * H });
  const a = accuracy(db);
  assert.equal(a.warnings.total, 1);
  assert.equal(a.warnings.confirmedSoFar, 1);
  assert.equal(a.control.total, 1);
  assert.equal(a.control.confirmedSoFar, 0);
});

test('an already empty pool gets no warning, cannot be a control, and old ones stay out of the score', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  const c2 = { ...cfg, rules: { ...cfg.rules, min_liquidity_at_warning_usd: 10000 } };
  for (const p of ['dead', 'calm1']) {
    upsertPool(db, { address: p, name: p, baseToken: `tok_${p}`, dex: 'x', createdAt: null }, 'trending', now - 7 * H);
    insertSnapshot(db, snap(p, now - 6 * H));
  }
  insertSnapshot(db, snap('dead', now, { liq: 0.006, price: 1, buys: 20, sells: 60 }));
  insertSnapshot(db, snap('calm1', now));
  saveTokenInfo(db, 'tok_dead', {}, now);
  const r = await detect({ client: null, db, cfg: c2, now, pools: ['dead', 'calm1'], random: () => 0 });
  assert.equal(r.signals, 0);
  // a warning recorded under the old rules is kept but not counted
  db.prepare(`INSERT INTO signals (pool, is_control, detected_at, rules_json, reviewer, base_liquidity, state, outcome_24h)
    VALUES ('dead', 0, ?, '[]', 'rules', 0.006, 'confirmed', 'confirmed')`).run(now);
  db.prepare(`INSERT INTO signals (pool, is_control, paired_with, detected_at, rules_json, reviewer, base_liquidity, state, outcome_24h)
    VALUES ('calm1', 1, 1, ?, '[]', 'control', 100000, 'monitoring', 'not_yet')`).run(now);
  const a = accuracy(db, 10000);
  assert.equal(a.warnings.total, 0);
  assert.equal(a.control.total, 0);
  assert.equal(a.excludedWarnings, 1);
});

test('a pool whose numbers have not moved for hours is skipped as frozen data', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  const c2 = { ...cfg, rules: { ...cfg.rules, frozen_hours: 2 } };
  upsertPool(db, { address: 'ice', name: 'ice', baseToken: 'tok_ice', dex: 'x', createdAt: null }, 'trending', now - 7 * H);
  insertSnapshot(db, snap('ice', now - 6 * H));
  for (let k = 8; k >= 0; k--) insertSnapshot(db, snap('ice', now - k * 0.25 * H, { liq: 60000, price: 0.95, buys: 20, sells: 60 }));
  saveTokenInfo(db, 'tok_ice', {}, now);
  const r = await detect({ client: null, db, cfg: c2, now, pools: ['ice'], random: () => 0 });
  assert.equal(r.signals, 0);
});

test('pools that stay empty stop being tracked, and come back when they are discovered again', async () => {
  const { trackedPools, markPoolHealth } = await import('../src/db.js');
  const db = openDb(':memory:');
  const now = 100 * H;
  upsertPool(db, { address: 'gone', name: 'gone', baseToken: 't', dex: 'x', createdAt: null }, 'new', now - 5 * H);
  upsertPool(db, { address: 'live', name: 'live', baseToken: 't2', dex: 'x', createdAt: null }, 'new', now - 5 * H);
  markPoolHealth(db, 'gone', false, now - 4 * H);
  markPoolHealth(db, 'gone', false, now - 1 * H);
  assert.deepEqual(trackedPools(db, 0, 10, now - 3 * H).sort(), ['live']);
  upsertPool(db, { address: 'gone', name: 'gone', baseToken: 't', dex: 'x', createdAt: null }, 'trending', now);
  assert.deepEqual(trackedPools(db, 0, 10, now - 3 * H).sort(), ['gone', 'live']);
});

test('a large token gets no warning and cannot be a control (long tail only)', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  for (const p of ['big', 'calm1']) {
    upsertPool(db, { address: p, name: p, baseToken: `tok_${p}`, dex: 'x', createdAt: null }, 'trending', now - 7 * H);
    insertSnapshot(db, snap(p, now - 6 * H));
  }
  insertSnapshot(db, snap('big', now, { liq: 60000, price: 0.95, buys: 20, sells: 60, fdv: 900e6 }));
  insertSnapshot(db, snap('calm1', now, { fdv: 900e6 }));
  saveTokenInfo(db, 'tok_big', {}, now);
  const r = await detect({ client: null, db, cfg, now, pools: ['big', 'calm1'], random: () => 0 });
  assert.equal(r.signals, 0);
});

test('the control is a pool of similar size, not just any pool', () => {
  const target = { liquidity_usd: 50000, fdv_usd: 2e6 };
  const pools = [
    { pool: 'tiny', latest: { liquidity_usd: 11000, fdv_usd: 0.1e6 } },
    { pool: 'near', latest: { liquidity_usd: 70000, fdv_usd: 3e6 } },
    { pool: 'huge', latest: { liquidity_usd: 900000, fdv_usd: 19e6 } },
  ];
  assert.equal(pickControl(pools, target, [2, 4], () => 0).pool, 'near');
  assert.equal(pickControl([pools[0], pools[2]], target, [2], () => 0).pool, 'huge', 'falls back to the closest one (x18 vs x20 on valuation)');
});

test('under v2 a fade in trading is recorded but is not a warning coming true', () => {
  const g = cfg.grading;
  const sig = { detected_at: 0, base_liquidity: 100000, base_price: 1, base_volume24: 50000, outcome_24h: null };
  const later = [{ ts: 30 * H, liquidity_usd: 95000, price_usd: 1, volume_h24: 1000 }];
  const v1 = gradeSignal(sig, later, g, 48 * H);
  assert.equal(v1.state, 'confirmed', 'first-rules warnings keep the grading they were sealed with');
  const v2 = gradeSignal({ ...sig, rules_version: 'v2' }, later, g, 48 * H);
  assert.equal(v2.state, 'monitoring');
  assert.equal(v2.fadedAt, 30 * H);
});

test('only warnings made under the current rules are scored', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  seed(db, now);
  await detect({ client: null, db, cfg, now, pools: ['bad', 'calm1', 'calm2'], random: () => 0 });
  db.prepare(`UPDATE signals SET rules_version = NULL`).run();
  const old = accuracy(db, 10000, 'v2');
  assert.equal(old.warnings.total, 0);
  assert.equal(old.excludedWarnings, 1);
  db.prepare(`UPDATE signals SET rules_version = 'v2'`).run();
  assert.equal(accuracy(db, 10000, 'v2').warnings.total, 1);
});

test('each cycle reports where pools dropped out and which signs fired', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  seed(db, now);
  const r = await detect({ client: null, db, cfg, now, pools: ['bad', 'calm1', 'calm2'], random: () => 0 });
  assert.equal(r.funnel.kinds.candidate, 1);
  assert.equal(r.funnel.kinds.quiet, 2);
  assert.ok(Object.keys(r.funnel.fired).length >= 2);
});

test('a top-10 share above 100% is treated as a data error, not a danger sign', async () => {
  const { holdersConcentrated } = await import('../src/rules.js');
  const r = cfg.rules;
  assert.equal(holdersConcentrated({ holders: { distribution_percentage: { top_10: '105.0' } } }, r), null);
  assert.equal(holdersConcentrated({ holders: { distribution_percentage: { top_10: '105.0' } }, wallet_top10_pct: 80 }, r), null);
  const fired = holdersConcentrated({ holders: { distribution_percentage: { top_10: '76.0' } }, wallet_top10_pct: 58.2 }, r);
  assert.deepEqual([fired.rule, fired.top10Pct, fired.allHoldersPct], ['R3', 58.2, 76]);
});

test('a candidate the AI turns down is sealed and graded, but is not a warning', async () => {
  const { listSignals } = await import('../src/queries.js');
  const { candidateFacts } = await import('../src/review.js');
  const db = openDb(':memory:');
  const now = 100 * H;
  seed(db, now);
  let seen;
  const review = async (c) => { seen = candidateFacts(c); return { warn: false, reason: 'Liquidity is steady.', reviewer: 'ai:m1' }; };
  const r = await detect({ client: null, db, cfg, now, pools: ['bad', 'calm1', 'calm2'], review, random: () => 0 });
  assert.equal(r.signals, 0);
  assert.equal(r.vetoed, 1);
  assert.ok(seen.liquidity_over_6h, 'the reviewer sees the 6-hour liquidity move');
  const rows = db.prepare('SELECT * FROM signals').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].declined, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1, 'the decline is sealed');
  assert.equal(listSignals(db).length, 0, 'it is not listed as a warning');
  const a = accuracy(db, 0, cfg.rules.version);
  assert.equal(a.warnings.total, 0);
  assert.equal(a.declinedByAi.total, 1);
  // A second cycle does not seal the same decline again while it is open.
  await detect({ client: null, db, cfg, now: now + 7 * H, pools: ['bad', 'calm1', 'calm2'], review, random: () => 0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM signals WHERE declined = 1').get().n, 1);
});

test('all four signs are kept as yes, no or not known', async () => {
  const { signStates } = await import('../src/rules.js');
  const r = cfg.rules;
  const crash = signStates(
    { liquidity_usd: 14852, price_usd: 0.0000577, buys_h6: 40, sells_h6: 120 },
    { liquidity_usd: 22844, price_usd: 0.000131 }, null, r);
  assert.deepEqual(crash.map((x) => x.state), ['no', 'yes', 'unknown', 'unknown'], 'price fell too far for R1; token signs not read');
  const known = signStates({ liquidity_usd: 100, price_usd: 1 }, null,
    { holders: { distribution_percentage: { top_10: '70' } }, wallet_top10_pct: 64, mint_authority: 'no', freeze_authority: 'no' }, r);
  assert.deepEqual(known.map((x) => x.state), ['unknown', 'unknown', 'yes', 'no']);
});
