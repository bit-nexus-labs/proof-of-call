import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, upsertPool, insertSnapshot } from '../src/db.js';
import { replay } from '../src/replay.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
const H = 3600e3;
const snap = (pool, ts, o = {}) => ({ pool, ts, liquidityUsd: o.liq ?? 60000, priceUsd: o.price ?? 1, fdvUsd: 2e6,
  volumeH1: null, volumeH6: null, volumeH24: 50000, buysH1: null, sellsH1: null, buysH6: o.buys ?? 40, sellsH6: o.sells ?? 40, buyersH6: null, sellersH6: null });

test('replay pairs a pool with danger signs against a quiet pool of similar size and grades both', () => {
  const db = openDb(':memory:');
  for (const p of ['bad', 'calm']) upsertPool(db, { address: p, name: p, baseToken: `t_${p}`, dex: 'x', createdAt: null }, 'trending', 0);
  for (let h = 0; h <= 40; h++) {
    const ts = h * H;
    // From hour 8 the bad pool drains while its price holds, then loses most of its money.
    const liq = h < 8 ? 60000 : h < 14 ? 30000 : 9000;
    insertSnapshot(db, snap('bad', ts, { liq, price: 0.95, buys: 10, sells: 40 }));
    insertSnapshot(db, snap('calm', ts, { liq: 61000 + h }));
  }
  const r = replay(db, cfg);
  assert.ok(r.groups['R1+R2'].pairs + r.groups.R1.pairs + r.groups.R2.pairs >= 1);
  const all = Object.values(r.groups).reduce((n, g) => n + g.warnedCameTrue, 0);
  assert.ok(all >= 1, 'the draining pool counts as coming true');
  assert.equal(Object.values(r.groups).reduce((n, g) => n + g.controlCameTrue, 0), 0);
  assert.match(r.note, /Not sealed/);
});
