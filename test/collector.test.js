import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, status } from '../src/db.js';
import { runCycle } from '../src/collector.js';
import { createClient, maskSecret } from '../src/coingecko.js';
import { parsePool, parseSnapshot, passesUniverse } from '../src/pools.js';

const pools = JSON.parse(readFileSync(new URL('./fixtures/pools.json', import.meta.url), 'utf8'));
const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));

function fakeFetch(seen) {
  return async (url, opts) => {
    seen.push({ url, key: opts.headers['x-cg-pro-api-key'] });
    return { ok: true, status: 200, json: async () => pools };
  };
}

test('parses a pool and its snapshot from a real response', () => {
  const item = pools.data[0];
  const p = parsePool(item);
  assert.equal(p.address, item.attributes.address);
  assert.ok(p.baseToken && !p.baseToken.startsWith('solana_'));
  const s = parseSnapshot(item, 1);
  assert.equal(s.liquidityUsd, Number(item.attributes.reserve_in_usd));
  assert.equal(s.sellsH6, item.attributes.transactions.h6.sells);
});

test('universe filter drops thin pools and quiet new pools', () => {
  const u = cfg.universe;
  assert.equal(passesUniverse({ address: 'a', liquidityUsd: 5000, txH1: 100 }, u, 'trending'), false);
  assert.equal(passesUniverse({ address: 'a', liquidityUsd: 50000, txH1: 1 }, u, 'new'), false);
  assert.equal(passesUniverse({ address: 'a', liquidityUsd: 50000, txH1: 1 }, u, 'trending'), true);
});

test('one cycle stores pools and snapshots and sends the key only as a header', async () => {
  const seen = [];
  const client = createClient({ baseUrl: 'https://x', apiKey: 'k', minMsBetweenCalls: 0, fetchImpl: fakeFetch(seen) });
  const db = openDb(':memory:');
  const r = await runCycle({ client, db, cfg, now: 1000 });
  assert.equal(r.poolsTracked, pools.data.length);
  assert.equal(status(db).snapshots, pools.data.length);
  assert.ok(seen.every((c) => c.key === 'k' && !c.url.includes('k=')));
  assert.ok(seen.some((c) => c.url.includes('/pools/multi/')));
});

test('a 401 is not retried and the key never appears in the error', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: false, status: 401 }; };
  const client = createClient({ baseUrl: 'https://x', apiKey: 'secret123', minMsBetweenCalls: 0, fetchImpl });
  await assert.rejects(client.get('/ping'), (e) => !e.message.includes('secret123'));
  assert.equal(calls, 1);
  assert.equal(maskSecret('a secret123 b', 'secret123'), 'a *** b');
});

test('a page or batch that keeps failing costs only itself, not the whole cycle', async () => {
  let n = 0;
  const flaky = async (url) => {
    n++;
    // The second trending page always times out; everything else answers.
    if (url.includes('trending_pools?page=2')) return { ok: false, status: 408, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => pools };
  };
  const client = createClient({ baseUrl: 'https://x', apiKey: 'k', minMsBetweenCalls: 0, retries: 1, fetchImpl: flaky });
  const db = openDb(':memory:');
  const logs = [];
  const r = await runCycle({ client, db, cfg, now: 1000, log: (m) => logs.push(m) });
  assert.equal(status(db).snapshots, pools.data.length);
  assert.ok(r.poolsTracked > 0);
  assert.ok(logs.some((m) => m.includes('discovery page skipped')));
  assert.ok(logs.some((m) => m.startsWith('cycle partial: 1 discovery pages')));
});
