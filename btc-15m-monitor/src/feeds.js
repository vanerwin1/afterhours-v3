import { EventEmitter } from 'node:events';
import { PERIOD_MS } from './candle.js';

// Public exchange market-data feeds (no authentication, documented public endpoints).
export const PROVIDERS = {
  binance: {
    label: 'Binance BTC/USDT', kind: 'binance',
    ws: 'wss://stream.binance.com:9443/stream?streams=btcusdt@aggTrade/btcusdt@kline_15m',
    rest: 'https://api.binance.com',
  },
  binanceus: {
    label: 'Binance.US BTC/USDT', kind: 'binance',
    ws: 'wss://stream.binance.us:9443/stream?streams=btcusdt@aggTrade/btcusdt@kline_15m',
    rest: 'https://api.binance.us',
  },
  coinbase: {
    label: 'Coinbase BTC-USDT', kind: 'coinbase',
    ws: 'wss://ws-feed.exchange.coinbase.com',
    rest: 'https://api.exchange.coinbase.com',
  },
};

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'btc-15m-monitor/0.1' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

// Pure message parsers (exported for tests)
export function parseBinanceMessage(raw) {
  const msg = JSON.parse(raw);
  const d = msg.data || msg;
  if (d.e === 'aggTrade') return { type: 'tick', price: Number(d.p), ts: Number(d.T) };
  if (d.e === 'kline' && d.k) return { type: 'candleOpen', start: Number(d.k.t), open: Number(d.k.o), price: Number(d.k.c), ts: Number(d.E) };
  return null;
}
export function parseCoinbaseMessage(raw) {
  const d = JSON.parse(raw);
  if (d.type === 'ticker' && d.price) return { type: 'tick', price: Number(d.price), ts: Date.parse(d.time) || Date.now() };
  if (d.type === 'error') return { type: 'error', message: d.message };
  return null;
}

export class PriceFeed extends EventEmitter {
  constructor(choice = 'auto') {
    super();
    this.order = choice === 'auto' ? ['binance', 'binanceus', 'coinbase'] : [choice];
    for (const p of this.order) if (!PROVIDERS[p]) throw new Error(`Unknown FEED "${p}"`);
    this.idx = 0;
    this.failures = 0;
    this.ws = null;
    this.lastTickAt = 0;
    this.state = 'idle';
    this.message = '';
    this.stopped = false;
  }
  get providerKey() { return this.order[this.idx]; }
  get provider() { return PROVIDERS[this.providerKey]; }
  status() {
    return { provider: this.providerKey, label: this.provider.label, state: this.state, message: this.message,
      lastTickAgoMs: this.lastTickAt ? Date.now() - this.lastTickAt : null };
  }
  setState(state, message = '') { this.state = state; this.message = message; this.emit('status', this.status()); }

  start() {
    this.connect();
    this.watchdog = setInterval(() => {
      if (this.state === 'live' && Date.now() - this.lastTickAt > 20000) {
        this.setState('stale', 'No ticks for 20s; reconnecting');
        try { this.ws?.close(); } catch {}
      }
    }, 5000);
  }
  stop() { this.stopped = true; clearInterval(this.watchdog); clearTimeout(this.connectTimer); try { this.ws?.close(); } catch {} }

  connect() {
    if (this.stopped) return;
    const p = this.provider;
    this.setState('connecting', p.label);
    let gotTick = false;
    let ws;
    try { ws = new WebSocket(p.ws); } catch (e) { return this.onFail(String(e)); }
    this.ws = ws;
    const firstTickTimer = setTimeout(() => { if (!gotTick) { try { ws.close(); } catch {} } }, 12000);
    ws.onopen = () => {
      if (p.kind === 'coinbase') ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USDT'], channels: ['ticker'] }));
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = p.kind === 'binance' ? parseBinanceMessage(ev.data) : parseCoinbaseMessage(ev.data); } catch { return; }
      if (!m) return;
      if (m.type === 'error') { this.message = m.message; return; }
      if (m.type === 'tick' && m.price > 0) {
        if (!gotTick) { gotTick = true; this.failures = 0; this.setState('live', p.label); }
        this.lastTickAt = Date.now();
        this.emit('tick', { price: m.price, ts: m.ts, source: this.providerKey });
      } else if (m.type === 'candleOpen' && m.open > 0) {
        this.emit('candleOpen', { start: m.start, open: m.open, source: this.providerKey });
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      clearTimeout(firstTickTimer);
      if (this.ws !== ws) return;
      this.onFail(gotTick ? 'connection closed' : 'could not connect / no data');
    };
  }

  onFail(reason) {
    if (this.stopped) return;
    this.failures++;
    // Switch provider (auto mode) after repeated failures on the current one.
    if (this.order.length > 1 && this.failures >= 2) { this.idx = (this.idx + 1) % this.order.length; this.failures = 0; }
    const delay = Math.min(1000 * 2 ** this.failures, 15000);
    this.setState('reconnecting', `${reason}; retrying ${this.provider.label} in ${Math.round(delay / 1000)}s`);
    this.connectTimer = setTimeout(() => this.connect(), delay);
  }

  // Official 15-minute candle (open/close) from the active exchange's REST API.
  async fetchCandle(startMs) {
    const p = this.provider;
    if (p.kind === 'binance') {
      const rows = await getJson(`${p.rest}/api/v3/klines?symbol=BTCUSDT&interval=15m&startTime=${startMs}&limit=1`);
      const r = rows.find((x) => Number(x[0]) === startMs);
      if (!r) return null;
      return { open: Number(r[1]), close: Number(r[4]), closed: Date.now() > Number(r[6]), source: this.providerKey };
    }
    const s = new Date(startMs).toISOString();
    const e = new Date(startMs + PERIOD_MS).toISOString();
    const rows = await getJson(`${p.rest}/products/BTC-USDT/candles?granularity=900&start=${s}&end=${e}`);
    const r = rows.find((x) => Number(x[0]) * 1000 === startMs);
    if (!r) return null;
    return { open: Number(r[3]), close: Number(r[4]), closed: Date.now() > startMs + PERIOD_MS, source: this.providerKey };
  }

  // Recent 1-minute closes for volatility bootstrap: [{minute, price}] ascending.
  async fetchMinuteCloses(limit = 90) {
    const p = this.provider;
    if (p.kind === 'binance') {
      const rows = await getJson(`${p.rest}/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=${limit}`);
      return rows.map((r) => ({ minute: Math.floor(Number(r[0]) / 60000), price: Number(r[4]) }));
    }
    const rows = await getJson(`${p.rest}/products/BTC-USDT/candles?granularity=60`);
    return rows.slice(0, limit).reverse().map((r) => ({ minute: Math.floor(Number(r[0]) / 60), price: Number(r[4]) }));
  }
}
