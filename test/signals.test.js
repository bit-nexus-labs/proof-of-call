import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, upsertPool, insertSnapshot, saveTokenInfo } from '../src/db.js';
import { marketRules, tokenRules } from '../src/rules.js';
import { detect } from '../src/detector.js';
import { gradeSignal, gradeAll, accuracy } from '../src/grader.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const info = JSON.parse(readFileSync(new URL('./fixtures/token_info.json', import.meta.url), 'utf8')).data.attributes;
const H = 60 * 60 * 1000;

function snap(pool, ts, o = {}) {
  return {
    pool, ts, liquidityUsd: o.liq ?? 100000, priceUsd: o.price ?? 1, fdvUsd: null,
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
  const fired = tokenRules(info, cfg.rules).map((x) => x.rule);
  assert.deepEqual(fired, ['R3', 'R4']);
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
