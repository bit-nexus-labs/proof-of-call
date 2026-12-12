import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, upsertPool, insertSnapshot } from '../src/db.js';
import { checkToken, createCheckGuard, isTokenAddress } from '../src/check.js';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
const H = 3600e3;
const TOKEN = 'So11111111111111111111111111111111111111112';
const pool = (address, reserve, buys, sells) => ({
  attributes: { address, name: 'ABC / SOL', reserve_in_usd: String(reserve), base_token_price_usd: '0.95', fdv_usd: '2000000',
    volume_usd: { h24: '50000' }, transactions: { h6: { buys, sells } } },
});
const fakeClient = (pools, info) => ({
  calls: [],
  async get(path) {
    this.calls.push(path);
    if (path.includes('/pools')) return { data: pools };
    return { data: { attributes: info } };
  },
});

test('only Solana-looking addresses are accepted', () => {
  assert.ok(isTokenAddress(TOKEN));
  assert.ok(!isTokenAddress('hello'));
  assert.ok(!isTokenAddress('0xabc0000000000000000000000000000000000000'));
});

test('check reads the deepest pool and runs the signs live', async () => {
  const db = openDb(':memory:');
  const client = fakeClient([pool('small', 20000, 10, 10), pool('deep', 60000, 10, 40)],
    { name: 'Abc', symbol: 'ABC', mint_authority: 'yes', freeze_authority: 'no', holders: { distribution_percentage: { top_10: '70' } } });
  const r = await checkToken({ client, db, cfg, token: TOKEN, now: 100 * H });
  assert.equal(r.pool.address, 'deep');
  const by = Object.fromEntries(r.signs.map((s) => [s.rule, s.state]));
  assert.deepEqual(by, { R1: 'unknown', R2: 'yes', R3: 'unknown', R4: 'yes' }, 'without Solana the holders cannot be sorted');
  assert.equal(r.fired, 2);
  assert.equal(r.large, false);
});

test('with the agent\'s own history the liquidity sign can be checked', async () => {
  const db = openDb(':memory:');
  upsertPool(db, { address: 'deep', name: 'ABC / SOL', baseToken: TOKEN, dex: 'x', createdAt: null }, 'trending', 0);
  insertSnapshot(db, { pool: 'deep', ts: 94 * H, liquidityUsd: 100000, priceUsd: 1, fdvUsd: 2e6, volumeH1: null, volumeH6: null, volumeH24: 50000,
    buysH1: null, sellsH1: null, buysH6: 10, sellsH6: 10, buyersH6: null, sellersH6: null });
  const client = fakeClient([pool('deep', 60000, 10, 10)], {});
  const r = await checkToken({ client, db, cfg, token: TOKEN, now: 100 * H });
  assert.equal(r.signs.find((s) => s.rule === 'R1').state, 'yes');
});

test('the guard caches answers and limits how often anyone can ask', () => {
  const g = createCheckGuard({ perIpPerMinute: 2, totalPer10Min: 3 });
  assert.ok(g.allow('a', 0));
  assert.ok(g.allow('a', 1));
  assert.ok(!g.allow('a', 2), 'third check in a minute from one visitor');
  assert.ok(g.allow('b', 3));
  assert.ok(!g.allow('c', 4), 'the cap for everyone together');
  g.store('t', { ok: 1 }, 0);
  assert.deepEqual(g.cached('t', 60e3), { ok: 1 });
  assert.equal(g.cached('t', 6 * 60e3), null);
});

test('who controls the token is read from Solana when the chain answers', async () => {
  const { mintOnChain } = await import('../src/check.js');
  const rpc = async (method) => {
    assert.equal(method, 'getAccountInfo');
    return { value: { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PeYjm1G1qG1kDwEz', data: { parsed: { info: {
      mintAuthority: null, freezeAuthority: 'F1', extensions: [{ extension: 'transferFeeConfig', state: { newerTransferFee: { transferFeeBasisPoints: 500 } } }, { extension: 'metadataPointer' }],
    } } } } };
  };
  const m = await mintOnChain(rpc, TOKEN);
  assert.deepEqual({ program: m.program, mint: m.mint, freeze: m.freeze, fee: m.transferFeeBps }, { program: 'token-2022', mint: false, freeze: true, fee: 500 });
  assert.deepEqual(m.risky.map((x) => x.extension), ['transferFeeConfig']);
  const db = openDb(':memory:');
  const client = fakeClient([pool('deep', 60000, 10, 10)], { mint_authority: 'yes', freeze_authority: 'no', is_honeypot: 'no' });
  const r = await checkToken({ client, db, cfg, token: TOKEN, now: 100 * H, rpc });
  const r4 = r.signs.find((s) => s.rule === 'R4');
  assert.equal(r4.onChain, true);
  assert.deepEqual({ mint: r4.detail.mint, freeze: r4.detail.freeze }, { mint: false, freeze: true }, 'the chain overrides the indexer');
  assert.equal(r.honeypot, 'no');
  assert.equal(await mintOnChain(async () => { throw new Error('down'); }, TOKEN), null);
});

test('every pool of the token is listed with the total, so money moving between pools shows', async () => {
  const db = openDb(':memory:');
  const client = fakeClient([pool('a', 20000, 10, 10), pool('b', 60000, 10, 40)], { name: 'Abc', symbol: 'ABC' });
  const r = await checkToken({ client, db, cfg, token: TOKEN, now: 100 * H });
  assert.deepEqual(r.pools.map((p) => [p.address, p.liquidityUsd]), [['b', 60000], ['a', 20000]]);
  assert.equal(r.totalLiquidityUsd, 80000);
  assert.equal(r.pools[0].liquidity6hAgoUsd, null, 'no history for this pool');
});
