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

export function holdersConcentrated(info, r) {
  const top10 = Number(info?.holders?.distribution_percentage?.top_10);
  // A share above 100% is a data error, not a sign: such a token is not judged on this rule.
  if (!Number.isFinite(top10) || top10 > 100 || top10 < r.top10_pct) return null;
  return { rule: 'R3', label: 'Top 10 holders own most of the supply', top10Pct: top10 };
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
