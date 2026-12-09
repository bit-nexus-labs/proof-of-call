// Run by the small cron service every 15 minutes: wakes the web service and asks it to collect.
// The web service decides whether a run is due, so calling this too often does no harm.

const url = process.env.TICK_URL;
if (!url) {
  console.error('TICK_URL is not set');
  process.exit(1);
}

try {
  const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(90_000) });
  console.log(`tick ${res.status}: ${await res.text()}`);
  if (!res.ok) process.exit(1);
} catch (err) {
  console.error(`tick failed: ${err.message}`);
  process.exit(1);
}
