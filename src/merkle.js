// Merkle tree over sha256 leaves. Odd levels duplicate their last node.

import { createHash } from 'node:crypto';

const sha256 = (buf) => createHash('sha256').update(buf).digest();

// Stable JSON: object keys sorted, so the same record always hashes the same.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function leafHash(record) {
  return sha256(Buffer.from(canonicalJson(record), 'utf8')).toString('hex');
}

function parentOf(left, right) {
  return sha256(Buffer.concat([Buffer.from(left, 'hex'), Buffer.from(right, 'hex')])).toString('hex');
}

function nextLevel(level) {
  const out = [];
  for (let i = 0; i < level.length; i += 2) out.push(parentOf(level[i], level[i + 1] ?? level[i]));
  return out;
}

export function merkleRoot(leaves) {
  if (!leaves.length) throw new Error('No leaves');
  let level = leaves;
  while (level.length > 1) level = nextLevel(level);
  return level[0];
}

export function merkleProof(leaves, index) {
  const proof = [];
  let level = leaves;
  let i = index;
  while (level.length > 1) {
    const isRight = i % 2 === 1;
    const sibling = isRight ? level[i - 1] : level[i + 1] ?? level[i];
    proof.push({ position: isRight ? 'left' : 'right', hash: sibling });
    level = nextLevel(level);
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyProof(leaf, proof, root) {
  let h = leaf;
  for (const step of proof) h = step.position === 'left' ? parentOf(step.hash, h) : parentOf(h, step.hash);
  return h === root;
}
