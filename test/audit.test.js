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
