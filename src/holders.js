// Who holds a token: people's wallets, or accounts only a program can move (pool vaults, bonding
// curves, lockers). An address off the ed25519 curve has no private key, so only a program can move
// what it holds; Coingecko may list a token account, whose controller is its owner field.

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
// Public nodes take at most 10 addresses per request.
export async function controllers(rpc, addresses) {
  const accounts = [];
  for (let i = 0; i < addresses.length; i += 10) {
    const r = await rpc('getMultipleAccounts', [addresses.slice(i, i + 10), { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    accounts.push(...(r?.value ?? []));
  }
  return addresses.map((a, i) => {
    const acc = accounts[i];
    const parsedOwner = TOKEN_PROGRAMS.has(acc?.owner) ? acc?.data?.parsed?.info?.owner : null;
    const controller = parsedOwner || a;
    return { address: a, controller, viaTokenAccount: Boolean(parsedOwner), program: acc?.owner ?? null, person: onCurve(controller) };
  });
}

// The top-10 share counting people's wallets only, from Coingecko's top holders and Solana.
// Returns null if either source can't be read.
export async function walletShare({ client, rpc, cfg, token }) {
  if (!client || !rpc) return null;
  try {
    const body = await client.get(`/onchain/networks/${cfg.network}/tokens/${token}/top_holders?holders=20`);
    const holders = (body?.data?.attributes?.holders ?? []).slice(0, 20);
    if (!holders.length) { console.warn(`wallet share: no top holders listed for ${token}`); return null; }
    const ctl = await controllers(rpc, holders.map((h) => h.address));
    const pct = (h) => Number(h.percentage) || 0;
    const top10 = holders.slice(0, 10).reduce((s, h) => s + pct(h), 0);
    const programInTop10 = holders.slice(0, 10).reduce((s, h, i) => s + (ctl[i].person ? 0 : pct(h)), 0);
    const walletTop10 = holders.filter((_, i) => ctl[i].person).slice(0, 10).reduce((s, h) => s + pct(h), 0);
    const biggest = holders.map((h, i) => ({ pct: pct(h), label: h.label ?? null, person: ctl[i].person, program: ctl[i].program }))
      .filter((x) => !x.person).slice(0, 3);
    return { top10, programInTop10, walletTop10, programHolders: ctl.filter((c) => !c.person).length, biggest };
  } catch (err) {
    // Without this line a failure here only shows as an "unknown" holder sign.
    console.warn(`wallet share failed for ${token}: ${String(err?.message ?? err).slice(0, 200)}`);
    return null;
  }
}
