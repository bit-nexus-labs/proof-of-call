import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { onCurve, summarize } from '../src/audit-r3.js';
import { encode } from '../src/base58.js';

test('a real wallet key is on the curve; a program address is not', () => {
  for (let i = 0; i < 50; i++) {
    const { publicKey } = generateKeyPairSync('ed25519');
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
    assert.equal(onCurve(encode(raw)), true);
  }
  assert.equal(onCurve('5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1'), false, 'pool authority (a program address)');
  let on = 0;
  for (let i = 0; i < 400; i++) on += onCurve(encode(randomBytes(32))) ? 1 : 0;
  assert.ok(on > 120 && on < 280, `about half of random bytes are valid keys, got ${on}`);
});

test('a token fires only because of a pool when wallets alone stay under the line', () => {
  const s = summarize([
    { token: 'a', warned: true, storedTop10: 70, top10Now: 70, programShareInTop10: 40, peopleTop10: 35 },
    { token: 'b', warned: false, storedTop10: 60, top10Now: 60, programShareInTop10: 0, peopleTop10: 60 },
  ], 50);
  assert.deepEqual([s.all.firesOnlyBecauseOfPrograms, s.all.firesOnWalletsOnly, s.warned.tokens], [1, 1, 1]);
});

test('the wallet share leaves out pool accounts, read through token accounts', async () => {
  const { walletShare } = await import('../src/holders.js');
  const wallet = () => { const { publicKey } = generateKeyPairSync('ed25519'); return encode(Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url')); };
  const POOL = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
  const people = Array.from({ length: 12 }, wallet);
  // Holder 0 is a token account owned by the pool authority; holder 1 is a token account owned by a person.
  const holders = [{ address: 'TA_pool', percentage: '40' }, { address: 'TA_person', percentage: '8' },
    ...people.slice(0, 11).map((a) => ({ address: a, percentage: '3' }))];
  const client = { async get(p) { assert.match(p, /top_holders\?holders=20$/); return { data: { attributes: { holders } } }; } };
  const calls = [];
  const rpc = async (method, [addrs]) => {
    calls.push(addrs.length);
    return { value: addrs.map((a) => (a === 'TA_pool' || a === 'TA_person'
      ? { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { info: { owner: a === 'TA_pool' ? POOL : people[11] } } } }
      : { owner: '11111111111111111111111111111111', data: ['', 'base64'] })) };
  };
  const w = await walletShare({ client, rpc, cfg: { network: 'solana' }, token: 'T' });
  assert.ok(calls.every((n) => n <= 10), 'at most 10 addresses per request');
  assert.equal(w.top10, 40 + 8 + 8 * 3);
  assert.equal(w.programInTop10, 40);
  assert.equal(w.walletTop10, 8 + 9 * 3);
  assert.equal(await walletShare({ client, rpc: null, cfg: { network: 'solana' }, token: 'T' }), null);
});
