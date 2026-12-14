// Kalshi public market data (no auth required for reading market quotes).
// Series KXBTC15M = "BTC Up or Down - 15 minutes". YES = UP, NO = DOWN.
// These are EXCHANGE quotes. They are not Robinhood's displayed prices.

function dollars(m, field) {
  const d = m[`${field}_dollars`];
  if (d !== undefined && d !== null && d !== '') return Number(d);
  if (m[field] !== undefined && m[field] !== null) return Number(m[field]) / 100;
  return null;
}
const valid = (x) => Number.isFinite(x) && x > 0 && x < 1;

export function parseMarket(m, { candleEnd, maxSpread = 0.1 } = {}) {
  const upBid = dollars(m, 'yes_bid');
  const upAsk = dollars(m, 'yes_ask');
  const downBid = dollars(m, 'no_bid');
  const downAsk = dollars(m, 'no_ask');
  const last = dollars(m, 'last_price');
  const mid = (b, a) => (valid(b) && valid(a) ? (b + a) / 2 : null);

  let upPrice = mid(upBid, upAsk);
  let downPrice = mid(downBid, downAsk);
  let priceBasis = 'mid';
  if (upPrice == null && valid(last)) { upPrice = last; priceBasis = 'last'; }
  if (downPrice == null && upPrice != null) downPrice = 1 - upPrice;
  const upSpread = valid(upBid) && valid(upAsk) ? upAsk - upBid : null;
  const spreadOk = upSpread != null && upSpread <= maxSpread;
  const upPct = upPrice != null && downPrice != null && upPrice + downPrice > 0 ? (upPrice / (upPrice + downPrice)) * 100 : null;
  const closeTime = Date.parse(m.close_time);
  return {
    ticker: m.ticker,
    title: m.title || m.subtitle || '',
    closeTime: Number.isFinite(closeTime) ? closeTime : null,
    matched: candleEnd != null && Number.isFinite(closeTime) && Math.abs(closeTime - candleEnd) <= 90_000,
    strike: m.floor_strike ?? m.cap_strike ?? null,
    upBid, upAsk, downBid, downAsk, last, upPrice, downPrice, upPct, upSpread, spreadOk, priceBasis,
    status: m.status,
  };
}

export class KalshiMarket {
  constructor({ base, series, maxSpread, fetchImpl = fetch }) {
    this.base = base.replace(/\/$/, '');
    this.series = series;
    this.maxSpread = maxSpread;
    this.fetch = fetchImpl;
    this.label = `Kalshi ${series}`;
  }
  async get(path) {
    const r = await this.fetch(`${this.base}${path}`, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(`Kalshi HTTP ${r.status}`);
    return r.json();
  }
  async fetchForCandle(candleEnd) {
    const j = await this.get(`/markets?series_ticker=${encodeURIComponent(this.series)}&status=open&limit=50`);
    const markets = (j.markets || []).map((m) => parseMarket(m, { candleEnd, maxSpread: this.maxSpread }));
    if (!markets.length) return null;
    const match = markets.find((m) => m.matched);
    if (match) return match;
    markets.sort((a, b) => Math.abs((a.closeTime ?? Infinity) - candleEnd) - Math.abs((b.closeTime ?? Infinity) - candleEnd));
    return markets[0];
  }
  async fetchResult(ticker) {
    const j = await this.get(`/markets/${encodeURIComponent(ticker)}`);
    const r = (j.market || {}).result;
    return r === 'yes' ? 'UP' : r === 'no' ? 'DOWN' : null;
  }
}
