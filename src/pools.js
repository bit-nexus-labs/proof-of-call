// Turns Coingecko onchain pool objects into flat records.

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const stripNetwork = (id) => (id ? String(id).replace(/^[a-z0-9-]+_/, '') : null);

export function parsePool(item) {
  const a = item.attributes ?? {};
  const rel = item.relationships ?? {};
  return {
    address: a.address,
    name: a.name ?? null,
    baseToken: stripNetwork(rel.base_token?.data?.id),
    dex: rel.dex?.data?.id ?? null,
    createdAt: a.pool_created_at ?? null,
    liquidityUsd: num(a.reserve_in_usd),
    txH1: (a.transactions?.h1?.buys ?? 0) + (a.transactions?.h1?.sells ?? 0),
  };
}

export function parseSnapshot(item, ts) {
  const a = item.attributes ?? {};
  const tx = a.transactions ?? {};
  const vol = a.volume_usd ?? {};
  return {
    pool: a.address,
    ts,
    liquidityUsd: num(a.reserve_in_usd),
    priceUsd: num(a.base_token_price_usd),
    fdvUsd: num(a.fdv_usd),
    volumeH1: num(vol.h1),
    volumeH6: num(vol.h6),
    volumeH24: num(vol.h24),
    buysH1: tx.h1?.buys ?? null,
    sellsH1: tx.h1?.sells ?? null,
    buysH6: tx.h6?.buys ?? null,
    sellsH6: tx.h6?.sells ?? null,
    buyersH6: tx.h6?.buyers ?? null,
    sellersH6: tx.h6?.sellers ?? null,
  };
}

export function passesUniverse(pool, universe, source) {
  if (!pool.address || (pool.liquidityUsd ?? 0) < universe.min_liquidity_usd) return false;
  if (source === 'new' && pool.txH1 < universe.new_pool_min_tx_h1) return false;
  return true;
}

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
