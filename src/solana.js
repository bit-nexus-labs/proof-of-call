// Minimal Solana client for one job: sending a Memo transaction.
// The agent's wallet is created on the server's disk on first start; its secret never leaves it.

import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { encode as b58encode, decode as b58decode } from './base58.js';

export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function keypairFromSeed(seed) {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { privateKey, publicKey: Buffer.from(jwk.x, 'base64url') };
}

export function loadOrCreateWallet(file) {
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync('ed25519');
    const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
    writeFileSync(file, JSON.stringify({ seed: seed.toString('hex') }), { mode: 0o600 });
  }
  const { seed } = JSON.parse(readFileSync(file, 'utf8'));
  const kp = keypairFromSeed(Buffer.from(seed, 'hex'));
  return { ...kp, address: b58encode(kp.publicKey) };
}

export function compactU16(n) {
  const out = [];
  let v = n;
  for (;;) {
    let byte = v & 0x7f;
    v >>= 7;
    if (v === 0) { out.push(byte); return Buffer.from(out); }
    byte |= 0x80;
    out.push(byte);
  }
}

// Legacy message: payer (signer, writable) + memo program (read-only), one instruction, no accounts.
export function memoMessage(payer, recentBlockhash, text) {
  const data = Buffer.from(text, 'utf8');
  return Buffer.concat([
    Buffer.from([1, 0, 1]),
    compactU16(2), Buffer.from(payer), Buffer.from(b58decode(MEMO_PROGRAM_ID)),
    Buffer.from(b58decode(recentBlockhash)),
    compactU16(1), Buffer.from([1]), compactU16(0), compactU16(data.length), data,
  ]);
}

export function signedMemoTx(wallet, recentBlockhash, text) {
  const message = memoMessage(wallet.publicKey, recentBlockhash, text);
  const signature = sign(null, message, wallet.privateKey);
  return { tx: Buffer.concat([compactU16(1), signature, message]), signature: b58encode(signature) };
}

export function createRpc(url, fetchImpl = fetch) {
  let id = 0;
  return async function call(method, params = []) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const body = await res.json();
    if (body.error) {
      const d = body.error.data || {};
      const detail = [d.err ? JSON.stringify(d.err) : '', ...(d.logs || []).slice(-3)].filter(Boolean).join(' | ');
      throw new Error(`${method}: ${body.error.message}${detail ? ` (${detail})` : ''}`);
    }
    return body.result;
  };
}

// Reads that fall back to a second node when the first one fails (a paid node can reject a call
// the public one serves). Only for reads: sending a transaction stays on the main node.
export function withReadFallback(primary, fallback, log = console.warn) {
  return async function call(method, params = []) {
    try {
      return await primary(method, params);
    } catch (err) {
      if (!fallback) throw err;
      log(`rpc ${method} failed on the main node, trying the public one`);
      return fallback(method, params);
    }
  };
}

export async function sendMemo(rpc, wallet, text) {
  const { value } = await rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
  const { tx, signature } = signedMemoTx(wallet, value.blockhash, text);
  await rpc('sendTransaction', [tx.toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  return signature;
}
