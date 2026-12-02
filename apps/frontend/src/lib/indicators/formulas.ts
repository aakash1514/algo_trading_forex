// One-line formulas shared by batch.ts and stream.ts. Each is a single expression, so both
// implementations do the same float operations in the same order and agree to the bit;
// what differs between them (and what the tests compare) is how they walk the bars: seeds,
// warm-up, windows and the current bar.

// EMA step, α = 2 / (n + 1)
export const emaAlpha = (n: number): number => 2 / (n + 1);
export const emaNext = (prev: number, x: number, alpha: number): number => alpha * x + (1 - alpha) * prev;

// Wilder's smoothing (RMA): ((n - 1) x previous + x) / n
export const rmaNext = (prev: number, x: number, n: number): number => (prev * (n - 1) + x) / n;

// True range in points; the first bar (no previous close) is high - low
export const trueRange = (high: number, low: number, prevClose: number | null): number =>
  prevClose === null ? high - low : Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));

// RSI from Wilder's average gain and loss: no loss is 100, no gain is 0 (as TradingView)
export const rsiValue = (avgGain: number, avgLoss: number): number =>
  avgLoss === 0 ? 100 : avgGain === 0 ? 0 : 100 - 100 / (1 + avgGain / avgLoss);

// Population standard deviation from the exact sums of a window of n integers:
// sqrt(n·Σx² − (Σx)²) / n. The numerator is a BigInt (n·Σx² passes 2^53 for gold), so the
// variance is exact and only the square root rounds.
export const populationStdDev = (n: number, sum: number, sumSquares: bigint): number =>
  Math.sqrt(Number(BigInt(n) * sumSquares - BigInt(sum) * BigInt(sum))) / n;

// Raw stochastic %K; a flat range has no defined value (blank, never a made-up 50)
export const rawStochastic = (close: number, lowest: number, highest: number): number | null =>
  highest === lowest ? null : (100 * (close - lowest)) / (highest - lowest);

// The mean of a window of floats summed oldest first; null if any is blank
export const meanOf = (values: readonly (number | null)[]): number | null => {
  let sum = 0;
  for (const v of values) {
    if (v === null) return null;
    sum += v;
  }
  return sum / values.length;
};
