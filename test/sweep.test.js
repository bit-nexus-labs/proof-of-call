import test from 'node:test';
import assert from 'node:assert/strict';
import { transferMessage, parseAddress } from '../src/sweep.js';
import { encode as b58encode } from '../src/base58.js';

const from = Buffer.alloc(32, 1);
const to = Buffer.alloc(32, 2);
const blockhash = b58encode(Buffer.alloc(32, 3));

test('transfer message has three accounts and one System Program transfer', () => {
  const m = transferMessage(from, to, blockhash, 1_234_567);
  assert.deepEqual([...m.subarray(0, 4)], [1, 0, 1, 3]);
  assert.ok(m.subarray(4, 36).equals(from));
  assert.ok(m.subarray(36, 68).equals(to));
  assert.ok(m.subarray(68, 100).equals(Buffer.alloc(32)));
  assert.ok(m.subarray(100, 132).equals(Buffer.alloc(32, 3)));
  assert.deepEqual([...m.subarray(132, 138)], [1, 2, 2, 0, 1, 12]);
  assert.equal(m.readUInt32LE(138), 2);
  assert.equal(m.readBigUInt64LE(142), 1_234_567n);
  assert.equal(m.length, 150);
});

test('address must decode to 32 bytes', () => {
  assert.ok(parseAddress(b58encode(to)).equals(to));
  assert.equal(parseAddress('abc'), null);
  assert.equal(parseAddress(''), null);
  assert.equal(parseAddress('0OIl'), null);
});
