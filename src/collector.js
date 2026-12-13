import { detectR1Only } from './r1only.js';
import { detectYoung } from './young.js';
// One collection cycle: discover pools, then snapshot every tracked pool.

import { parsePool, parseSnapshot, passesUniverse, chunk } from './pools.js';
import { upsertPool, trackedPools, insertSnapshot, openSignals } from './db.js';
import { detect } from './detector.js';
import { gradeAll } from './grader.js';

const DAY_MS = 24 * 60 * 60 * 1000;

async function discover(client, db, cfg, now, log) {
  const net = cfg.network;
  const sources = [];
  for (let p = 1; p <= cfg.universe.trending_pages; p++) {
    sources.push({ source: 'trending', path: `/onchain/networks/${net}/trending_pools?page=${p}` });
  }
  for (let p = 1; p <= cfg.universe.new_pools_pages; p++) {
    sources.push({ source: 'new', path: `/onchain/networks/${net}/new_pools?page=${p}` });
  }
  let added = 0;
  let failed = 0;
  for (const { source, path } of sources) {
    // One page that fails after its retries costs only that page, not the whole cycle.
    let body;
    try { body = await client.get(path); } catch (err) { failed++; log(`discovery page skipped: ${err.message}`); continue; }
    for (const item of body.data ?? []) {
      const pool = parsePool(item);
      if (!passesUniverse(pool, cfg.universe, source)) continue;
      upsertPool(db, pool, source, now);
      added++;
    }
  }
  return { added, failed };
}

async function snapshot(client, db, cfg, now, log) {
  const since = now - cfg.universe.track_days * DAY_MS;
  const deadBefore = now - (cfg.universe.drop_dead_after_hours ?? 24 * 7) * 60 * 60 * 1000;
  const watched = trackedPools(db, since, cfg.universe.max_tracked_pools, deadBefore);
  // Warnings made on already empty pools (before 9 Dec 2026) are out of the score, so their pools
  // are not worth an API call any more.
  const floor = cfg.rules.min_liquidity_at_warning_usd ?? 0;
  const graded = openSignals(db).filter((sig) => (sig.base_liquidity ?? 0) >= floor).map((sig) => sig.pool);
  const addresses = [...new Set([...watched, ...graded])];
  let written = 0;
  let failed = 0;
  for (const group of chunk(addresses, cfg.api.multi_chunk)) {
    // A failed batch leaves its pools without a fresh snapshot this cycle; the detector then
    // skips them as stale instead of judging old numbers.
    let body;
    try {
      body = await client.get(`/onchain/networks/${cfg.network}/pools/multi/${group.join(',')}`);
    } catch (err) { failed++; log(`snapshot batch skipped (${group.length} pools): ${err.message.slice(0, 120)}`); continue; }
    for (const item of body.data ?? []) {
      insertSnapshot(db, parseSnapshot(item, now));
      written++;
    }
  }
  return { tracked: addresses.length, written, addresses, failed };
}

export async function runCycle({ client, db, cfg, now = Date.now(), review, rpc = null, log = console.log }) {
  const { added: discovered, failed: pagesFailed } = await discover(client, db, cfg, now, log);
  const { tracked, written, addresses, failed: batchesFailed } = await snapshot(client, db, cfg, now, log);
  if (pagesFailed || batchesFailed) log(`cycle partial: ${pagesFailed} discovery pages and ${batchesFailed} snapshot batches skipped`);
  const found = await detect({ client, db, cfg, now, pools: addresses, review, rpc });
  const young = detectYoung({ db, cfg, now, eligible: found.eligible ?? [] });
  const r1only = detectR1Only({ db, cfg, now, eligible: found.eligible ?? [] });
  const graded = gradeAll({ db, cfg, now });
  return { discovered, poolsTracked: tracked, snapshots: written, signals: found.signals, vetoed: found.vetoed, funnel: found.funnel, young, r1only, graded };
}
