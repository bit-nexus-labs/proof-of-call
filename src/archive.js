// Archive mode, from 29 Dec 2026: the agent has stopped and the stored market data is deleted,
// as the hackathon organisers asked. Only a static page with the final score is served.
import http from 'node:http';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const dataDir = process.env.DATA_DIR || path.join(root, 'data');

// The database held the Coingecko data (snapshots, token info, pools, warnings). The agent's
// wallet file in the same folder is kept.
for (const f of ['proof-of-call.db', 'proof-of-call.db-wal', 'proof-of-call.db-shm']) {
  const p = path.join(dataDir, f);
  if (existsSync(p)) {
    rmSync(p);
    console.log(`deleted ${f}`);
  }
}

const PUBLIC = path.join(root, 'public');
const FILES = {
  '/heroes.jpg': ['heroes.jpg', 'image/jpeg'],
  '/long-tail.jpg': ['long-tail.jpg', 'image/jpeg'],
};
const page = readFileSync(path.join(PUBLIC, 'archive.html'));

http.createServer((req, res) => {
  const p = new URL(req.url, 'http://local').pathname;
  if (p === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  if (p.startsWith('/api/')) {
    res.writeHead(410, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify({ archived: true, info: 'The agent stopped on 29 Dec 2026 and its data was deleted. See the page for the final score.' }));
  }
  const file = FILES[p];
  if (file) {
    res.writeHead(200, { 'content-type': file[1], 'cache-control': 'public, max-age=86400' });
    return res.end(readFileSync(path.join(PUBLIC, file[0])));
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(page);
}).listen(Number(process.env.PORT) || 3000, () => console.log('archive page up'));
