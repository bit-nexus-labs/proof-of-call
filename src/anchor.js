// Hourly: Merkle root of all new events -> one Memo transaction on Solana.

import { pendingEvents, saveBatch, lastBatch, eventWithBatch } from './db.js';
import { merkleRoot, merkleProof, verifyProof } from './merkle.js';
import { sendMemo } from './solana.js';

const HOUR_MS = 60 * 60 * 1000;

export function memoText(root, count, now) {
  return `proof-of-call:v1 n=${count} t=${Math.floor(now / 1000)} root=${root}`;
}

export function isDue(db, now, everyMinutes) {
  const last = lastBatch(db);
  return !last || now - last.created_at >= (everyMinutes / 60) * HOUR_MS;
}

export async function anchorPending({ db, rpc, wallet, cluster, now }) {
  const events = pendingEvents(db);
  if (!events.length) return null;
  const root = merkleRoot(events.map((e) => e.leaf));
  const memo = memoText(root, events.length, now);
  const signature = await sendMemo(rpc, wallet, memo);
  const id = saveBatch(db, { createdAt: now, root, count: events.length, memo, signature, cluster }, events.map((e) => e.id));
  return { id, root, count: events.length, signature };
}

export function proofFor(db, eventId) {
  const found = eventWithBatch(db, eventId);
  if (!found) return null;
  const { event, batch, leaves, index } = found;
  const base = { eventId: event.id, kind: event.kind, signalId: event.signal_id, record: JSON.parse(event.json), leaf: event.leaf };
  if (!batch) return { ...base, anchored: false };
  const proof = merkleProof(leaves, index);
  return {
    ...base,
    anchored: true,
    root: batch.root,
    proof,
    verified: verifyProof(event.leaf, proof, batch.root),
    memo: batch.memo,
    signature: batch.signature,
    cluster: batch.cluster,
  };
}
