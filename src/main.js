import http from 'node:http';
import { loadConfig } from './config.js';
import { createClient } from './coingecko.js';
import { openDb, startRun, finishRun, status } from './db.js';
import { runCycle } from './collector.js';
import { accuracy } from './grader.js';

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

let running = false;

async function cycle() {
  if (running) return;
  running = true;
  const now = Date.now();
  const callsBefore = client.stats.calls;
  const runId = startRun(db, now);
  try {
    const r = await runCycle({ client, db, cfg, now });
    finishRun(db, runId, { ...r, finishedAt: Date.now(), apiCalls: client.stats.calls - callsBefore });
    console.log(`cycle ok: discovered=${r.discovered} tracked=${r.poolsTracked} snapshots=${r.snapshots} signals=${r.signals} graded=${r.graded}`);
  } catch (err) {
    finishRun(db, runId, {
      finishedAt: Date.now(), poolsTracked: null, snapshots: null,
      apiCalls: client.stats.calls - callsBefore, error: err.message,
    });
    console.error(`cycle failed: ${err.message}`);
  } finally {
    running = false;
  }
}

function serve() {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...status(db), accuracy: accuracy(db), apiCalls: client.stats.calls }));
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(cfg.port, () => console.log(`listening on ${cfg.port}`));
}

if (process.argv.includes('--once')) {
  await cycle();
  console.log(JSON.stringify(status(db), null, 2));
} else {
  serve();
  await cycle();
  setInterval(cycle, cfg.schedule.snapshot_minutes * 60 * 1000);
}
