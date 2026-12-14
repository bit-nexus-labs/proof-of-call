import { checkToken, createCheckGuard, isTokenAddress } from './check.js';
import { replay } from './replay.js';
import { rulesEvent } from './events.js';
import { misses, windows } from './misses.js';
import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createClient } from './coingecko.js';
import { openDb, startRun, finishRun, status, lastBatch, reviewStats } from './db.js';
import { runCycle } from './collector.js';
import { accuracy } from './grader.js';
import { loadOrCreateWallet, createRpc, withReadFallback } from './solana.js';
import { anchorPending, isDue, proofFor } from './anchor.js';
import { createReviewer } from './review.js';
import { listSignals, signalDetail, batches, lastRunStartedAt, lastCheckAt } from './queries.js';
import { auditR3 } from './audit-r3.js';

const cfg = loadConfig();

if (!cfg.apiKey) {
  console.error('COINGECKO_API_KEY is not set. Copy env.example to .env or set it on the server.');
  process.exit(1);
}

const db = openDb(cfg.dataDir);
const client = createClient({
  baseUrl: cfg.api.base_url,
  apiKey: cfg.apiKey,
  minMsBetweenCalls: cfg.api.min_ms_between_calls,
  retries: cfg.api.retries,
});
const wallet = loadOrCreateWallet(path.join(cfg.dataDir, `agent-wallet-${cfg.cluster}.json`));
const rpc = createRpc(cfg.rpcUrl);
// Holder and mint lookups only read the chain, so they may use the public node when ours fails.
const PUBLIC_RPC = { 'mainnet-beta': 'https://api.mainnet-beta.solana.com', devnet: 'https://api.devnet.solana.com' }[cfg.cluster];
const readRpc = PUBLIC_RPC && PUBLIC_RPC !== cfg.rpcUrl ? withReadFallback(rpc, createRpc(PUBLIC_RPC)) : rpc;
console.log(`agent wallet (${cfg.cluster}): ${wallet.address}`);

const geminiKey = process.env.GEMINI_API_KEY || '';
const models = [process.env.GEMINI_MODEL, ...(cfg.ai?.models ?? [])].filter(Boolean);
const reviewer = geminiKey
  ? createReviewer({
    apiKey: geminiKey,
    models,
    maxPerRun: cfg.ai?.max_reviews_per_run,
    minMsBetweenCalls: cfg.ai?.min_ms_between_calls,
    log: (m) => console.log(m),
  })
  : null;
console.log(reviewer ? `ai review: on (${models.join(', ')})` : 'ai review: off (GEMINI_API_KEY not set), rules only');

let running = false;

async function ensureDevnetFunds() {
  if (cfg.cluster !== 'devnet') return;
  const { value } = await rpc('getBalance', [wallet.address]);
  if (value >= cfg.anchor.devnet_airdrop_below_lamports) return;
  await rpc('requestAirdrop', [wallet.address, 1_000_000_000]);
  console.log('requested devnet airdrop');
}

async function maybeAnchor(now) {
  if (!isDue(db, now, cfg.anchor.every_minutes)) return;
  try {
    await ensureDevnetFunds();
    const b = await anchorPending({ db, rpc, wallet, cluster: cfg.cluster, now });
    if (b) console.log(`anchored batch ${b.id}: ${b.count} events, root ${b.root}, tx ${b.signature}`);
  } catch (err) {
    console.error(`anchor failed: ${err.message}`);
  }
}

// Counts as `key=n` pairs for the cycle log.
const fmt = (o) => Object.entries(o).sort().map(([k, v]) => `${k}=${v}`).join(' ');

async function cycle() {
  if (running) return;
  running = true;
  const now = Date.now();
  const callsBefore = client.stats.calls;
  const aiBefore = reviewer?.stats.calls ?? 0;
  reviewer?.resetRun();
  const runId = startRun(db, now);
  try {
    const r = await runCycle({ client, db, cfg, now, review: reviewer?.review, rpc: readRpc });
    finishRun(db, runId, { ...r, finishedAt: Date.now(), apiCalls: client.stats.calls - callsBefore });
    console.log(`cycle ok: discovered=${r.discovered} tracked=${r.poolsTracked} snapshots=${r.snapshots} signals=${r.signals} vetoed=${r.vetoed ?? 0} ai_calls=${(reviewer?.stats.calls ?? 0) - aiBefore} graded=${r.graded}${r.young ? ` young: judged=${r.young.judged} warned=${r.young.signals}` : ''}${r.r1only ? ` r1only: judged=${r.r1only.judged} warned=${r.r1only.signals}` : ''}`);
    if (r.funnel) console.log(`funnel: ${fmt(r.funnel.kinds)} | signs fired: ${fmt(r.funnel.fired) || 'none'}`);
  } catch (err) {
    finishRun(db, runId, {
      finishedAt: Date.now(), poolsTracked: null, snapshots: null,
      apiCalls: client.stats.calls - callsBefore, error: err.message,
    });
    console.error(`cycle failed: ${err.message}`);
  }
  await maybeAnchor(Date.now());
  running = false;
}

function sendJson(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Static pages: only files that exist in public/ at start-up can be served.
const PUBLIC_DIR = new URL('../public/', import.meta.url);
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', ico: 'image/x-icon' };
const STATIC = new Map(readdirSync(PUBLIC_DIR).map((f) => [`/${f}`, f]));
STATIC.set('/', 'index.html');
STATIC.set('/signal', 'signal.html');

function sendStatic(res, file) {
  const ext = file.split('.').pop();
  res.writeHead(200, { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'cache-control': ext === 'jpg' ? 'public, max-age=86400' : 'no-cache' });
  res.end(readFileSync(new URL(file, PUBLIC_DIR)));
}

// The pinger service calls /api/tick every 15 minutes. A run starts only if the last one began
// at least min_tick_minutes ago, so extra calls from anyone else cannot burn the API quota.
const auditState = { running: false, result: null, at: 0 };
let replayCache = null;

// The experiments: their rules, when they were sealed, and their own scores.
function experimentStatus(db, cfg) {
  return (cfg.experiments ?? []).filter((x) => x.enabled).map((x) => {
    const sealed = rulesEvent(db, x.version);
    return { version: x.version, kind: x.kind ?? 'young', about: x._about ?? null, rules: x, sealedAt: sealed?.created_at ?? null,
      rulesEventId: sealed?.id ?? null, accuracy: accuracy(db, cfg.rules.min_liquidity_at_warning_usd ?? 0, x.version) };
  });
}
let missesCache = null;
let windowsCache = null;

const TICK_MIN_MS = (cfg.schedule.min_tick_minutes ?? 12) * 60 * 1000;
const tickDue = (now) => !running && now - lastRunStartedAt(db) >= TICK_MIN_MS;

// "Check a token": a live look at one token's danger signs. Not sealed, not scored.
const checkGuard = createCheckGuard();
async function checkRoute(req, res, token) {
  try {
    if (!isTokenAddress(token)) return sendJson(res, 400, { error: 'Paste a Solana token address (32 to 44 letters and digits).' });
    const now = Date.now();
    const hit = checkGuard.cached(token, now);
    if (hit) return sendJson(res, 200, hit);
    const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
    if (!checkGuard.allow(ip, now)) return sendJson(res, 429, { error: 'Too many checks right now. Try again in a minute.' });
    const body = await checkToken({ client, db, cfg, token, now, rpc: readRpc });
    checkGuard.store(token, body, now);
    return sendJson(res, 200, body);
  } catch (err) {
    console.error(`check failed: ${String(err.message).slice(0, 200)}`);
    return sendJson(res, 502, { error: 'Could not reach the market data just now. Try again in a minute.' });
  }
}

function route(req, res) {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  if (p === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  if (p === '/api/tick') {
    const now = Date.now();
    const started = tickDue(now);
    if (started) cycle();
    return sendJson(res, 202, { started, lastRunStartedAt: lastRunStartedAt(db) });
  }
  if (p === '/api/check') return void checkRoute(req, res, url.searchParams.get('token')?.trim());
  if (p === '/api/status') {
    return sendJson(res, 200, {
      ...status(db), lastCheckAt: lastCheckAt(db), accuracy: accuracy(db, cfg.rules.min_liquidity_at_warning_usd ?? 0, cfg.rules.scored_family ?? cfg.rules.version ?? null), reviews: reviewStats(db),
      experiments: experimentStatus(db, cfg),
      solana: { cluster: cfg.cluster, wallet: wallet.address, lastBatch: lastBatch(db) },
      rules: cfg.rules, grading: cfg.grading,
    });
  }
  if (p === '/api/signals') {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
    const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
    // Only warnings made under the current rules are listed; ?all=1 also returns the earlier ones,
    // since they are part of the sealed record.
    const all = url.searchParams.get('all') === '1';
    const minLiquidity = all ? 0 : (cfg.rules.min_liquidity_at_warning_usd ?? 0);
    const track = url.searchParams.get('rules');
    const rulesVersion = all ? null : (track && /^x\d+$/.test(track) ? track : (cfg.rules.scored_family ?? cfg.rules.version ?? null));
    // ?declined=1 lists the candidates the AI turned down: sealed and graded, but not warnings.
    const declined = url.searchParams.get('declined') === '1';
    return sendJson(res, 200, listSignals(db, { limit, offset, minLiquidity, rulesVersion, declined }));
  }
  const one = p.match(/^\/api\/signals\/(\d+)$/);
  if (one) {
    const d = signalDetail(db, Number(one[1]), cfg.rules);
    return d ? sendJson(res, 200, { ...d, minLiquidity: cfg.rules.min_liquidity_at_warning_usd ?? 0, rulesVersion: cfg.rules.scored_family ?? cfg.rules.version ?? null }) : sendJson(res, 404, { error: 'not found' });
  }
  if (p === '/api/batches') return sendJson(res, 200, batches(db));
  // Unsealed replay of the rules over stored snapshots, for checking the rules only; not linked
  // from the pages. Heavy, so the result is kept for an hour.
  // One-off audit of sign R3, run in the background on first request; unsealed, not linked.
  if (p === '/api/audit/r3') {
    const fresh = auditState.result && Date.now() - auditState.at < 6 * 3600e3;
    if (!fresh && !auditState.running) {
      auditState.running = true;
      auditState.startedAt = Date.now();
      auditR3({ db, client, rpc: readRpc, cfg, log: console.log })
        .then((r) => { auditState.result = r; auditState.at = Date.now(); console.log(`r3 audit done: ${JSON.stringify({ all: r.all, warned: r.warned, failed: r.failed })}`); })
        .catch((e) => { auditState.error = String(e.message).slice(0, 200); console.log(`r3 audit failed: ${auditState.error}`); })
        .finally(() => { auditState.running = false; });
    }
    if (auditState.result && !auditState.running) return sendJson(res, 200, auditState.result);
    return sendJson(res, 202, { running: auditState.running, startedAt: auditState.startedAt, error: auditState.error ?? null });
  }
  // Every collapse in the agent's universe, warned about or not, and the signs before it. Unsealed.
  if (p === '/api/replay/windows') {
    if (!windowsCache || Date.now() - windowsCache.at > 3600e3) windowsCache = { at: Date.now(), body: windows(db, cfg) };
    return sendJson(res, 200, windowsCache.body);
  }
  if (p === '/api/replay/misses') {
    if (!missesCache || Date.now() - missesCache.at > 3600e3) missesCache = { at: Date.now(), body: misses(db, cfg) };
    return sendJson(res, 200, missesCache.body);
  }
  if (p === '/api/replay') {
    if (!replayCache || Date.now() - replayCache.at > 3600e3) replayCache = { at: Date.now(), body: replay(db, cfg) };
    return sendJson(res, 200, replayCache.body);
  }
  const proof = p.match(/^\/api\/proof\/(\d+)$/);
  if (proof) {
    const pr = proofFor(db, Number(proof[1]));
    return pr ? sendJson(res, 200, pr) : sendJson(res, 404, { error: 'not found' });
  }
  if (req.method === 'GET' && STATIC.has(p)) return sendStatic(res, STATIC.get(p));
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}

if (process.argv.includes('--once')) {
  await cycle();
  console.log(JSON.stringify(status(db), null, 2));
} else {
  http.createServer((req, res) => {
    try { route(req, res); } catch (err) { console.error(`request failed: ${err.message}`); sendJson(res, 500, { error: 'internal' }); }
  }).listen(cfg.port, () => console.log(`listening on ${cfg.port}`));
  if (tickDue(Date.now())) cycle();
  setInterval(() => { if (tickDue(Date.now())) cycle(); }, cfg.schedule.snapshot_minutes * 60 * 1000);
}
