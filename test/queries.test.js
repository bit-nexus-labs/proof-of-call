import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, upsertPool, insertSnapshot, saveTokenInfo, saveBatch, pendingEvents } from '../src/db.js';
import { detect } from '../src/detector.js';
import { listSignals, signalDetail, openWarningsByToken } from '../src/queries.js';
import { proofFor } from '../src/anchor.js';
import { merkleRoot } from '../src/merkle.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const H = 60 * 60 * 1000;
const snap = (pool, ts, o = {}) => ({
  pool, ts, liquidityUsd: o.liq ?? 100000, priceUsd: o.price ?? 1, fdvUsd: null, volumeH1: null, volumeH6: null,
  volumeH24: 50000, buysH1: null, sellsH1: null, buysH6: o.buys ?? 50, sellsH6: o.sells ?? 50, buyersH6: null, sellersH6: null,
});

test('pages get warnings with their control pool, chart series and a working proof', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  for (const p of ['bad', 'calm']) {
    upsertPool(db, { address: p, name: `${p.toUpperCase()} / SOL`, baseToken: `tok_${p}`, dex: 'x', createdAt: null }, 'trending', now - 7 * H);
    insertSnapshot(db, snap(p, now - 6 * H));
  }
  insertSnapshot(db, snap('bad', now, { liq: 60000, price: 0.95, buys: 20, sells: 60 }));
  insertSnapshot(db, snap('calm', now));
  saveTokenInfo(db, 'tok_bad', {}, now);
  await detect({ client: null, db, cfg, now, pools: ['bad', 'calm'], random: () => 0 });

  const list = listSignals(db);
  assert.equal(list.length, 1);
  assert.equal(list[0].pool_name, 'BAD / SOL');
  assert.equal(list[0].control_name, 'CALM / SOL');
  assert.equal(list[0].rules[0].rule, 'R1');
  assert.equal(list[0].proof.signature ?? null, null, 'not anchored yet');

  const ev = pendingEvents(db);
  saveBatch(db, { createdAt: now, root: merkleRoot(ev.map((e) => e.leaf)), count: ev.length, memo: 'm', signature: 'sig1', cluster: 'devnet' }, ev.map((e) => e.id));
  const d = signalDetail(db, list[0].id);
  assert.equal(d.series.length, 2);
  assert.equal(d.pair.pool, 'calm');
  assert.equal(d.events[0].signature, 'sig1');
  assert.equal(proofFor(db, d.events[0].id).verified, true);
  assert.equal(listSignals(db)[0].proof.signature, 'sig1');
  assert.equal(openWarningsByToken(db, ['tok_bad', 'other']).length, 1);
  assert.equal(signalDetail(db, 999), null);
  assert.equal(listSignals(db, { minLiquidity: 1e9 }).length, 0, 'warnings on pools below the floor are left out');
});

test('sealed records keep their old shape when a field added later is empty', async () => {
  const { openDb: open, insertSignal } = await import('../src/db.js');
  const { recordSignal } = await import('../src/events.js');
  const db = open(':memory:');
  const base = { pool: 'p', token: 't', detectedAt: 1, rules: [], reviewer: 'rules', baseLiquidity: 1, basePrice: 1, baseVolume24: 1 };
  recordSignal(db, insertSignal(db, base), 1);
  recordSignal(db, insertSignal(db, { ...base, rulesVersion: 'v2' }), 1);
  const [a, b] = db.prepare('SELECT json FROM events ORDER BY id').all().map((r) => JSON.parse(r.json));
  assert.equal('rules_version' in a, false);
  assert.equal(b.rules_version, 'v2');
});

test('warnings sealed as v2.1 are listed and scored with the v2 family, older ones are not', async () => {
  const { insertSignal } = await import('../src/db.js');
  const { listSignals } = await import('../src/queries.js');
  const db = openDb(':memory:');
  const base = { pool: 'p', token: 't', detectedAt: 1, rules: [], reviewer: 'x', baseLiquidity: 50000, basePrice: 1, baseVolume24: 1, state: 'monitoring' };
  for (const v of ['v2', 'v2.1', 'v20', null]) insertSignal(db, { ...base, rulesVersion: v });
  assert.deepEqual(listSignals(db, { rulesVersion: 'v2' }).map((s) => s.rules_version).sort(), ['v2', 'v2.1']);
});
