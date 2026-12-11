import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, upsertPool, insertSnapshot, saveTokenInfo } from '../src/db.js';
import { detect } from '../src/detector.js';
import { createReviewer, candidateFacts, isGrounded, fallbackReason } from '../src/review.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const H = 60 * 60 * 1000;
const KEY = 'test-key-123';

const candidate = {
  pool: 'poolA', name: 'ABC / SOL',
  latest: { liquidity_usd: 60000, volume_h24: 52000, buys_h6: 20, sells_h6: 60 },
  rules: [
    { rule: 'R1', label: 'Liquidity draining while price holds', liquidityChange: -0.4, priceChange: -0.05 },
    { rule: 'R2', label: 'Sells outnumber buys', buysH6: 20, sellsH6: 60 },
  ],
};

function reply(status, verdict) {
  return {
    status, ok: status === 200,
    json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] } }] }),
  };
}

function fakeFetch(script) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const next = script.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { impl, calls };
}

const fast = { maxPerRun: 8, minMsBetweenCalls: 0 };

test('facts carry only formatted numbers from the candidate', () => {
  const f = candidateFacts(candidate);
  assert.equal(f.liquidity_usd, '$60,000');
  assert.equal(f.rules[0].liquidity_fell_6h, '40.0%');
  assert.ok(isGrounded('Liquidity fell 40.0% in 6h while 60 sells hit the pool.', f));
  assert.ok(!isGrounded('Liquidity fell 75% in an hour.', f));
});

test('a grounded verdict is used, the key goes only in a header', async () => {
  const { impl, calls } = fakeFetch([reply(200, { warn: true, reason: 'Liquidity is down 40.0% in 6h and 60 sells beat 20 buys.' })]);
  const r = createReviewer({ apiKey: KEY, models: ['m1'], fetchImpl: impl, ...fast });
  const v = await r.review(candidate);
  assert.equal(v.warn, true);
  assert.equal(v.reviewer, 'ai:m1');
  assert.match(v.reason, /40\.0%/);
  assert.ok(!calls[0].url.includes(KEY));
  assert.equal(calls[0].init.headers['x-goog-api-key'], KEY);
  assert.ok(calls[0].init.body.includes('ABC / SOL'));
});

test('a made-up number in the reason is replaced by the fixed text', async () => {
  const { impl } = fakeFetch([reply(200, { warn: true, reason: 'Liquidity crashed 93% overnight.' })]);
  const v = await createReviewer({ apiKey: KEY, models: ['m1'], fetchImpl: impl, ...fast }).review(candidate);
  assert.equal(v.reason, fallbackReason(candidate));
  assert.equal(v.reviewer, 'ai:m1');
});

test('a missing model falls through to the next one', async () => {
  const { impl, calls } = fakeFetch([{ status: 404, ok: false }, reply(200, { warn: false, reason: 'Looks like normal trading.' })]);
  const v = await createReviewer({ apiKey: KEY, models: ['gone', 'm2'], fetchImpl: impl, ...fast }).review(candidate);
  assert.equal(v.warn, false);
  assert.equal(v.reviewer, 'ai:m2');
  assert.match(calls[1].url, /m2:generateContent/);
});

test('a used-up quota moves on to the next model', async () => {
  const { impl, calls } = fakeFetch([{ status: 429, ok: false }, reply(200, { warn: true, reason: 'Sells beat buys 60 to 20.' })]);
  const v = await createReviewer({ apiKey: KEY, models: ['m1', 'm2'], fetchImpl: impl, ...fast }).review(candidate);
  assert.equal(v.reviewer, 'ai:m2');
  assert.equal(calls.length, 2);
});

test('quota or network trouble keeps the warning on rules and never leaks the key', async () => {
  const logs = [];
  const { impl } = fakeFetch([{ status: 429, ok: false }]);
  const r = createReviewer({ apiKey: KEY, models: ['m1'], fetchImpl: impl, ...fast, log: (m) => logs.push(m) });
  const v1 = await r.review(candidate);
  const v2 = await r.review(candidate);
  assert.equal(v1.warn, true);
  assert.equal(v1.reviewer, 'rules (ai unavailable)');
  assert.equal(v2.reviewer, 'rules (ai unavailable)');
  const boom = fakeFetch([new Error(`connect failed for ${KEY}`)]);
  await createReviewer({ apiKey: KEY, models: ['m1'], fetchImpl: boom.impl, ...fast, log: (m) => logs.push(m) }).review(candidate);
  assert.ok(logs.every((m) => !m.includes(KEY)));
});

test('a vetoed pool is not reviewed again for a while', async () => {
  const db = openDb(':memory:');
  const now = 100 * H;
  const snap = (pool, ts, o = {}) => ({
    pool, ts, liquidityUsd: o.liq ?? 100000, priceUsd: o.price ?? 1, fdvUsd: null, volumeH1: null, volumeH6: null,
    volumeH24: 50000, buysH1: null, sellsH1: null, buysH6: o.buys ?? 50, sellsH6: o.sells ?? 50, buyersH6: null, sellersH6: null,
  });
  upsertPool(db, { address: 'bad', name: 'BAD / SOL', baseToken: 'tok', dex: 'x', createdAt: null }, 'trending', now - 7 * H);
  insertSnapshot(db, snap('bad', now - 6 * H));
  insertSnapshot(db, snap('bad', now, { liq: 60000, price: 0.95, buys: 20, sells: 60 }));
  saveTokenInfo(db, 'tok', {}, now);
  let asked = 0;
  const review = async () => { asked++; return { warn: false, reason: 'Normal trading.', reviewer: 'ai:m1' }; };
  const r1 = await detect({ client: null, db, cfg, now, pools: ['bad'], review });
  assert.equal(r1.signals, 0);
  assert.equal(r1.vetoed, 1);
  insertSnapshot(db, snap('bad', now + 0.25 * H, { liq: 60000, price: 0.95, buys: 20, sells: 60 }));
  insertSnapshot(db, snap('bad', now - 5.75 * H));
  await detect({ client: null, db, cfg, now: now + 0.25 * H, pools: ['bad'], review });
  assert.equal(asked, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n, 1);
});

test('a busy model is skipped for this review only and tried again next time', async () => {
  const { impl, calls } = fakeFetch([
    { status: 503, ok: false }, reply(200, { warn: true, reason: 'Liquidity is down 40.0% in 6h.' }),
    reply(200, { warn: false, reason: 'Looks like normal trading.' }),
  ]);
  const r = createReviewer({ apiKey: KEY, models: ['m1', 'm2'], fetchImpl: impl, ...fast });
  assert.equal((await r.review(candidate)).reviewer, 'ai:m2');
  assert.equal((await r.review(candidate)).reviewer, 'ai:m1');
  assert.match(calls[2].url, /m1:generateContent/);
});

test('when every model is busy the warning falls back to the rules but the AI stays on', async () => {
  const { impl } = fakeFetch([{ status: 503, ok: false }, reply(200, { warn: false, reason: 'Looks like normal trading.' })]);
  const r = createReviewer({ apiKey: KEY, models: ['m1'], fetchImpl: impl, ...fast });
  assert.equal((await r.review(candidate)).reviewer, 'rules (ai busy)');
  assert.equal((await r.review(candidate)).reviewer, 'ai:m1');
});
