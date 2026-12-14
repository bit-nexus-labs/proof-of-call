import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, insertSignal } from '../src/db.js';
import { listSignals } from '../src/queries.js';

test('declined candidates are listed only when asked for', () => {
  const db = openDb(':memory:');
  insertSignal(db, { pool: 'A', token: 'TA', detectedAt: 1, rules: [], reason: 'warn', reviewer: 'ai:x', rulesVersion: 'v2', baseLiquidity: 20000, basePrice: 1, baseVolume24: 1 });
  insertSignal(db, { pool: 'B', token: 'TB', detectedAt: 2, rules: [], declined: true, reason: 'no', reviewer: 'ai:x', rulesVersion: 'v2', baseLiquidity: 20000, basePrice: 1, baseVolume24: 1 });
  assert.deepEqual(listSignals(db, { rulesVersion: 'v2' }).map((s) => s.pool), ['A']);
  assert.deepEqual(listSignals(db, { rulesVersion: 'v2', declined: true }).map((s) => s.pool), ['B']);
});
