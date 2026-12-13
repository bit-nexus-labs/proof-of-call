import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, hasOpenSignal } from '../src/db.js';
import { youngStates, detectYoung } from '../src/young.js';
import { accuracy } from '../src/grader.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
const H = 3600e3;
const x = cfg.experiments.find((e) => e.young_hours != null);

test('the two young-pool signs', () => {
  const s = (l, p) => ({ liquidity_usd: l, price_usd: p });
  assert.deepEqual(youngStates(s(60, 1), s(100, 1), x).map((y) => y.state), ['yes', 'no'], 'money leaving, price holding');
  assert.deepEqual(youngStates(s(60, 0.5), s(100, 1), x).map((y) => y.state), ['no', 'yes'], 'both falling: crash under way');
  assert.deepEqual(youngStates(s(95, 1), s(100, 1), x).map((y) => y.state), ['no', 'no']);
  assert.equal(youngStates(s(95, 1), null, x), null);
});

function seed(db, now) {
  const pool = db.prepare("INSERT INTO pools (address, name, base_token, first_seen_at, last_seen_at) VALUES (?, ?, ?, 0, 0)");
  const snap = db.prepare('INSERT INTO snapshots (pool, ts, liquidity_usd, price_usd, fdv_usd, volume_h24) VALUES (?, ?, ?, ?, ?, ?)');
  // A young pool draining, a young calm pool, and an old pool that also drained (not young).
  pool.run('young-bad', 'BAD / SOL', 't1'); snap.run('young-bad', now - 2 * H, 80000, 1, 1e6, 1000); snap.run('young-bad', now - H, 80000, 1, 1e6, 1000); snap.run('young-bad', now, 40000, 1, 1e6, 1000);
  pool.run('young-calm', 'CALM / SOL', 't2'); snap.run('young-calm', now - H, 50000, 1, 1e6, 1000); snap.run('young-calm', now, 50000, 1, 1e6, 1000);
  pool.run('old-bad', 'OLD / SOL', 't3'); snap.run('old-bad', now - 7 * H, 80000, 1, 1e6, 1000); snap.run('old-bad', now - H, 80000, 1, 1e6, 1000); snap.run('old-bad', now, 40000, 1, 1e6, 1000);
  return ['young-bad', 'young-calm', 'old-bad'].map((p) => ({ pool: p, latest: db.prepare('SELECT * FROM snapshots WHERE pool = ? AND ts = ?').get(p, now) }));
}

test('young pools get warned and paired, old ones are left to the main rules', () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  const eligible = seed(db, now);
  const r = detectYoung({ db, cfg, now, eligible, random: () => 0 });
  assert.equal(r.signals, 1);
  const rows = db.prepare('SELECT pool, is_control, rules_version, rules_json FROM signals ORDER BY id').all();
  assert.deepEqual(rows.map((s) => [s.pool, s.is_control, s.rules_version]), [['young-bad', 0, 'x1'], ['young-calm', 1, 'x1']]);
  assert.equal(JSON.parse(rows[0].rules_json)[0].rule, 'Y1');
  const sealed = db.prepare("SELECT id FROM events WHERE kind = 'rules'").all();
  assert.equal(sealed.length, 1, 'the rules are sealed before the first warning');
  assert.ok(sealed[0].id < db.prepare("SELECT MIN(id) AS id FROM events WHERE kind = 'signal'").get().id);
  assert.equal(hasOpenSignal(db, 'young-bad', 'x1'), true);
  assert.equal(hasOpenSignal(db, 'young-bad', 'x2'), false, 'experiments never block each other');
  assert.equal(hasOpenSignal(db, 'young-bad'), false, 'the experiment never blocks the main rules');
  assert.equal(detectYoung({ db, cfg, now, eligible, random: () => 0 }).signals, 0, 'no second warning while one is open');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'rules'").get().n, 1, 'rules sealed once');
  assert.equal(accuracy(db, 0, 'v2').warnings.total, 0, 'not in the main score');
  assert.equal(accuracy(db, 0, 'x1').warnings.total, 1, 'in its own score');
});
