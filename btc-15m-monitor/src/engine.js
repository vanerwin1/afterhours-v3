import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { candleStart, PERIOD_MS, outcomeOf } from './candle.js';
import { classify, LEVELS } from './ranges.js';
import { estimateUpPct, realizedSigmaPerMinute } from './model.js';

export const SOURCE_LABELS = {
  market: 'Market-implied (exchange quote)',
  manual: 'Manually entered (your Robinhood screen)',
  model: 'Model estimate (independent, not market data)',
};

export class Engine extends EventEmitter {
  constructor({ config, feed, market = null, store, now = () => Date.now(), timers = true }) {
    super();
    this.cfg = config;
    this.feed = feed;
    this.market = market; // KalshiMarket or null
    this.store = store;
    this.now = now;
    this.timers = timers;
    this.current = null;
    this.lastPrice = null;
    this.minuteCloses = [];
    this.sigma = null;
    this.quote = null;
    this.marketStatus = market ? { state: 'starting', message: '' } : { state: 'disabled', message: 'No authorized market-data source configured' };
    this.manual = null;
    this.seen = new Set();
    this.lastEval = 0;
    this.lastBroadcast = 0;
    this.nextMarketPoll = 0;
    this.polling = false;
    this.feedStatus = feed?.status?.() ?? null;
  }

  start() {
    this.feed.on('tick', (t) => this.onTick(t));
    this.feed.on('candleOpen', (c) => this.onCandleOpen(c));
    this.feed.on('status', (s) => { this.feedStatus = s; });
    this.feed.start();
    this.timer = setInterval(() => this.loop(), 250);
    this.bootstrapVol();
    this.reconcilePending();
  }
  stop() { clearInterval(this.timer); this.feed.stop?.(); }

  async bootstrapVol() {
    for (let i = 0; i < 5; i++) {
      try {
        const rows = await this.feed.fetchMinuteCloses(90);
        const have = new Set(this.minuteCloses.map((m) => m.minute));
        this.minuteCloses = [...rows.filter((r) => !have.has(r.minute)), ...this.minuteCloses].sort((a, b) => a.minute - b.minute).slice(-120);
        this.sigma = realizedSigmaPerMinute(this.minuteCloses);
        return;
      } catch { await new Promise((r) => setTimeout(r, 3000 * (i + 1))); }
    }
  }

  // ---- candle lifecycle ----
  newCandle(start) {
    return { start, end: start + PERIOD_MS, open: null, openSource: null, lastPrice: null, high: null, low: null,
      path: [], scanStartedAt: null, scannedFull: false, feedSource: this.feedStatus?.provider ?? null };
  }

  ensureCandle(t) {
    const start = candleStart(t);
    if (!this.current) { this.current = this.newCandle(start); this.requestOpen(start); return; }
    if (start > this.current.start) {
      const prev = this.current;
      this.current = this.newCandle(start);
      this.seen = new Set();
      this.manual = null;
      this.quote = null;
      // Carry last known price as provisional open until the exchange confirms it.
      if (prev.lastPrice != null && start === prev.end) { this.current.open = prev.lastPrice; this.current.openSource = 'prev-close (provisional)'; }
      this.finalize(prev);
      this.requestOpen(start);
    }
  }

  async requestOpen(start) {
    if (!this.timers) return;
    for (let i = 0; i < 6; i++) {
      if (!this.current || this.current.start !== start) return;
      if (this.current.openSource === 'exchange') return;
      try {
        const c = await this.feed.fetchCandle(start);
        if (c && c.open > 0 && this.current?.start === start) { this.setOpen(c.open, 'exchange'); return; }
      } catch {}
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }

  setOpen(open, source) {
    this.current.open = open;
    this.current.openSource = source;
  }

  onCandleOpen({ start, open }) {
    if (this.current && start === this.current.start) {
      if (this.current.openSource !== 'exchange') this.setOpen(open, 'exchange');
    }
  }

  onTick({ price, ts }) {
    this.ensureCandle(Math.max(ts, this.current?.start ?? 0));
    const c = this.current;
    if (ts < c.start) return; // late trade belonging to the previous candle
    this.lastPrice = price;
    c.lastPrice = price;
    c.high = c.high == null ? price : Math.max(c.high, price);
    c.low = c.low == null ? price : Math.min(c.low, price);
    if (c.open == null) { c.open = price; c.openSource = ts - c.start < 5000 ? 'first-tick' : 'first-seen (approx)'; }
    const last = c.path[c.path.length - 1];
    if (!last || ts - last[0] >= 2000) c.path.push([ts, price]);
    const minute = Math.floor(ts / 60000);
    const lm = this.minuteCloses[this.minuteCloses.length - 1];
    if (lm && lm.minute === minute) lm.price = price;
    else if (!lm || minute > lm.minute) {
      this.minuteCloses.push({ minute, price });
      if (this.minuteCloses.length > 120) this.minuteCloses.shift();
      this.sigma = realizedSigmaPerMinute(this.minuteCloses) ?? this.sigma;
    }
  }

  finalize(c) {
    const record = {
      start: c.start, end: c.end, open: c.open, close: c.lastPrice, openSource: c.openSource, closeSource: 'last-tick',
      outcome: c.open != null && c.lastPrice != null ? outcomeOf(c.open, c.lastPrice) : null,
      scannedFull: c.scannedFull, feedSource: c.feedSource,
      observations: this.store.observations.filter((o) => o.candleStart === c.start).length,
    };
    this.store.upsertCandle(record);
    this.resolveCandle(record);
    if (this.timers) {
      setTimeout(() => this.verifyCandle(c.start), 4000);
      for (const d of [60_000, 180_000, 600_000]) setTimeout(() => this.fetchMarketResults(c.start), d);
    }
  }

  resolveCandle(rec) {
    const changed = [];
    for (const o of this.store.observations) {
      if (o.candleStart !== rec.start) continue;
      if (rec.outcome == null) { o.resolved = false; o.resolveNote = 'no price data at close'; continue; }
      o.resolved = true;
      o.close = rec.close;
      o.closeOpen = rec.open;
      o.closeSource = rec.closeSource;
      o.outcome = rec.outcome;
      o.favoredWon = o.outcome === o.favoredSide;
      changed.push(o);
    }
    this.store.scheduleSave();
    if (changed.length) this.emit('resolved', { candleStart: rec.start, outcome: rec.outcome, count: changed.length });
  }

  async verifyCandle(start, attempt = 0) {
    try {
      const c = await this.feed.fetchCandle(start);
      if (c && c.closed) {
        const rec = this.store.candles.find((x) => x.start === start) || { start, end: start + PERIOD_MS };
        const upd = { ...rec, open: c.open, close: c.close, openSource: 'exchange', closeSource: 'exchange', outcome: outcomeOf(c.open, c.close), feedSource: c.source };
        this.store.upsertCandle(upd);
        this.resolveCandle(upd);
        return;
      }
    } catch {}
    if (attempt < 5 && this.timers) setTimeout(() => this.verifyCandle(start, attempt + 1), 10_000 * (attempt + 1));
  }

  // On startup, re-verify any recent candles whose observations never got an exchange-confirmed close.
  reconcilePending() {
    const pending = new Set(this.store.observations.filter((o) => o.closeSource !== 'exchange').map((o) => o.candleStart));
    const cutoff = this.now() - 2 * 24 * 3600 * 1000;
    let i = 0;
    for (const start of pending) {
      if (start + PERIOD_MS > this.now() || start < cutoff) continue;
      setTimeout(() => this.verifyCandle(start, 4), 2000 + i++ * 500);
    }
  }

  async fetchMarketResults(start) {
    if (!this.market) return;
    const tickers = [...new Set(this.store.observations.filter((o) => o.candleStart === start && o.marketTicker && !o.marketResult).map((o) => o.marketTicker))];
    for (const t of tickers) {
      try {
        const r = await this.market.fetchResult(t);
        if (!r) continue;
        for (const o of this.store.observations) if (o.marketTicker === t) o.marketResult = r;
        this.store.scheduleSave();
      } catch {}
    }
  }

  // ---- market polling ----
  async pollMarket() {
    if (!this.market || this.polling || !this.current) return;
    this.polling = true;
    const end = this.current.end;
    try {
      const q = await this.market.fetchForCandle(end);
      if (!q) { this.marketStatus = { state: 'no-market', message: 'No open market found for this series' }; this.quote = null; }
      else {
        this.quote = { ...q, ts: this.now() };
        this.marketStatus = q.matched
          ? { state: 'ok', message: q.spreadOk ? '' : `Spread too wide (${q.upSpread == null ? 'no two-sided quote' : (q.upSpread * 100).toFixed(0) + '¢'}) — observations suppressed` }
          : { state: 'mismatch', message: `Open market ${q.ticker} does not close at this candle's end` };
      }
    } catch (e) {
      this.marketStatus = { state: 'error', message: String(e.message || e) };
    } finally { this.polling = false; }
  }

  setManual({ upPrice, downPrice }) {
    const norm = (v) => { v = Number(v); if (!Number.isFinite(v)) return null; if (v > 1) v /= 100; return v > 0 && v < 1 ? v : null; };
    const u = norm(upPrice), d = norm(downPrice);
    if (u == null || d == null) throw new Error('Enter UP and DOWN prices as cents (1–99) or dollars (0.01–0.99)');
    this.manual = { upPrice: u, downPrice: d, upPct: (u / (u + d)) * 100, ts: this.now(), candleStart: this.current?.start };
    if (this.isActive()) this.evaluate(this.now());
    return this.manual;
  }
  clearManual() { this.manual = null; }

  // ---- scanner ----
  remaining(t = this.now()) { return this.current ? this.current.end - t : null; }
  isActive(t = this.now()) { const r = this.remaining(t); return r != null && r > 0 && r <= this.cfg.scanWindowSec * 1000; }

  modelUpPct(t = this.now()) {
    const c = this.current;
    if (!c || this.sigma == null) return null;
    return estimateUpPct({ price: c.lastPrice, open: c.open, remainingMs: c.end - t, sigmaPerMin: this.sigma });
  }

  readings(t = this.now()) {
    const out = [];
    const c = this.current;
    const q = this.quote;
    if (q && q.matched && q.spreadOk && q.upPct != null && t - q.ts <= this.cfg.marketStaleMs) {
      out.push({ source: 'market', upPct: q.upPct, upPrice: q.upPrice, downPrice: q.downPrice, marketTicker: q.ticker, sourceDetail: this.market?.label });
    }
    const m = this.manual;
    if (m && m.candleStart === c?.start && t - m.ts <= this.cfg.manualTtlMs) {
      out.push({ source: 'manual', upPct: m.upPct, upPrice: m.upPrice, downPrice: m.downPrice, sourceDetail: 'Entered by user' });
    }
    if (this.cfg.modelObservations) {
      const p = this.modelUpPct(t);
      if (p != null) out.push({ source: 'model', upPct: p, upPrice: null, downPrice: null, sourceDetail: `Random-walk model, σ=${(this.sigma * 100).toFixed(3)}%/min` });
    }
    return out;
  }

  evaluate(t) {
    const c = this.current;
    if (!c || c.open == null || c.lastPrice == null) return [];
    const created = [];
    for (const r of this.readings(t)) {
      const cls = classify(r.upPct, this.cfg.rangeTolerance);
      if (!cls) continue;
      const key = `${r.source}|${cls.bucket}|${cls.favoredSide}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      const o = {
        id: randomUUID(), ts: t, candleStart: c.start, candleEnd: c.end, remainingSec: Math.round((c.end - t) / 1000),
        source: r.source, sourceLabel: SOURCE_LABELS[r.source], sourceDetail: r.sourceDetail,
        bucket: cls.bucket, label: cls.label, favoredSide: cls.favoredSide, favoredPct: Number(cls.favoredPct.toFixed(2)),
        upPct: Number(r.upPct.toFixed(2)), upPrice: r.upPrice, downPrice: r.downPrice, marketTicker: r.marketTicker ?? null,
        btcPrice: c.lastPrice, candleOpen: c.open, openSource: c.openSource, feed: this.feedStatus?.provider ?? null,
        resolved: false,
      };
      this.store.addObservation(o);
      created.push(o);
      this.emit('observation', o);
    }
    return created;
  }

  loop() {
    const t = this.now();
    this.ensureCandle(t);
    const c = this.current;
    const rem = c.end - t;
    const active = this.isActive(t);
    if (active && c.scanStartedAt == null) {
      c.scanStartedAt = t;
      c.scannedFull = rem >= this.cfg.scanWindowSec * 1000 - 3000;
    }
    if (active && t - this.lastEval >= 1000) { this.lastEval = t; this.evaluate(t); }
    if (this.market && t >= this.nextMarketPoll) {
      this.nextMarketPoll = t + (active || rem > PERIOD_MS - 30_000 || rem <= (this.cfg.scanWindowSec + 30) * 1000 ? 2000 : 15000);
      this.pollMarket();
    }
    if (t - this.lastBroadcast >= 500) { this.lastBroadcast = t; this.emit('state', this.snapshot(t)); }
  }

  snapshot(t = this.now(), { includePath = false } = {}) {
    const c = this.current;
    const rem = c ? c.end - t : null;
    const active = this.isActive(t);
    const modelPct = this.modelUpPct(t);
    const q = this.quote;
    return {
      now: t,
      candle: c && {
        start: c.start, end: c.end, open: c.open, openSource: c.openSource, price: c.lastPrice, high: c.high, low: c.low,
        change: c.open != null && c.lastPrice != null ? c.lastPrice - c.open : null,
        changePct: c.open && c.lastPrice != null ? ((c.lastPrice - c.open) / c.open) * 100 : null,
        ...(includePath ? { path: c.path } : {}),
      },
      remainingMs: rem,
      scanner: { active, windowSec: this.cfg.scanWindowSec, startsInMs: active ? 0 : Math.max(0, rem - this.cfg.scanWindowSec * 1000) },
      feed: this.feed.status ? this.feed.status() : this.feedStatus,
      market: {
        enabled: !!this.market, label: this.market?.label ?? null, status: this.marketStatus,
        quote: q && { ...q, ageMs: t - q.ts, classification: classify(q.upPct, this.cfg.rangeTolerance), usable: q.matched && q.spreadOk && t - q.ts <= this.cfg.marketStaleMs },
      },
      manual: this.manual && { ...this.manual, ageMs: t - this.manual.ts, expired: t - this.manual.ts > this.cfg.manualTtlMs || this.manual.candleStart !== c?.start,
        classification: classify(this.manual.upPct, this.cfg.rangeTolerance) },
      model: { upPct: modelPct, sigmaPerMin: this.sigma, ready: modelPct != null, classification: classify(modelPct, this.cfg.rangeTolerance), logged: this.cfg.modelObservations },
      config: { levels: LEVELS, tolerance: this.cfg.rangeTolerance, scanWindowSec: this.cfg.scanWindowSec, maxSpread: this.cfg.maxSpread },
      seenThisCandle: [...this.seen],
      totals: { observations: this.store.observations.length, candles: this.store.candles.length },
    };
  }
}
