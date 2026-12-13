import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, hasOpenSignal } from '../src/db.js';
import { detectR1Only } from '../src/r1only.js';
import { accuracy } from '../src/grader.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
const H = 3600e3;

test('the liquidity sign alone warns on pools watched for 6 hours, young ones are skipped', () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  const pool = db.prepare('INSERT INTO pools (address, name, base_token, first_seen_at, last_seen_at) VALUES (?, ?, ?, 0, 0)');
  const snap = db.prepare('INSERT INTO snapshots (pool, ts, liquidity_usd, price_usd, fdv_usd, volume_h24, buys_h6, sells_h6) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const add = (p, rows) => { pool.run(p, p, 't-' + p); for (const [ts, l, pr] of rows) snap.run(p, ts, l, pr, 1e6, 1000, 10, 50); };
  add('drain', [[now - 7 * H, 80000, 1], [now, 40000, 1]]);
  add('calm', [[now - 7 * H, 50000, 1], [now, 50000, 1]]);
  add('young', [[now - H, 80000, 1], [now, 40000, 1]]);
  const latest = (p) => db.prepare('SELECT * FROM snapshots WHERE pool = ? AND ts = ?').get(p, now);
  const eligible = ['drain', 'calm', 'young'].map((p) => ({ pool: p, latest: latest(p) }));
  const r = detectR1Only({ db, cfg, now, eligible, random: () => 0 });
  assert.deepEqual(r, { signals: 1, judged: 2 });
  const rows = db.prepare('SELECT pool, is_control, rules_version, rules_json FROM signals ORDER BY id').all();
  assert.deepEqual(rows.map((s) => [s.pool, s.is_control, s.rules_version]), [['drain', 0, 'x2'], ['calm', 1, 'x2']]);
  assert.deepEqual(JSON.parse(rows[0].rules_json).map((x) => x.rule), ['R1'], 'sell pressure is not used even though sells outnumber buys');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'rules'").get().n, 1);
  assert.equal(hasOpenSignal(db, 'drain', 'x2'), true);
  assert.equal(hasOpenSignal(db, 'drain'), false);
  assert.equal(accuracy(db, 0, 'x2').warnings.total, 1);
  assert.equal(accuracy(db, 0, 'v2').warnings.total, 0);
});
