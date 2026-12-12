// One-off check of sign R3 (top 10 holders own most of the supply): how much of that share sits in
// accounts that no person controls — pool vaults, bonding curves, lockers — rather than in wallets.
//
// For every token whose stored info has a top-10 share at or above the R3 threshold, it fetches the
// top holders from Coingecko and asks Solana who controls each one. An address that is not on the
// ed25519 curve has no private key, so only a program can move what it holds. Unsealed, not scored.

import { decode } from './base58.js';

const P = 2n ** 255n - 19n;
const D = (-121665n * inv(121666n)) % P;
const SQRT_M1 = pow(2n, (P - 1n) / 4n);
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PeYjm1G1qG1kDwEz']);

function pow(b, e) {
  let r = 1n;
  b %= P;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
}
function inv(x) { return pow(((x % P) + P) % P, P - 2n); }
const mod = (x) => ((x % P) + P) % P;

// True if the 32-byte address is a valid ed25519 public key, i.e. someone can hold its private key.
export function onCurve(address) {
  let bytes;
  try { bytes = decode(address); } catch { return false; }
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  if (y >= P) return false;
  const u = mod(y * y - 1n);
  const v = mod(D * y * y + 1n);
  let x = mod(u * pow(v, 3n) * pow(u * pow(v, 7n), (P - 5n) / 8n));
  const vx2 = mod(v * x * x);
  if (vx2 === u) return true;
  if (vx2 === mod(-u)) { x = mod(x * SQRT_M1); return true; }
  return false;
}

// Who controls each holder address. Coingecko may list a wallet or a token account; for a token
// account the controller is the account's owner field.
async function controllers(rpc, addresses) {
  const r = await rpc('getMultipleAccounts', [addresses, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  return addresses.map((a, i) => {
    const acc = r?.value?.[i];
    const parsedOwner = TOKEN_PROGRAMS.has(acc?.owner) ? acc?.data?.parsed?.info?.owner : null;
    const controller = parsedOwner || a;
    return { address: a, controller, viaTokenAccount: Boolean(parsedOwner), program: acc?.owner ?? null, person: onCurve(controller) };
  });
}

export function tokensToAudit(db, threshold) {
  const rows = db.prepare('SELECT token, json FROM token_info').all();
  const out = [];
  for (const r of rows) {
    let info;
    try { info = JSON.parse(r.json); } catch { continue; }
    const top10 = Number(info?.holders?.distribution_percentage?.top_10);
    if (Number.isFinite(top10) && top10 >= threshold && top10 <= 100) out.push({ token: r.token, storedTop10: top10 });
  }
  const warned = new Set(db.prepare("SELECT DISTINCT token FROM signals WHERE is_control = 0 AND rules_json LIKE '%\"R3\"%'").all().map((x) => x.token));
  return out.map((t) => ({ ...t, warned: warned.has(t.token) }));
}

export async function auditR3({ db, client, rpc, cfg, maxTokens = 400, log = () => {} }) {
  const threshold = cfg.rules.top10_pct;
  const tokens = tokensToAudit(db, threshold).slice(0, maxTokens);
  const rows = [];
  for (const [n, t] of tokens.entries()) {
    try {
      const body = await client.get(`/onchain/networks/${cfg.network}/tokens/${t.token}/top_holders?holders=20`);
      const holders = (body?.data?.attributes?.holders ?? []).slice(0, 20);
      if (!holders.length) { rows.push({ ...t, error: 'no holders' }); continue; }
      const ctl = await controllers(rpc, holders.map((h) => h.address));
      const pct = (h) => Number(h.percentage) || 0;
      const top10 = holders.slice(0, 10).reduce((s, h) => s + pct(h), 0);
      const programInTop10 = holders.slice(0, 10).reduce((s, h, i) => s + (ctl[i].person ? 0 : pct(h)), 0);
      const people = holders.map((h, i) => ({ h, c: ctl[i] })).filter((x) => x.c.person);
      const peopleTop10 = people.slice(0, 10).reduce((s, x) => s + pct(x.h), 0);
      const biggest = holders.map((h, i) => ({ pct: pct(h), label: h.label ?? null, person: ctl[i].person, program: ctl[i].program }))
        .filter((x) => !x.person).slice(0, 3);
      rows.push({ ...t, top10Now: top10, programShareInTop10: programInTop10, peopleTop10, programHolders: holders.length - people.length, biggestProgramHolders: biggest });
    } catch (e) {
      rows.push({ ...t, error: String(e.message).slice(0, 120) });
    }
    if ((n + 1) % 25 === 0) log(`r3 audit: ${n + 1}/${tokens.length}`);
  }
  return summarize(rows, threshold);
}

export function summarize(rows, threshold) {
  const ok = rows.filter((r) => !r.error);
  const group = (list) => {
    const stillFires = list.filter((r) => r.peopleTop10 >= threshold).length;
    const firesNow = list.filter((r) => r.top10Now >= threshold).length;
    const mostlyPrograms = list.filter((r) => r.top10Now >= threshold && r.peopleTop10 < threshold).length;
    const share = list.length ? list.reduce((s, r) => s + (r.top10Now ? r.programShareInTop10 / r.top10Now : 0), 0) / list.length : null;
    return { tokens: list.length, firesNowAsCoingeckoCounts: firesNow, firesOnWalletsOnly: stillFires, firesOnlyBecauseOfPrograms: mostlyPrograms, avgProgramPartOfTop10: share };
  };
  return {
    threshold,
    checked: rows.length,
    failed: rows.length - ok.length,
    all: group(ok),
    warned: group(ok.filter((r) => r.warned)),
    rows: ok.map((r) => ({
      token: r.token, warned: r.warned, storedTop10: round(r.storedTop10), top10Now: round(r.top10Now),
      programShareInTop10: round(r.programShareInTop10), peopleTop10: round(r.peopleTop10), biggestProgramHolders: r.biggestProgramHolders,
    })),
    errors: rows.filter((r) => r.error).slice(0, 20).map((r) => ({ token: r.token, error: r.error })),
  };
}

const round = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
