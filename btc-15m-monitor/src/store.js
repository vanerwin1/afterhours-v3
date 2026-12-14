import fs from 'node:fs';
import path from 'node:path';

// Simple durable JSON store: observations + per-candle records. Atomic write via rename.
export class Store {
  constructor(dataDir, { file = 'history.json', maxCandles = 20000 } = {}) {
    this.file = path.join(dataDir, file);
    this.maxCandles = maxCandles;
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = { version: 1, observations: [], candles: [] };
    if (fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this.data.observations = parsed.observations || [];
        this.data.candles = parsed.candles || [];
      } catch (e) {
        const bad = `${this.file}.corrupt-${Date.now()}`;
        fs.renameSync(this.file, bad);
        console.error(`[store] could not parse history; moved to ${bad}`);
      }
    }
    this.saveTimer = null;
  }
  get observations() { return this.data.observations; }
  get candles() { return this.data.candles; }

  addObservation(o) { this.data.observations.push(o); this.scheduleSave(); }

  upsertCandle(c) {
    const i = this.data.candles.findIndex((x) => x.start === c.start);
    if (i >= 0) this.data.candles[i] = { ...this.data.candles[i], ...c };
    else this.data.candles.push(c);
    if (this.data.candles.length > this.maxCandles) this.data.candles.splice(0, this.data.candles.length - this.maxCandles);
    this.scheduleSave();
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveNow(); }, 300);
  }
  saveNow() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
  flush() { if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; } this.saveNow(); }
}
