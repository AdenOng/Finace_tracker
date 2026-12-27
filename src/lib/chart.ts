/** Axis labels: 1.2K, 35K. */
export const compactNumber = new Intl.NumberFormat("en-SG", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** Three or four round values spanning [min, max]. */
export function niceTicks(min: number, max: number) {
  const span = max - min || Math.abs(max) || 1;
  const raw = span / 3;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step =
    [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ??
    10 * power;
  const low = Math.floor(min / step) * step;
  const high = Math.ceil(max / step) * step;
  const count = Math.min(6, Math.round((high - low) / step) + 1);
  return [...new Set(Array.from({ length: count }, (_, i) => low + i * step))];
}
