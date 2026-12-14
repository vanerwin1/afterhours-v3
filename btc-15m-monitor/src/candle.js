export const PERIOD_MS = 15 * 60 * 1000;
export const candleStart = (ts) => Math.floor(ts / PERIOD_MS) * PERIOD_MS;
export const candleEnd = (ts) => candleStart(ts) + PERIOD_MS;
export const remainingMs = (ts) => candleEnd(ts) - ts;
export const outcomeOf = (open, close) => (close > open ? 'UP' : close < open ? 'DOWN' : 'FLAT');
