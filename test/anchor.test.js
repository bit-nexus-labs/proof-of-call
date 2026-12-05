import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encode, decode } from '../src/base58.js';
import { merkleRoot, merkleProof, verifyProof, leafHash, canonicalJson } from '../src/merkle.js';
import { loadOrCreateWallet, signedMemoTx, memoMessage, compactU16, MEMO_PROGRAM_ID } from '../src/solana.js';
import { openDb, insertEvent } from '../src/db.js';
import { anchorPending, proofFor, memoText } from '../src/anchor.js';

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

test('base58 matches known Solana addresses', () => {
  assert.equal(encode(new Uint8Array(32)), '11111111111111111111111111111111');
  assert.equal(encode(decode(MEMO_PROGRAM_ID)), MEMO_PROGRAM_ID);
  assert.equal(decode(MEMO_PROGRAM_ID).length, 32);
});

test('compact-u16 encoding', () => {
  assert.deepEqual([...compactU16(1)], [1]);
  assert.deepEqual([...compactU16(127)], [0x7f]);
  assert.deepEqual([...compactU16(128)], [0x80, 0x01]);
  assert.deepEqual([...compactU16(300)], [0xac, 0x02]);
});

test('canonical JSON ignores key order', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.equal(leafHash({ x: 1, y: 2 }), leafHash({ y: 2, x: 1 }));
});

test('merkle proofs verify for every leaf, odd counts included', () => {
  for (const n of [1, 2, 3, 5, 8]) {
    const leaves = Array.from({ length: n }, (_, i) => leafHash({ i }));
    const root = merkleRoot(leaves);
    leaves.forEach((leaf, i) => assert.ok(verifyProof(leaf, merkleProof(leaves, i), root), `n=${n} i=${i}`));
    assert.equal(verifyProof(leafHash({ i: 99 }), merkleProof(leaves, 0), root), false);
  }
});

test('memo transaction is well formed and signed by the agent wallet', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'poc-'));
  const wallet = loadOrCreateWallet(path.join(dir, 'w.json'));
  assert.equal(loadOrCreateWallet(path.join(dir, 'w.json')).address, wallet.address, 'wallet persists');
  const blockhash = encode(Buffer.alloc(32, 7));
  const text = memoText('ab'.repeat(32), 3, 1_700_000_000_000);
  const { tx, signature } = signedMemoTx(wallet, blockhash, text);
  assert.equal(tx[0], 1, 'one signature');
  const message = tx.subarray(65);
  assert.deepEqual(message, memoMessage(wallet.publicKey, blockhash, text));
  assert.deepEqual([...message.subarray(0, 4)], [1, 0, 1, 2], 'header and two accounts');
  assert.equal(encode(message.subarray(4, 36)), wallet.address, 'payer first');
  assert.equal(encode(message.subarray(36, 68)), MEMO_PROGRAM_ID);
  assert.ok(message.toString('utf8').endsWith(text), 'memo text is the instruction data');
  const pub = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, wallet.publicKey]), format: 'der', type: 'spki' });
  assert.ok(verify(null, message, pub, Buffer.from(decode(signature))));
  assert.ok(tx.length < 1232, 'fits in a Solana packet');
});

test('anchoring batches pending events and serves a verifiable proof', async () => {
  const db = openDb(':memory:');
  for (let i = 1; i <= 3; i++) {
    const json = canonicalJson({ v: 1, kind: 'signal', id: i });
    insertEvent(db, { kind: 'signal', signalId: i, createdAt: 1, json, leaf: leafHash(JSON.parse(json)) });
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'poc-'));
  const wallet = loadOrCreateWallet(path.join(dir, 'w.json'));
  const sent = [];
  const rpc = async (method, params) => {
    if (method === 'getLatestBlockhash') return { value: { blockhash: encode(Buffer.alloc(32, 1)) } };
    if (method === 'sendTransaction') { sent.push(params[0]); return 'sig'; }
    throw new Error(method);
  };
  const b = await anchorPending({ db, rpc, wallet, cluster: 'devnet', now: 5000 });
  assert.equal(b.count, 3);
  assert.equal(sent.length, 1);
  assert.equal(await anchorPending({ db, rpc, wallet, cluster: 'devnet', now: 6000 }), null, 'nothing left to anchor');
  const p = proofFor(db, 2);
  assert.equal(p.anchored, true);
  assert.equal(p.verified, true);
  assert.equal(p.root, b.root);
  assert.ok(p.memo.includes(b.root));
});

test('a failed send leaves events pending for the next try', async () => {
  const db = openDb(':memory:');
  insertEvent(db, { kind: 'signal', signalId: 1, createdAt: 1, json: '{}', leaf: leafHash({}) });
  const dir = mkdtempSync(path.join(tmpdir(), 'poc-'));
  const wallet = loadOrCreateWallet(path.join(dir, 'w.json'));
  const rpc = async () => { throw new Error('insufficient funds'); };
  await assert.rejects(anchorPending({ db, rpc, wallet, cluster: 'devnet', now: 1 }));
  assert.equal(proofFor(db, 1).anchored, false);
});
