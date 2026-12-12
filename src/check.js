// "Check a token": the danger signs for one token, right now, on live Coingecko data.
//
// This is a live look, not a warning: nothing here is sealed or scored. It also lists any
// warnings the agent has already sealed for the token.

import { parseSnapshot } from './pools.js';
import { liquidityDraining, sellersDominate, holdersConcentrated, authorityOpen } from './rules.js';
import { snapshotAtOrBefore } from './db.js';
import { isLarge, tokenInfo } from './detector.js';

const HOUR = 3600e3;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
// Token-2022 extensions that let the creator take or block a holder's tokens.
const RISKY_EXTENSIONS = {
  transferFeeConfig: 'a fee is taken on every transfer',
  permanentDelegate: 'the creator can move tokens out of any wallet',
  transferHook: 'every transfer runs the creator’s own program, which can block sells',
  nonTransferable: 'the token cannot be transferred',
  defaultAccountState: 'new holders can start out frozen',
  pausableConfig: 'transfers can be paused',
};

// Reads the token's mint account straight from Solana: who can still print or freeze it, and
// which Token-2022 extensions it carries. Returns null if the chain can't be reached.
export async function mintOnChain(rpc, mint) {
  if (!rpc) return null;
  try {
    const r = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    const v = r?.value;
    const info = v?.data?.parsed?.info;
    if (!info) return null;
    const extensions = (info.extensions ?? []).map((e) => e.extension).filter((e) => RISKY_EXTENSIONS[e]);
    const fee = (info.extensions ?? []).find((e) => e.extension === 'transferFeeConfig')?.state?.newerTransferFee?.transferFeeBasisPoints;
    return {
      program: v.owner === TOKEN_PROGRAM ? 'token' : 'token-2022',
      mint: Boolean(info.mintAuthority),
      freeze: Boolean(info.freezeAuthority),
      risky: extensions.map((e) => ({ extension: e, meaning: RISKY_EXTENSIONS[e] })),
      transferFeeBps: Number.isFinite(Number(fee)) ? Number(fee) : null,
    };
  } catch {
    return null;
  }
}
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const isTokenAddress = (s) => typeof s === 'string' && ADDRESS.test(s);

// Snapshot fields as the rules read them (the database's column names).
function asRow(s) {
  return {
    ts: s.ts, liquidity_usd: s.liquidityUsd, price_usd: s.priceUsd, fdv_usd: s.fdvUsd,
    volume_h24: s.volumeH24, buys_h6: s.buysH6, sells_h6: s.sellsH6,
  };
}

function sealedWarnings(db, token) {
  return db.prepare(`
    SELECT s.id, s.detected_at, s.state, s.outcome_24h, s.outcome_7d, s.rules_version, p.name AS pool_name
    FROM signals s LEFT JOIN pools p ON p.address = s.pool
    WHERE s.token = ? AND s.is_control = 0 AND s.declined IS NULL
    ORDER BY s.detected_at DESC LIMIT 10
  `).all(token);
}

// R3 for the check: yes/no on wallets only; unknown if the share can't be read or the top holders
// can't be sorted into wallets and program accounts.
function r3Sign(info, r3, r) {
  const all = Number(info?.holders?.distribution_percentage?.top_10);
  if (!Number.isFinite(all) || all > 100) return { rule: 'R3', state: 'unknown', detail: null };
  if (r3) return { rule: 'R3', state: 'yes', detail: r3 };
  const wallets = info?.wallet_top10_pct == null ? null : Number(info.wallet_top10_pct);
  if (all >= r.top10_pct && wallets == null) return { rule: 'R3', state: 'unknown', detail: { allHoldersPct: all } };
  return { rule: 'R3', state: 'no', detail: { top10Pct: wallets ?? all, allHoldersPct: all } };
}

function allPools(db, items, now, r) {
  return items.slice(0, 20).map((x) => {
    const a = x.attributes;
    const before = snapshotAtOrBefore(db, a.address, now - r.lookback_hours * HOUR);
    const fresh = before && before.ts >= now - (r.lookback_hours + 2) * HOUR;
    return {
      address: a.address,
      name: a.name ?? null,
      dex: x.relationships?.dex?.data?.id ?? null,
      liquidityUsd: Number(a.reserve_in_usd) || 0,
      volume24Usd: Number(a.volume_usd?.h24) || 0,
      createdAt: a.pool_created_at ? Date.parse(a.pool_created_at) : null,
      liquidity6hAgoUsd: fresh ? before.liquidity_usd : null,
    };
  });
}

export async function checkToken({ client, db, cfg, token, now = Date.now(), rpc = null }) {
  const r = cfg.rules;
  let body;
  try {
    body = await client.get(`/onchain/networks/${cfg.network}/tokens/${token}/pools?page=1`);
  } catch (err) {
    if (/HTTP 404/.test(err.message)) return { token, found: false, warnings: sealedWarnings(db, token), checkedAt: now };
    throw err;
  }
  const items = (body?.data ?? []).filter((x) => x?.attributes?.address);
  if (!items.length) return { token, found: false, warnings: sealedWarnings(db, token), checkedAt: now };
  // Of the token's busiest pools, the one with the most money is where a seller would go.
  items.sort((a, b) => Number(b.attributes.reserve_in_usd ?? 0) - Number(a.attributes.reserve_in_usd ?? 0));
  const top = items[0];
  const latest = asRow(parseSnapshot(top, now));
  const poolAddress = top.attributes.address;

  // The 6-hour comparison needs history, which only exists if the agent has been watching this pool.
  const earlier = snapshotAtOrBefore(db, poolAddress, now - r.lookback_hours * HOUR);
  const historyOk = earlier && earlier.ts >= now - (r.lookback_hours + 2) * HOUR;
  const info = await tokenInfo(client, db, cfg, token, now, rpc);

  // The chain is the source of truth for who controls the token; CoinGecko's fields are the fallback.
  const chain = await mintOnChain(rpc, token);
  const r1 = historyOk ? liquidityDraining(latest, earlier, r) : null;
  const r2 = sellersDominate(latest, r);
  const r3 = holdersConcentrated(info, r);
  const r4 = chain
    ? (chain.mint || chain.freeze ? { rule: 'R4', label: 'Mint or freeze authority still active', mint: chain.mint, freeze: chain.freeze } : null)
    : authorityOpen(info);
  const signs = [
    { rule: 'R1', state: historyOk ? (r1 ? 'yes' : 'no') : 'unknown', detail: r1 ?? (historyOk
      ? { liquidityChange: (latest.liquidity_usd - earlier.liquidity_usd) / earlier.liquidity_usd, priceChange: (latest.price_usd - earlier.price_usd) / earlier.price_usd }
      : null) },
    { rule: 'R2', state: r2 ? 'yes' : 'no', detail: { buysH6: latest.buys_h6, sellsH6: latest.sells_h6 } },
    r3Sign(info, r3, r),
    { rule: 'R4', state: chain || (info && Object.keys(info).length) ? (r4 ? 'yes' : 'no') : 'unknown', detail: r4 ?? { mint: false, freeze: false }, onChain: Boolean(chain) },
  ];
  return {
    token,
    found: true,
    name: info?.name ?? null,
    symbol: info?.symbol ?? null,
    pool: { address: poolAddress, name: top.attributes.name ?? null, liquidityUsd: latest.liquidity_usd, fdvUsd: latest.fdv_usd },
    // Every pool CoinGecko returns for the token (its busiest ones), so money moving from one pool to
    // another is visible. "6h ago" only where the agent has history for that pool.
    pools: allPools(db, items, now, r),
    totalLiquidityUsd: items.reduce((sum, x) => sum + (Number(x.attributes.reserve_in_usd) || 0), 0),
    large: isLarge(latest, r),
    tooSmall: !(latest.liquidity_usd >= (r.min_liquidity_at_warning_usd ?? 0)),
    signs,
    honeypot: info?.is_honeypot ?? null,
    chain,
    fired: signs.filter((s) => s.state === 'yes').length,
    warnings: sealedWarnings(db, token),
    checkedAt: now,
  };
}

// Keeps "Check a token" from spending the agent's API quota: one answer per token per few
// minutes, a few checks per visitor per minute, and a cap for everyone together.
export function createCheckGuard({ perIpPerMinute = 5, totalPer10Min = 40, cacheMinutes = 5 } = {}) {
  const cache = new Map();
  const byIp = new Map();
  const all = [];
  return {
    cached(token, now) {
      const hit = cache.get(token);
      return hit && now - hit.at < cacheMinutes * 60e3 ? hit.body : null;
    },
    store(token, body, now) { cache.set(token, { at: now, body }); },
    allow(ip, now) {
      const mine = (byIp.get(ip) ?? []).filter((t) => now - t < 60e3);
      while (all.length && now - all[0] > 600e3) all.shift();
      if (mine.length >= perIpPerMinute || all.length >= totalPer10Min) return false;
      mine.push(now);
      byIp.set(ip, mine);
      all.push(now);
      return true;
    },
  };
}
