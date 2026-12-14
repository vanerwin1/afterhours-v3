import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { classify } from '../src/ranges.js';
import { normCdf, estimateUpPct, realizedSigmaPerMinute } from '../src/model.js';
import { wilson, computeStats, assess } from '../src/stats.js';
import { parseMarket } from '../src/kalshi.js';
import { parseBinanceMessage, parseCoinbaseMessage } from '../src/feeds.js';
import { candleStart, PERIOD_MS } from '../src/candle.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';

test('classify maps favored probability to the 5 ranges and ignores the rest', () => {
  assert.equal(classify(50), null);
  assert.equal(classify(52), null);
  assert.deepEqual([classify(55).label, classify(55).favoredSide], ['55/45', 'UP']);
  assert.deepEqual([classify(38).label, classify(38).favoredSide], ['60/40', 'DOWN']);
  assert.equal(classify(67.4).label, '65/35');
  assert.equal(classify(67.5).label, '70/30');
  assert.equal(classify(77.5).label, '75/25');
  assert.equal(classify(77.6), null);
  assert.equal(classify(90), null);
  assert.equal(classify(NaN), null);
});

test('normal CDF and model estimate behave sensibly', () => {
  assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normCdf(1.96) - 0.975) < 1e-3);
  assert.equal(Math.round(estimateUpPct({ price: 100, open: 100, remainingMs: 60000, sigmaPerMin: 0.001 })), 50);
  const above = estimateUpPct({ price: 100.1, open: 100, remainingMs: 60000, sigmaPerMin: 0.001 });
  assert.ok(above > 80 && above < 90, String(above));
  assert.equal(estimateUpPct({ price: 100, open: null, remainingMs: 1, sigmaPerMin: 0.001 }), null);
  const closes = Array.from({ length: 30 }, (_, i) => ({ minute: i, price: 100 * (1 + (i % 2 ? 0.001 : 0)) }));
  assert.ok(realizedSigmaPerMinute(closes) > 0);
  assert.equal(realizedSigmaPerMinute(closes.slice(0, 5)), null);
});

test('wilson interval and assessment refuse to claim an edge on small samples', () => {
  const [lo, hi] = wilson(7, 10);
  assert.ok(lo < 0.7 && hi > 0.7);
  assert.equal(assess({ resolved: 10, winRate: 0.9, ci: wilson(9, 10), meanImplied: 0.6 }).code, 'insufficient');
  assert.equal(assess({ resolved: 100, winRate: 0.62, ci: wilson(62, 100), meanImplied: 0.6 }).code, 'consistent');
  assert.equal(assess({ resolved: 400, winRate: 0.8, ci: wilson(320, 400), meanImplied: 0.6 }).code, 'deviation');
});

test('kalshi parser handles dollar and cent fields, spreads and matching', () => {
  const end = Date.parse('2026-12-14T15:15:00Z');
  const q = parseMarket({ ticker: 'KXBTC15M-X', close_time: '2026-12-14T15:15:00Z', yes_bid_dollars: '0.6200', yes_ask_dollars: '0.6400', no_bid_dollars: '0.3600', no_ask_dollars: '0.3800' }, { candleEnd: end });
  assert.equal(q.matched, true);
  assert.ok(Math.abs(q.upPrice - 0.63) < 1e-9 && Math.abs(q.downPrice - 0.37) < 1e-9);
  assert.ok(Math.abs(q.upPct - 63) < 1e-9);
  assert.equal(q.spreadOk, true);
  const c = parseMarket({ ticker: 'K', close_time: '2026-12-14T15:30:00Z', yes_bid: 10, yes_ask: 90, last_price: 55 }, { candleEnd: end });
  assert.equal(c.matched, false);
  assert.equal(c.spreadOk, false);
  const none = parseMarket({ ticker: 'K', close_time: '2026-12-14T15:15:00Z', yes_bid: 0, yes_ask: 100 }, { candleEnd: end });
  assert.equal(none.upPct, null);
});

test('exchange message parsers', () => {
  assert.deepEqual(parseBinanceMessage(JSON.stringify({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', p: '101000.5', T: 123 } })), { type: 'tick', price: 101000.5, ts: 123 });
  const k = parseBinanceMessage(JSON.stringify({ data: { e: 'kline', E: 5, k: { t: 900000, o: '100', c: '101' } } }));
  assert.equal(k.type, 'candleOpen'); assert.equal(k.open, 100); assert.equal(k.start, 900000);
  assert.equal(parseCoinbaseMessage(JSON.stringify({ type: 'ticker', price: '99.5', time: '2026-01-01T00:00:00Z' })).price, 99.5);
  assert.equal(parseCoinbaseMessage(JSON.stringify({ type: 'subscriptions' })), null);
});

// ---------- engine end-to-end with a fake clock and a fake feed (test only) ----------
class FakeFeed extends EventEmitter {
  start() {} stop() {}
  status() { return { provider: 'fake', label: 'Fake', state: 'live' }; }
  async fetchCandle() { return null; }
  async fetchMinuteCloses() { return []; }
}

function makeEngine(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btc15m-'));
  const store = new Store(dir);
  let t = candleStart(Date.parse('2026-12-14T15:00:00Z'));
  const cfg = { scanWindowSec: 180, rangeTolerance: 2.5, maxSpread: 0.1, marketStaleMs: 10000, manualTtlMs: 30000, modelObservations: false, ...extra };
  const feed = new FakeFeed();
  const engine = new Engine({ config: cfg, feed, store, now: () => t, timers: false });
  feed.on('tick', (x) => engine.onTick(x));
  return { engine, store, feed, dir, clock: { get: () => t, set: (v) => (t = v) } };
}

test('scanner is idle before final 3 min, logs manual observations once per range, resolves at close', () => {
  const { engine, store, feed, clock } = makeEngine();
  const start = clock.get();
  feed.emit('tick', { price: 100000, ts: start + 100 });
  engine.loop();
  assert.equal(engine.current.open, 100000);

  // 10 minutes in: scanner idle — manual entry not logged
  clock.set(start + 10 * 60000);
  feed.emit('tick', { price: 100050, ts: clock.get() });
  engine.setManual({ upPrice: 62, downPrice: 39 });
  engine.loop();
  assert.equal(engine.isActive(), false);
  assert.equal(store.observations.length, 0);

  // 12:00 in: scanner activates (3:00 left)
  clock.set(start + 12 * 60000);
  engine.loop();
  assert.equal(engine.isActive(), true);
  // 13 minutes in: still active
  clock.set(start + 13 * 60000);
  engine.loop();
  assert.equal(engine.isActive(), true);
  engine.setManual({ upPrice: 62, downPrice: 39 });
  assert.equal(store.observations.length, 1);
  const o = store.observations[0];
  assert.equal(o.label, '60/40'); assert.equal(o.favoredSide, 'UP'); assert.equal(o.source, 'manual');
  assert.equal(o.upPrice, 0.62); assert.equal(o.remainingSec, 120);

  // same range again → no duplicate
  clock.set(clock.get() + 5000);
  engine.setManual({ upPrice: 0.61, downPrice: 0.40 });
  assert.equal(store.observations.length, 1);
  // new range → new observation
  engine.setManual({ upPrice: 71, downPrice: 30 });
  assert.equal(store.observations.length, 2);
  assert.equal(store.observations[1].label, '70/30');
  // out of range → ignored
  engine.setManual({ upPrice: 90, downPrice: 11 });
  assert.equal(store.observations.length, 2);

  // close below open → DOWN; favored UP loses
  clock.set(start + PERIOD_MS - 500);
  feed.emit('tick', { price: 99990, ts: clock.get() });
  clock.set(start + PERIOD_MS + 10);
  engine.loop();
  assert.equal(engine.current.start, start + PERIOD_MS);
  assert.ok(store.observations.every((x) => x.resolved && x.outcome === 'DOWN' && x.favoredWon === false));
  const cand = store.candles.find((c) => c.start === start);
  assert.equal(cand.outcome, 'DOWN'); assert.equal(cand.scannedFull, true);
  // next candle: fresh dedupe set, manual entry cleared
  assert.equal(engine.seen.size, 0); assert.equal(engine.manual, null);

  const stats = computeStats(store.observations, store.candles);
  const row = stats.sources.manual.find((r) => r.label === '60/40');
  assert.equal(row.resolved, 1); assert.equal(row.finishedDown, 1); assert.equal(row.assessment.code, 'insufficient');
  store.flush();
});

test('market quotes trigger observations only when matched, fresh and tight', () => {
  const { engine, store, feed, clock } = makeEngine();
  const start = clock.get();
  feed.emit('tick', { price: 100000, ts: start + 50 });
  clock.set(start + 13 * 60000); engine.loop();
  const base = { ticker: 'KXBTC15M-T', matched: true, spreadOk: true, upPct: 66, upPrice: 0.66, downPrice: 0.34 };
  engine.quote = { ...base, matched: false, ts: clock.get() }; engine.evaluate(clock.get());
  engine.quote = { ...base, spreadOk: false, ts: clock.get() }; engine.evaluate(clock.get());
  engine.quote = { ...base, ts: clock.get() - 20000 }; engine.evaluate(clock.get());
  assert.equal(store.observations.length, 0);
  engine.quote = { ...base, ts: clock.get() }; engine.evaluate(clock.get());
  assert.equal(store.observations.length, 1);
  assert.equal(store.observations[0].marketTicker, 'KXBTC15M-T');
  assert.equal(store.observations[0].label, '65/35');
  store.flush();
});

test('store persists and reloads history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btc15m-'));
  const s1 = new Store(dir); s1.addObservation({ id: 'a', ts: 1 }); s1.upsertCandle({ start: 0, outcome: 'UP' }); s1.flush();
  const s2 = new Store(dir);
  assert.equal(s2.observations.length, 1); assert.equal(s2.candles[0].outcome, 'UP');
});
