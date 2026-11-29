/** lo 以上 hi 以下に収める。lo > hi なら入れ替える */
export function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(lo) || !Number.isFinite(hi)) {
    throw new Error("value, lo, and hi must be finite numbers");
  }
  const min = lo < hi ? lo : hi;
  const max = lo < hi ? hi : lo;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
