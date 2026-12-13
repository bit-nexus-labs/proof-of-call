// Shared helpers for the Proof of Call pages. No framework, no build step.

export const $ = (sel) => document.querySelector(sel);

export async function getJson(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export const when = (ts) => new Date(ts).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

export function usd(x) {
  if (x == null) return '—';
  if (x >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(1)}k`;
  return `$${x.toFixed(2)}`;
}

const OUTCOME = { confirmed: 'came true', invalidated: 'didn’t happen', not_yet: 'not yet' };
export const outcome = (v) => OUTCOME[v] ?? 'pending';

export const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');

// Plain-language names for our rules, for people who have never heard of liquidity.
export const RULE_TEXT = {
  R1: { title: 'Money is leaving the pool', icon: '💧' },
  R2: { title: 'More sellers than buyers', icon: '🏃' },
  R3: { title: 'A few wallets own most of it', icon: '🐋' },
  R4: { title: 'The creator still has the keys', icon: '🔑' },
};

export function ruleFact(r) {
  if (r.rule === 'R1') {
    const p = Math.round(r.priceChange * 100);
    const price = p < 0 ? `the price fell only ${-p}%` : p > 0 ? `the price even rose ${p}%` : 'the price barely moved';
    return `The pool lost ${Math.abs(r.liquidityChange * 100).toFixed(0)}% of its money in 6 hours, while ${price}.`;
  }
  if (r.rule === 'R2') return `${r.sellsH6} sells against ${r.buysH6} buys in the last 6 hours.`;
  if (r.rule === 'Y1' || r.rule === 'Y2') {
    const p = Math.round(r.priceChange * 100);
    const price = p < 0 ? `the price fell ${-p}%` : p > 0 ? `the price rose ${p}%` : 'the price barely moved';
    return `In the last hour the pool lost ${Math.abs(r.liquidityChange * 100).toFixed(0)}% of its money, and ${price}.`;
  }
  if (r.rule === 'R3') return `The top 10 wallets hold ${Math.round(r.top10Pct)}% of all tokens${r.allHoldersPct != null && Math.round(r.allHoldersPct) > Math.round(r.top10Pct) ? ` (${Math.round(r.allHoldersPct)}% counting pool and program accounts, which we leave out)` : ''}.`;
  if (r.rule === 'R4') return `${[r.mint && 'New tokens can still be printed', r.freeze && 'tokens in your wallet can still be frozen'].filter(Boolean).join(', and ')}.`;
  return r.label;
}

export function plainRules(rules) {
  return (rules || []).map((r) => `<span class="tag t-${esc(r.rule.toLowerCase())}">${RULE_TEXT[r.rule]?.icon ?? ''} ${esc(RULE_TEXT[r.rule]?.title ?? r.label)}</span>`).join('');
}

export function rulePills(rules) {
  return (rules || []).map((r) => `<span class="pill ${esc(r.rule.toLowerCase())}" title="${esc(r.label)}">${esc(r.rule)} ${esc(r.label)}</span>`).join('');
}

export function statePill(s) {
  if (s.state === 'confirmed') return '<span class="pill st-confirmed">Came true</span>';
  if (s.state === 'invalidated') return '<span class="pill st-invalidated">Didn’t happen</span>';
  return '<span class="pill st-watching">Watching</span>';
}

export function verdictIn(detectedAt) {
  const left = detectedAt + 7 * 24 * 3600e3 - Date.now();
  if (left <= 0) return 'verdict due now';
  const hours = Math.round(left / 3600e3);
  const d = Math.floor(hours / 24);
  const h = hours % 24;
  return d ? `final verdict in ${d} d ${h} h` : `final verdict in ${h} h`;
}

// A warning is in the score when it was made under the current rules on a pool that still had money.
export const counted = (s, min, version = null) => (s.base_liquidity ?? 0) >= min && (!version || s.rules_version === version || String(s.rules_version ?? '').startsWith(`${version}.`));

// People stopped trading the token. Shown, but not counted as a warning coming true.
export const fadedNote = (s, long = false) => {
  if (!s.faded_at || s.state === 'confirmed') return '';
  return long
    ? '<p class="muted">Trading faded: people almost stopped buying and selling this token. That alone doesn’t count as coming true.</p>'
    : '<div class="vs">Trading faded</div>';
};

export function reviewerPill(reviewer) {
  if (String(reviewer).startsWith('ai:')) return `<span class="pill ai" title="${esc(reviewer)}">AI checked</span>`;
  return `<span class="pill rulesonly" title="${esc(reviewer)}">Rules only</span>`;
}

export function txLink(signature, cluster, label = 'Solscan') {
  if (!signature) return '<span class="muted">waiting for the next hourly batch</span>';
  const q = cluster && cluster !== 'mainnet-beta' ? `?cluster=${cluster}` : '';
  return `<a href="https://solscan.io/tx/${esc(signature)}${q}" target="_blank" rel="noopener">${esc(label)}</a>`;
}

export const poolLink = (pool, name) => `<a href="https://www.geckoterminal.com/solana/pools/${esc(pool)}" target="_blank" rel="noopener">${esc(name || pool.slice(0, 8))}</a>`;

// Same canonical JSON as the server: keys sorted at every level.
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));

async function sha256(bytes) {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

// Checks a proof in the browser: record -> leaf hash -> Merkle path -> root -> root in the memo.
export async function verifyInBrowser(p) {
  const leaf = await sha256(new TextEncoder().encode(canonicalJson(p.record)));
  let h = leaf;
  for (const step of p.proof || []) {
    const pair = step.position === 'left' ? [unhex(step.hash), unhex(h)] : [unhex(h), unhex(step.hash)];
    const buf = new Uint8Array(64);
    buf.set(pair[0], 0);
    buf.set(pair[1], 32);
    h = await sha256(buf);
  }
  return { leafOk: leaf === p.leaf, rootOk: h === p.root, memoOk: String(p.memo || '').includes(`root=${p.root}`) };
}

export function header(active) {
  const link = (href, text) => `<a href="${href}"${active === href ? ' aria-current="page"' : ''}>${text}</a>`;
  return `<div class="wrap bar-in">
    <a class="brand" href="/"><span class="seal-dot" aria-hidden="true"></span>Proof of Call</a>
    <span class="live" id="live" aria-live="polite"></span>
    <nav>${link('/#how', 'How it works')}${link('/#score', 'Are we right?')}${link('/#token', 'Check a token')}${link('/#warnings', 'All warnings')}${link('/#check', 'Check us')}</nav>
  </div>`;
}

// Shows when the agent last checked its pools, so anyone can see it is still running.
export async function showLive() {
  const el = document.getElementById('live');
  if (!el) return;
  try {
    const st = await getJson('/api/status');
    if (!st.lastCheckAt) return;
    const mins = Math.max(0, Math.round((Date.now() - st.lastCheckAt) / 60000));
    const late = mins > 45;
    el.className = late ? 'live late' : 'live';
    el.textContent = late ? `Paused: last check ${ago(st.lastCheckAt)}` : `Live: last check ${mins < 1 ? 'just now' : `${mins} min ago`}`;
    el.title = new Date(st.lastCheckAt).toLocaleString('en-GB');
  } catch { /* the badge is a nicety; the page works without it */ }
}

export function footer() {
  return `<div class="wrap foot-in">
    <p><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by Coingecko API</a>. The warning rules, the AI review and the verdicts are this project’s own, not CoinGecko’s.</p>
    <p>This is an experiment, not financial advice. The code is open: <a href="https://github.com/bit-nexus-labs/proof-of-call" target="_blank" rel="noopener">GitHub</a>. Mascot art made with Gemini.</p>
  </div>`;
}
