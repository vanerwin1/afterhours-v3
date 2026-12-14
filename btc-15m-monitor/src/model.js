// Independent probability estimate — NOT market data.
// Driftless log-normal random walk: P(close > open) = Φ( ln(P/O) / (σ√τ) ),
// σ = realized per-minute volatility from recent 1-minute closes, τ = minutes remaining.
// Approximation only: ignores drift, fat tails, and settlement averaging rules.

export function normCdf(x) {
  // Abramowitz & Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t *
    Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export function realizedSigmaPerMinute(minuteCloses) {
  // minuteCloses: [{minute, price}] ascending; only consecutive minutes count.
  const rets = [];
  for (let i = 1; i < minuteCloses.length; i++) {
    const a = minuteCloses[i - 1];
    const b = minuteCloses[i];
    if (b.minute - a.minute === 1 && a.price > 0 && b.price > 0) rets.push(Math.log(b.price / a.price));
  }
  const recent = rets.slice(-60);
  if (recent.length < 10) return null;
  const meanSq = recent.reduce((s, r) => s + r * r, 0) / recent.length;
  return Math.sqrt(meanSq);
}

export function estimateUpPct({ price, open, remainingMs, sigmaPerMin }) {
  if (!(price > 0) || !(open > 0) || !(sigmaPerMin > 0)) return null;
  const tauMin = Math.max(remainingMs / 1000, 1) / 60;
  const z = Math.log(price / open) / (sigmaPerMin * Math.sqrt(tauMin));
  return normCdf(z) * 100;
}
