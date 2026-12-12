// One-off check of sign R3 (top 10 holders own most of the supply): how much of the share Coingecko
// reports sits in accounts that no person controls — pool vaults, bonding curves, lockers — rather
// than in wallets. Unsealed, not scored.

import { walletShare } from './holders.js';
export { onCurve } from './holders.js';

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
    const w = await walletShare({ client, rpc, cfg, token: t.token });
    if (!w) rows.push({ ...t, error: 'holders or chain not readable' });
    else rows.push({ ...t, top10Now: w.top10, programShareInTop10: w.programInTop10, peopleTop10: w.walletTop10, programHolders: w.programHolders, biggestProgramHolders: w.biggest });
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
