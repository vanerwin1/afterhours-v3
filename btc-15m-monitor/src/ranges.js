// Probability ranges of interest, expressed as the favored side's implied probability.
// 55 => "55/45", ..., 75 => "75/25". Each level covers [level - tol, level + tol);
// the top level also includes its upper edge. Anything else is ignored.
export const LEVELS = [55, 60, 65, 70, 75];

export const labelOf = (level) => `${level}/${100 - level}`;

export function classify(upPct, tolerance = 2.5) {
  if (!Number.isFinite(upPct) || upPct < 0 || upPct > 100) return null;
  const favoredSide = upPct > 50 ? 'UP' : upPct < 50 ? 'DOWN' : null;
  if (!favoredSide) return null;
  const favoredPct = Math.max(upPct, 100 - upPct);
  for (let i = 0; i < LEVELS.length; i++) {
    const L = LEVELS[i];
    const lo = L - tolerance;
    const hi = L + tolerance;
    const isTop = i === LEVELS.length - 1;
    if (favoredPct >= lo && (favoredPct < hi || (isTop && favoredPct <= hi))) {
      return { bucket: L, label: labelOf(L), favoredSide, favoredPct };
    }
  }
  return null;
}
