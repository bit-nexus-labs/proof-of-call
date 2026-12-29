// Send the agent wallet's whole SOL balance to an address you give, after the agent is stopped.
// Run it on the server, where the wallet file lives; the secret never leaves that disk.
//   node src/sweep.js <address>          shows what would be sent, sends nothing
//   node src/sweep.js <address> --send   sends it

import path from 'node:path';
import { existsSync } from 'node:fs';
import { sign } from 'node:crypto';
import { loadConfig } from './config.js';
import { loadOrCreateWallet, createRpc, compactU16 } from './solana.js';
import { encode as b58encode, decode as b58decode } from './base58.js';

const SYSTEM_PROGRAM = Buffer.alloc(32);
export const FEE_LAMPORTS = 5000; // one signature, no priority fee

// Legacy message: payer (signer, writable), destination (writable), System Program (read-only),
// one Transfer instruction (index 2, u64 lamports).
export function transferMessage(from, to, recentBlockhash, lamports) {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(BigInt(lamports), 4);
  return Buffer.concat([
    Buffer.from([1, 0, 1]),
    compactU16(3), Buffer.from(from), Buffer.from(to), SYSTEM_PROGRAM,
    Buffer.from(b58decode(recentBlockhash)),
    compactU16(1), Buffer.from([2]), compactU16(2), Buffer.from([0, 1]), compactU16(data.length), data,
  ]);
}

export function parseAddress(text) {
  let bytes;
  try { bytes = Buffer.from(b58decode(String(text || '').trim())); } catch { return null; }
  return bytes.length === 32 ? bytes : null;
}

const sol = (l) => (l / 1e9).toFixed(9);

async function main() {
  const [destArg, flag] = process.argv.slice(2);
  const to = parseAddress(destArg);
  if (!to) { console.error('Give the address to send to: node src/sweep.js <address> [--send]'); process.exit(1); }

  const cfg = loadConfig();
  const file = path.join(cfg.dataDir, `agent-wallet-${cfg.cluster}.json`);
  if (!existsSync(file)) { console.error(`No wallet file at ${file}`); process.exit(1); }
  const wallet = loadOrCreateWallet(file);
  if (Buffer.compare(to, wallet.publicKey) === 0) { console.error('That is the agent wallet itself.'); process.exit(1); }

  const rpc = createRpc(cfg.rpcUrl);
  const { value: balance } = await rpc('getBalance', [wallet.address, { commitment: 'confirmed' }]);
  const amount = balance - FEE_LAMPORTS;
  console.log(`cluster:  ${cfg.cluster}`);
  console.log(`from:     ${wallet.address}`);
  console.log(`to:       ${b58encode(to)}`);
  console.log(`balance:  ${sol(balance)} SOL`);
  if (amount <= 0) { console.log('Nothing to send: the balance does not cover the fee.'); return; }
  console.log(`sends:    ${sol(amount)} SOL (fee ${sol(FEE_LAMPORTS)} SOL)`);
  if (flag !== '--send') { console.log('Dry run. Check the address above, then add --send to send.'); return; }

  const { value: bh } = await rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
  const message = transferMessage(wallet.publicKey, to, bh.blockhash, amount);
  const signature = sign(null, message, wallet.privateKey);
  const tx = Buffer.concat([compactU16(1), signature, message]);
  const sig = b58encode(signature);
  await rpc('sendTransaction', [tx.toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  console.log(`sent:     ${sig}`);
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    const { value } = await rpc('getSignatureStatuses', [[sig]]);
    const s = value?.[0];
    if (s?.err) { console.error(`failed: ${JSON.stringify(s.err)}`); process.exit(1); }
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') {
      console.log(`confirmed. https://solscan.io/tx/${sig}`);
      return;
    }
  }
  console.log(`not confirmed yet; check https://solscan.io/tx/${sig}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
