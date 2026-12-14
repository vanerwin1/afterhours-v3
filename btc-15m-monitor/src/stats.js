import { LEVELS, labelOf } from './ranges.js';

export const MIN_SAMPLE = 30;

export function wilson(k, n, z = 1.96) {
  if (n === 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

export function assess({ resolved, winRate, ci, meanImplied }) {
  if (resolved === 0) return { code: 'none', text: 'No resolved observations yet' };
  if (resolved < MIN_SAMPLE)
    return { code: 'insufficient', text: `Insufficient sample (n=${resolved} < ${MIN_SAMPLE}). No conclusion possible.` };
  if (meanImplied == null || !ci) return { code: 'descriptive', text: 'Descriptive only' };
  if (meanImplied >= ci[0] && meanImplied <= ci[1])
    return { code: 'consistent', text: 'Outcome rate consistent with implied probability. No evidence of an edge.' };
  const dir = winRate > meanImplied ? 'above' : 'below';
  return {
    code: 'deviation',
    text: `Outcome rate ${dir} implied probability (95% CI excludes it). Not proof of an edge: check fees, spread, settlement-source differences, correlated samples and multiple comparisons.`,
  };
}

export function computeStats(observations, candles = []) {
  const scannedCandles = candles.filter((c) => c.scannedFull).length;
  const sources = [...new Set(observations.map((o) => o.source))].sort();
  const out = { scannedCandles, sources: {} };
  for (const source of sources) {
    const rows = [];
    for (const L of LEVELS) {
      const obs = observations.filter((o) => o.source === source && o.bucket === L);
      const res = obs.filter((o) => o.resolved && (o.outcome === 'UP' || o.outcome === 'DOWN' || o.outcome === 'FLAT'));
      const up = res.filter((o) => o.outcome === 'UP').length;
      const down = res.filter((o) => o.outcome === 'DOWN').length;
      const flat = res.filter((o) => o.outcome === 'FLAT').length;
      const wins = res.filter((o) => o.favoredWon).length;
      const winRate = res.length ? wins / res.length : null;
      const ci = wilson(wins, res.length);
      const meanImplied = res.length ? res.reduce((s, o) => s + o.favoredPct / 100, 0) / res.length : null;
      const candleSet = new Set(obs.map((o) => o.candleStart));
      const ts = obs.map((o) => o.ts);
      rows.push({
        bucket: L,
        label: labelOf(L),
        observations: obs.length,
        candles: candleSet.size,
        candleFrequency: scannedCandles ? candleSet.size / scannedCandles : null,
        resolved: res.length,
        finishedUp: up,
        finishedDown: down,
        finishedFlat: flat,
        favoredWins: wins,
        winRate,
        ci,
        meanImplied,
        firstTs: ts.length ? Math.min(...ts) : null,
        lastTs: ts.length ? Math.max(...ts) : null,
        assessment: assess({ resolved: res.length, winRate, ci, meanImplied }),
      });
    }
    out.sources[source] = rows;
  }
  return out;
}
