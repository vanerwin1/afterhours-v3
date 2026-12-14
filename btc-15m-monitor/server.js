import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './src/config.js';
import { PriceFeed } from './src/feeds.js';
import { KalshiMarket } from './src/kalshi.js';
import { Store } from './src/store.js';
import { Engine } from './src/engine.js';
import { computeStats } from './src/stats.js';

if (typeof WebSocket === 'undefined') {
  console.error('This app needs Node.js 22.4+ (built-in WebSocket client).');
  process.exit(1);
}

const store = new Store(config.dataDir);
const feed = new PriceFeed(config.feed);
let market = null;
if (config.marketSource === 'kalshi') {
  market = new KalshiMarket({ base: config.kalshiBase, series: config.kalshiSeries, maxSpread: config.maxSpread });
} else if (config.marketSource === 'robinhood') {
  console.warn('[market] MARKET_SOURCE=robinhood: Robinhood has no authorized public API for event-contract prices. Market data disabled; use manual entry.');
} else if (config.marketSource !== 'none') {
  console.warn(`[market] Unknown MARKET_SOURCE "${config.marketSource}"; market data disabled.`);
}
const engine = new Engine({ config, feed, market, store });

const clients = new Set();
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (event, data) => { for (const res of clients) send(res, event, data); };
engine.on('state', (s) => broadcast('state', s));
engine.on('observation', (o) => {
  broadcast('observation', o);
  console.log(`[observation] ${new Date(o.ts).toISOString()} ${o.source} ${o.label} favoring ${o.favoredSide} (${o.favoredPct}%) BTC ${o.btcPrice} ${o.remainingSec}s left`);
});
engine.on('resolved', (r) => broadcast('resolved', r));

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const publicDir = path.join(config.root, 'public');

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req, limit = 10_000) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > limit) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('Invalid JSON')); } });
  });
}
const csvCell = (v) => { if (v == null) return ''; const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      send(res, 'state', engine.snapshot(undefined, { includePath: true }));
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (url.pathname === '/api/state') return json(res, 200, engine.snapshot(undefined, { includePath: true }));
    if (url.pathname === '/api/observations') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 500, 5000);
      return json(res, 200, store.observations.slice(-limit).reverse());
    }
    if (url.pathname === '/api/candles') return json(res, 200, store.candles.slice(-500).reverse());
    if (url.pathname === '/api/stats') return json(res, 200, computeStats(store.observations, store.candles));
    if (url.pathname === '/api/export.csv') {
      const cols = ['id', 'ts', 'iso', 'candleStart', 'candleEnd', 'remainingSec', 'source', 'label', 'favoredSide', 'favoredPct', 'upPct', 'upPrice', 'downPrice',
        'marketTicker', 'btcPrice', 'candleOpen', 'openSource', 'close', 'closeSource', 'outcome', 'favoredWon', 'marketResult', 'feed'];
      const rows = store.observations.map((o) => cols.map((c) => csvCell(c === 'iso' ? new Date(o.ts).toISOString() : o[c])).join(','));
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="btc15m-observations.csv"' });
      return res.end([cols.join(','), ...rows].join('\n'));
    }
    if (url.pathname === '/api/manual' && req.method === 'POST') {
      const body = await readBody(req);
      try { return json(res, 200, engine.setManual(body)); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (url.pathname === '/api/manual' && req.method === 'DELETE') { engine.clearManual(); return json(res, 200, { ok: true }); }

    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(publicDir, rel));
    if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    json(res, 500, { error: String(e.message || e) });
  }
});

engine.start();
server.listen(config.port, config.host, () => {
  console.log(`BTC 15m monitor → http://${config.host}:${config.port}`);
  console.log(`  price feed: ${config.feed} | market source: ${market ? market.label : 'none'} | scan window: last ${config.scanWindowSec}s`);
  console.log(`  history file: ${store.file}`);
});

const shutdown = () => { store.flush(); engine.stop(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
setInterval(() => { for (const r of clients) r.write(': ping\n\n'); }, 20000);
