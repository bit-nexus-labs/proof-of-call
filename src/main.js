import http from 'node:http';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createClient } from './coingecko.js';
import { openDb, startRun, finishRun, status, lastBatch, reviewStats } from './db.js';
import { runCycle } from './collector.js';
import { accuracy } from './grader.js';
import { loadOrCreateWallet, createRpc } from './solana.js';
import { anchorPending, isDue, proofFor } from './anchor.js';
import { createReviewer } from './review.js';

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

async function cycle() {
  if (running) return;
  running = true;
  const now = Date.now();
  const callsBefore = client.stats.calls;
  const runId = startRun(db, now);
  try {
    const r = await runCycle({ client, db, cfg, now, review: reviewer?.review });
    finishRun(db, runId, { ...r, finishedAt: Date.now(), apiCalls: client.stats.calls - callsBefore });
    console.log(`cycle ok: discovered=${r.discovered} tracked=${r.poolsTracked} snapshots=${r.snapshots} signals=${r.signals} vetoed=${r.vetoed ?? 0} graded=${r.graded}`);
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
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
}

function route(req, res) {
  const url = new URL(req.url, 'http://local');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  if (url.pathname === '/api/status') {
    return sendJson(res, 200, {
      ...status(db), accuracy: accuracy(db), reviews: reviewStats(db), apiCalls: client.stats.calls,
      solana: { cluster: cfg.cluster, wallet: wallet.address, lastBatch: lastBatch(db) },
    });
  }
  const proof = url.pathname.match(/^\/api\/proof\/(\d+)$/);
  if (proof) {
    const p = proofFor(db, Number(proof[1]));
    return p ? sendJson(res, 200, p) : sendJson(res, 404, { error: 'not found' });
  }
  res.writeHead(404);
  res.end();
}

if (process.argv.includes('--once')) {
  await cycle();
  console.log(JSON.stringify(status(db), null, 2));
} else {
  http.createServer(route).listen(cfg.port, () => console.log(`listening on ${cfg.port}`));
  await cycle();
  setInterval(cycle, cfg.schedule.snapshot_minutes * 60 * 1000);
}
