// Coingecko API client. The key is sent only as a header and is never logged.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function maskSecret(text, secret) {
  if (!secret) return String(text);
  return String(text).split(secret).join('***');
}

export function createClient({ baseUrl, apiKey, minMsBetweenCalls = 250, retries = 3, fetchImpl = fetch }) {
  let lastCall = 0;
  const stats = { calls: 0, errors: 0 };

  async function throttle() {
    const wait = lastCall + minMsBetweenCalls - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
  }

  async function attempt(pathAndQuery) {
    await throttle();
    stats.calls++;
    try {
      const res = await fetchImpl(baseUrl + pathAndQuery, {
        headers: { accept: 'application/json', 'x-cg-pro-api-key': apiKey },
      });
      if (res.ok) return { ok: true, body: await res.json() };
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      return { ok: false, retryable, message: `HTTP ${res.status} for ${pathAndQuery}` };
    } catch (err) {
      return { ok: false, retryable: true, message: maskSecret(err.message, apiKey) };
    }
  }

  async function get(pathAndQuery) {
    let last;
    for (let i = 0; i <= retries; i++) {
      last = await attempt(pathAndQuery);
      if (last.ok) return last.body;
      stats.errors++;
      if (!last.retryable) break;
      if (i < retries) await sleep(1000 * 2 ** i);
    }
    throw new Error(last.message);
  }

  return { get, stats };
}
