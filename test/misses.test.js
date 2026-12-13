import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../src/db.js';
import { firstCollapse, crashUnderWay, misses } from '../src/misses.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
const H = 3600e3;
const snap = (ts, liq, price, extra = {}) => ({ ts, liquidity_usd: liq, price_usd: price, fdv_usd: 1e6, volume_h24: 1000, buys_h6: 10, sells_h6: 10, ...extra });

test('a collapse is found from a moment inside the universe', () => {
  const s = [snap(0, 50000, 1), snap(H, 48000, 1), snap(2 * H, 20000, 0.9), snap(3 * H, 19000, 0.9)];
  const c = firstCollapse(s, cfg.rules, cfg.grading);
  assert.deepEqual([c.from, c.at], [0, 2]);
  const blip = [snap(0, 50000, 1), snap(H, 20000, 1), snap(2 * H, 49000, 1), snap(3 * H, 50000, 1)];
  assert.equal(firstCollapse(blip, cfg.rules, cfg.grading), null, 'one odd reading is not a collapse');
  assert.equal(firstCollapse([snap(0, 5000, 1), snap(H, 1000, 0.1)], cfg.rules, cfg.grading), null, 'already empty: not in the universe');
});

test('a crash already under way needs money and price both falling', () => {
  assert.equal(crashUnderWay(snap(6 * H, 14852, 0.0000577), snap(0, 22844, 0.000131)), true);
  assert.equal(crashUnderWay(snap(6 * H, 14852, 1), snap(0, 22844, 1)), false, 'price holding is R1, not a crash');
});

test('misses lists a collapse the agent never warned about, with the signs before it', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO pools (address, name, base_token, first_seen_at, last_seen_at) VALUES ('p', 'X / SOL', 't', 0, 0)").run();
  const ins = db.prepare('INSERT INTO snapshots (pool, ts, liquidity_usd, price_usd, fdv_usd, volume_h24, buys_h6, sells_h6) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (let h = 0; h <= 30; h++) {
    const liq = h < 20 ? 50000 : h < 26 ? 50000 - (h - 19) * 6000 : 8000;
    ins.run('p', h * H, liq, h < 20 ? 1 : 0.5, 1e6, 1000, 10, 10);
  }
  const m = misses(db, cfg);
  assert.equal(m.collapses, 1);
  assert.equal(m.inOurRecord.notAtAll, 1);
  assert.equal(m.latestWatched6h[0].name, 'X / SOL');
  assert.ok(m.latestWatched6h[0].hoursOfWarning.crashUnderWay !== null, 'money and price falling together showed before the end');
});

test('the window check finds the drain with a short window and counts by exchange', async () => {
  const { windows } = await import('../src/misses.js');
  const db = openDb(':memory:');
  db.prepare("INSERT INTO pools (address, name, base_token, dex, first_seen_at, last_seen_at) VALUES ('p', 'X / SOL', 't', 'pumpswap', 0, 0)").run();
  const ins = db.prepare('INSERT INTO snapshots (pool, ts, liquidity_usd, price_usd, fdv_usd, volume_h24) VALUES (?, ?, ?, ?, ?, ?)');
  for (let q = 0; q <= 40 * 4; q++) {
    const h = q / 4;
    const liq = h < 20 ? 50000 : h < 21 ? 30000 : 10000;
    ins.run('p', h * H, liq, 1, 1e6, 1000);
  }
  const w = windows(db, cfg);
  assert.ok(w.windows['1h'].all.fired >= 1, 'a 30% drop within an hour shows on the 1-hour window');
  assert.ok(w.windows['1h'].all.firedCollapsed >= 1);
  assert.equal(w.collapseRateByExchange.pumpswap.moments > 0, true);
});
