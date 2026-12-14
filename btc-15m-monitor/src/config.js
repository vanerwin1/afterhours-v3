import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export const config = {
  root,
  host: env.HOST || '127.0.0.1',
  port: num(env.PORT, 8787),
  // auto | binance | binanceus | coinbase
  feed: env.FEED || 'auto',
  // kalshi | none   (robinhood: no authorized API exists — see README)
  marketSource: env.MARKET_SOURCE || 'kalshi',
  kalshiBase: env.KALSHI_API_BASE || 'https://api.elections.kalshi.com/trade-api/v2',
  kalshiSeries: env.KALSHI_SERIES || 'KXBTC15M',
  scanWindowSec: num(env.SCAN_WINDOW_SEC, 180),
  rangeTolerance: num(env.RANGE_TOLERANCE, 2.5),
  maxSpread: num(env.MAX_SPREAD, 0.10),
  marketStaleMs: num(env.MARKET_STALE_MS, 10000),
  manualTtlMs: num(env.MANUAL_TTL_MS, 30000),
  modelObservations: env.MODEL_OBSERVATIONS !== 'false',
  dataDir: env.DATA_DIR || path.join(root, 'data'),
};
