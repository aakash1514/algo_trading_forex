import type { IndicatorConfig } from '@forexedge/common/replay-indicators';
import { emaAlpha, emaNext, meanOf, populationStdDev, rawStochastic, rmaNext, rsiValue, trueRange } from './formulas';
import { assertExact, sourceScale, sourceValue, type PointBar } from './points';

// Every indicator over a whole array of bars at once, written for clarity: array in, one
// array per output line out, null where the indicator has no value yet (warm-up) or none
// at all (a flat stochastic range). The chart uses it when a full state arrives (load,
// reconnect, timeframe switch); stream.ts continues from there bar by bar, and the tests
// hold the two equal. Bars are oldest first; value i only reads bars 0..i.

export type Series = (number | null)[];
export type IndicatorValues = Record<string, Series>;

const blank = (length: number): Series => new Array<number | null>(length).fill(null);

// Mean of the first n defined inputs, then `next` for each later one (EMA and Wilder's RMA
// differ only in `next`). Leading nulls (an input still warming up, e.g. MACD for its
// signal line) are skipped; the first value is at the n-th defined input.
function smoothed(xs: Series, n: number, next: (prev: number, x: number) => number): Series {
  const out = blank(xs.length);
  const first = xs.findIndex((x) => x !== null);
  if (first < 0 || xs.length - first < n) return out;
  let seed = 0;
  for (let i = first; i < first + n; i += 1) seed += xs[i] as number;
  let prev = seed / n;
  out[first + n - 1] = prev;
  for (let i = first + n; i < xs.length; i += 1) {
    const x = xs[i];
    if (x === null) throw new Error('a smoothed input has a gap after its warm-up');
    prev = next(prev, x);
    out[i] = prev;
  }
  return out;
}

export const ema = (xs: Series, n: number): Series => smoothed(xs, n, (p, x) => emaNext(p, x, emaAlpha(n)));
export const rma = (xs: Series, n: number): Series => smoothed(xs, n, (p, x) => rmaNext(p, x, n));

// Sums of the n integers ending at each index (exact)
function windowSums(xs: number[], n: number): { sum: number; squares: bigint }[] {
  return xs.map((_, i) => {
    let sum = 0;
    let squares = 0n;
    for (let j = Math.max(0, i - n + 1); j <= i; j += 1) {
      sum += xs[j];
      squares += BigInt(xs[j]) * BigInt(xs[j]);
    }
    return { sum: assertExact(sum), squares };
  });
}

// The mean of each window of n values ending at i; null while warming up or if any is null
const windowMeans = (xs: Series, n: number): Series =>
  xs.map((_, i) => (i < n - 1 ? null : meanOf(xs.slice(i - n + 1, i + 1))));

export function computeBatch(config: IndicatorConfig, bars: readonly PointBar[], decimals: number): IndicatorValues {
  const price = 10 ** decimals;
  switch (config.type) {
    case 'SMA': {
      const { period: n, source } = config.settings;
      const div = sourceScale(source) * price;
      const sums = windowSums(bars.map((b) => sourceValue(b, source)), n);
      return { value: sums.map((w, i) => (i < n - 1 ? null : w.sum / (n * div))) };
    }
    case 'EMA': {
      const { period: n, source } = config.settings;
      const div = sourceScale(source) * price;
      return { value: ema(bars.map((b) => sourceValue(b, source)), n).map((v) => (v === null ? null : v / div)) };
    }
    case 'BB': {
      const { period: n, source, stdDev: k } = config.settings;
      const div = sourceScale(source) * price;
      const sums = windowSums(bars.map((b) => sourceValue(b, source)), n);
      const at = (i: number, sign: -1 | 0 | 1) => {
        if (i < n - 1) return null;
        const { sum, squares } = sums[i];
        return sign === 0 ? sum / (n * div) : (sum / n + sign * k * populationStdDev(n, sum, squares)) / div;
      };
      return {
        upper: bars.map((_, i) => at(i, 1)),
        middle: bars.map((_, i) => at(i, 0)),
        lower: bars.map((_, i) => at(i, -1)),
      };
    }
    case 'RSI': {
      // Wilder: changes from bar 1 on; average gain and loss seeded with the mean of the
      // first n changes, then RMA. The first value is at bar n.
      const { period: n, source } = config.settings;
      const xs = bars.map((b) => sourceValue(b, source));
      const gains: Series = xs.map((x, i) => (i === 0 ? null : Math.max(x - xs[i - 1], 0)));
      const losses: Series = xs.map((x, i) => (i === 0 ? null : Math.max(xs[i - 1] - x, 0)));
      const up = rma(gains, n);
      const down = rma(losses, n);
      return { value: up.map((g, i) => (g === null ? null : rsiValue(g, down[i] as number))) };
    }
    case 'MACD': {
      const { fastPeriod, slowPeriod, signalPeriod, source } = config.settings;
      const div = sourceScale(source) * price;
      const xs = bars.map((b) => sourceValue(b, source));
      const fast = ema(xs, fastPeriod);
      const slow = ema(xs, slowPeriod);
      const macd: Series = slow.map((s, i) => (s === null ? null : (fast[i] as number) - s));
      const signal = ema(macd, signalPeriod);
      return {
        macd: macd.map((m) => (m === null ? null : m / div)),
        signal: signal.map((s) => (s === null ? null : s / div)),
        histogram: signal.map((s, i) => (s === null ? null : ((macd[i] as number) - s) / div)),
      };
    }
    case 'ATR': {
      const { period: n } = config.settings;
      const tr = bars.map((b, i) => trueRange(b.high, b.low, i === 0 ? null : bars[i - 1].close));
      return { value: rma(tr, n).map((v) => (v === null ? null : v / price)) };
    }
    case 'STOCH': {
      // raw %K over kPeriod bars, %K = its mean over kSmoothing, %D = the mean of %K over dPeriod
      const { kPeriod, kSmoothing, dPeriod } = config.settings;
      const raw: Series = bars.map((b, i) => {
        if (i < kPeriod - 1) return null;
        const window = bars.slice(i - kPeriod + 1, i + 1);
        return rawStochastic(b.close, Math.min(...window.map((w) => w.low)), Math.max(...window.map((w) => w.high)));
      });
      const k = windowMeans(raw, kSmoothing);
      return { k, d: windowMeans(k, dPeriod) };
    }
  }
}
