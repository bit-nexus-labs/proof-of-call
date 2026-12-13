// Every new warning and every change of its grade becomes a hashed event.
// Events are batched into a Merkle root that goes on Solana.

import { insertEvent, signalById } from './db.js';
import { leafHash, canonicalJson } from './merkle.js';

const SIGNAL_FIELDS = [
  'id', 'pool', 'token', 'is_control', 'paired_with', 'detected_at', 'rules_json', 'reason', 'reviewer',
  'base_liquidity', 'base_price', 'base_volume24', 'rules_version', 'declined', 'signs_json',
];
const GRADE_FIELDS = ['id', 'state', 'confirmed_at', 'confirmed_by', 'outcome_24h', 'outcome_7d'];

// Fields added later are left out when empty, so records keep the shape they were sealed with.
const OPTIONAL = new Set(['rules_version', 'declined', 'signs_json']);
const pick = (row, fields) => Object.fromEntries(
  fields.map((f) => [f, row[f] ?? null]).filter(([f, v]) => v !== null || !OPTIONAL.has(f)),
);

function record(db, kind, signalId, body, now) {
  const payload = { v: 1, kind, ...body };
  insertEvent(db, { kind, signalId, createdAt: now, json: canonicalJson(payload), leaf: leafHash(payload) });
}

export function recordSignal(db, signalId, now) {
  record(db, 'signal', signalId, pick(signalById(db, signalId), SIGNAL_FIELDS), now);
}

// A set of rules goes into the sealed record before it is used, so it cannot be changed afterwards.
export function recordRules(db, version, rules, now) {
  record(db, 'rules', 0, { version, rules }, now);
}

export function rulesEvent(db, version) {
  return db.prepare("SELECT id, created_at FROM events WHERE kind = 'rules' AND json LIKE ?").get(`%"version":"${version}"%`) ?? null;
}

export function recordGradeIfChanged(db, before, after, now) {
  const changed = before.state !== after.state || before.outcome_24h !== after.outcome_24h
    || before.outcome_7d !== after.outcome_7d;
  if (changed) record(db, 'grade', before.id, pick(after, GRADE_FIELDS), now);
}
