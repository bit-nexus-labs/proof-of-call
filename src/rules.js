// Warning rules. Every rule and threshold is this project's own, not a Coingecko field.

export function pctChange(now, before) {
  if (now === null || before === null || !before) return null;
  return (now - before) / before;
}

export function liquidityDraining(latest, earlier, r) {
  const liq = pctChange(latest.liquidity_usd, earlier?.liquidity_usd ?? null);
  const price = pctChange(latest.price_usd, earlier?.price_usd ?? null);
  if (liq === null || price === null) return null;
  if (liq > -r.liquidity_drop || price <= -r.max_price_drop_while_draining) return null;
  return { rule: 'R1', label: 'Liquidity draining while price holds', liquidityChange: liq, priceChange: price };
}

export function sellersDominate(latest, r) {
  const buys = latest.buys_h6 ?? 0;
  const sells = latest.sells_h6 ?? 0;
  if (buys + sells < r.min_tx_h6 || sells < r.sell_buy_ratio * Math.max(buys, 1)) return null;
  return { rule: 'R2', label: 'Sells outnumber buys', buysH6: buys, sellsH6: sells };
}

// Counts people's wallets only. Coingecko's top-10 share also counts pool vaults and other accounts
// only a program can move; the agent adds wallet_top10_pct from the top holders and Solana. Without
// it the token is not judged on this rule. A share above 100% is a data error, not a sign.
export function holdersConcentrated(info, r) {
  const all = Number(info?.holders?.distribution_percentage?.top_10);
  if (!Number.isFinite(all) || all > 100 || all < r.top10_pct) return null;
  const wallets = Number(info?.wallet_top10_pct);
  if (info?.wallet_top10_pct == null || !Number.isFinite(wallets) || wallets < r.top10_pct) return null;
  return { rule: 'R3', label: 'Top 10 wallets own most of the supply', top10Pct: wallets, allHoldersPct: all };
}

export function authorityOpen(info) {
  const mint = info?.mint_authority === 'yes';
  const freeze = info?.freeze_authority === 'yes';
  if (!mint && !freeze) return null;
  return { rule: 'R4', label: 'Mint or freeze authority still active', mint, freeze };
}

// Rules that need only pool snapshots; cheap, run for every tracked pool.
export function marketRules(latest, earlier, r) {
  return [liquidityDraining(latest, earlier, r), sellersDominate(latest, r)].filter(Boolean);
}

// Rules that need token info; run only when a market rule fired.
export function tokenRules(info, r) {
  return [holdersConcentrated(info, r), authorityOpen(info)].filter(Boolean);
}

// All four signs as yes / no / unknown at one moment, kept with every record (a warning, the AI's
// "no", or a random pool), so a pool that collapsed can be checked for which signs it showed.
export function signStates(latest, earlier, info, r) {
  const out = [];
  const liq = pctChange(latest?.liquidity_usd, earlier?.liquidity_usd ?? null);
  const price = pctChange(latest?.price_usd, earlier?.price_usd ?? null);
  out.push(liq === null || price === null
    ? { rule: 'R1', state: 'unknown' }
    : { rule: 'R1', state: liquidityDraining(latest, earlier, r) ? 'yes' : 'no', detail: { liquidityChange: liq, priceChange: price } });
  const buys = latest?.buys_h6;
  const sells = latest?.sells_h6;
  out.push(buys == null && sells == null
    ? { rule: 'R2', state: 'unknown' }
    : { rule: 'R2', state: sellersDominate(latest, r) ? 'yes' : 'no', detail: { buysH6: buys ?? 0, sellsH6: sells ?? 0 } });
  const all = Number(info?.holders?.distribution_percentage?.top_10);
  const r3 = info ? holdersConcentrated(info, r) : null;
  const wallets = info?.wallet_top10_pct == null ? null : Number(info.wallet_top10_pct);
  if (r3) out.push({ rule: 'R3', state: 'yes', detail: { top10Pct: r3.top10Pct, allHoldersPct: r3.allHoldersPct } });
  else if (!info || !Number.isFinite(all) || all > 100 || (all >= r.top10_pct && wallets == null)) out.push({ rule: 'R3', state: 'unknown' });
  else out.push({ rule: 'R3', state: 'no', detail: { top10Pct: wallets ?? all, allHoldersPct: all } });
  const known = info && (info.mint_authority != null || info.freeze_authority != null);
  out.push(!known
    ? { rule: 'R4', state: 'unknown' }
    : { rule: 'R4', state: authorityOpen(info) ? 'yes' : 'no', detail: { mint: info.mint_authority === 'yes', freeze: info.freeze_authority === 'yes' } });
  return out;
}
