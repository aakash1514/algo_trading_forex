/** @jest-environment node */
// The indicator maths against independent references, on real Dukascopy bars only:
//   - values worked out by hand from the first bars of the recorded EUR/USD 1m state
//     (2022-03-16 09:38 UTC on; the arithmetic is written next to each), and
//   - technicalindicators@3.1.0 (MIT, a widely used TA library; a devDependency used by
//     this spec only) on 501 bars of each of 4 recorded states (EUR/USD 1m, XAU/USD 1h,
//     USD/JPY 1h, GBP/USD 15m).
// Each block states the definition ForexEdge uses. Where the library's definition differs,
// ours is kept and the difference is written in that block.
import { ATR, BollingerBands, EMA, MACD, RSI, SMA, Stochastic } from 'technicalindicators';
import { defaultIndicator, type IndicatorConfig, type IndicatorType } from '@forexedge/common/replay-indicators';
import { computeBatch, type Series } from './batch';
import { REAL, realBars } from './__test__/real-bars';

const ID = '00000000-0000-4000-8000-000000000001';
const config = (type: IndicatorType, settings: Record<string, unknown> = {}): IndicatorConfig => {
  const d = defaultIndicator(type, ID);
  return { ...d, settings: { ...d.settings, ...settings } } as IndicatorConfig;
};

const eurusd = realBars('state-calendar-before');
const run = (type: IndicatorType, settings: Record<string, unknown>, bars = eurusd) =>
  computeBatch(config(type, settings), bars.bars, bars.decimals);

// |a - b| <= tol, reported with the index so a failure says where
function near(actual: number | null, expected: number, tol: number, where: string): void {
  expect([where, actual !== null && Math.abs(actual - expected) <= tol]).toEqual([where, true]);
}

// Compares our series with a library's, aligned on the last bar (the library drops the
// warm-up bars instead of leaving blanks). Returns how many values were compared; every
// caller asserts it is > 0 (an empty comparison must never pass).
function compareTail(ours: Series, theirs: (number | undefined)[], tol: (v: number) => number, from = 0): number {
  const offset = ours.length - theirs.length;
  expect(offset).toBeGreaterThanOrEqual(0);
  let compared = 0;
  theirs.forEach((t, j) => {
    const i = j + offset;
    if (t === undefined || i < from) return;
    const o = ours[i];
    expect([i, o === null ? 'blank' : 'value']).toEqual([i, 'value']);
    if (Math.abs((o as number) - t) > tol(t)) expect([i, o]).toEqual([i, t]);
    compared += 1;
  });
  return compared;
}

const closes = (b: (typeof REAL)[number]) => b.replayBars.map((x) => Number(x.bid.close));
const highs = (b: (typeof REAL)[number]) => b.replayBars.map((x) => Number(x.bid.high));
const lows = (b: (typeof REAL)[number]) => b.replayBars.map((x) => Number(x.bid.low));
// Our values come from exact integer points, the library's from decimal floats; they agree
// to float rounding. 1e-9 relative is far below a point (1e-5 / 1.1 ≈ 1e-5 relative).
const relative = (v: number) => 1e-9 * Math.max(1, Math.abs(v));

describe('indicator maths on real bars', () => {
  it('uses the recorded real bars (501 each, the fixture prices)', () => {
    expect(REAL.map((b) => [b.name, b.bars.length])).toEqual([
      ['EUR_USD 1m (state-calendar-before)', 501], ['XAU_USD 1h (state-before-switch)', 501],
      ['USD_JPY 1h (state-usdjpy-open-positions)', 501], ['GBP_USD 15m (open-200-paused)', 501],
    ]);
    // the bars the hand values below are worked from
    expect(eurusd.replayBars.slice(0, 5).map((b) => [b.time, b.bid.high, b.bid.low, b.bid.close])).toEqual([
      ['2022-03-16T09:38:00.000Z', '1.09856', '1.09827', '1.09856'],
      ['2022-03-16T09:39:00.000Z', '1.09859', '1.09849', '1.09851'],
      ['2022-03-16T09:40:00.000Z', '1.09857', '1.09841', '1.09850'],
      ['2022-03-16T09:41:00.000Z', '1.09869', '1.09852', '1.09862'],
      ['2022-03-16T09:42:00.000Z', '1.09867', '1.09838', '1.09842'],
    ]);
  });

  // SMA(n) = the mean of the last n sources. First value at bar n - 1.
  describe('SMA', () => {
    it('by hand', () => {
      const v = run('SMA', { period: 3 }).value;
      expect(v.slice(0, 2)).toEqual([null, null]);
      near(v[2], (1.09856 + 1.09851 + 1.09850) / 3, 1e-15, 'SMA3[2] = 3.29557 / 3 = 1.0985233…');
      near(run('SMA', { period: 5 }).value[4], 1.098522, 1e-15, 'SMA5[4] = 5.49261 / 5 = 1.098522');
      // hl2 at bar 0 = (1.09856 + 1.09827) / 2 = 1.098415
      near(run('SMA', { period: 1, source: 'hl2' }).value[0], 1.098415, 1e-15, 'SMA1 hl2[0]');
    });
    it.each(REAL.map((b) => [b.name, b] as const))('matches technicalindicators on %s', (_, b) => {
      for (const period of [1, 20, 200]) {
        const ours = computeBatch(config('SMA', { period }), b.bars, b.decimals).value;
        expect(compareTail(ours, SMA.calculate({ period, values: closes(b) }), relative)).toBeGreaterThan(0);
      }
    });
  });

  // EMA(n): α = 2 / (n + 1), seeded with the SMA of the first n sources (first value at
  // bar n - 1), then α·x + (1 − α)·previous. Same as the library.
  describe('EMA', () => {
    it('by hand', () => {
      const v = run('EMA', { period: 3 }).value;
      expect(v.slice(0, 2)).toEqual([null, null]);
      near(v[2], 3.29557 / 3, 1e-15, 'EMA3[2] = the SMA seed');
      // α = 0.5: [3] = (1.09862 + 1.0985233…) / 2 = 1.0985716…; [4] = (1.09842 + 1.0985716…) / 2
      near(v[3], (1.09862 + 3.29557 / 3) / 2, 1e-15, 'EMA3[3]');
      near(v[4], (1.09842 + (1.09862 + 3.29557 / 3) / 2) / 2, 1e-15, 'EMA3[4] = 1.0984958333…');
    });
    it.each(REAL.map((b) => [b.name, b] as const))('matches technicalindicators on %s', (_, b) => {
      for (const period of [2, 20, 200]) {
        const ours = computeBatch(config('EMA', { period }), b.bars, b.decimals).value;
        expect(compareTail(ours, EMA.calculate({ period, values: closes(b) }), relative)).toBeGreaterThan(0);
      }
    });
  });

  // Bollinger Bands(n, k): middle = SMA(n); upper/lower = middle ± k·σ, σ the POPULATION
  // standard deviation of the n sources (divide by n, as TradingView and the library).
  describe('Bollinger Bands', () => {
    it('by hand', () => {
      const v = run('BB', { period: 3, stdDev: 2 });
      // closes in points 109856, 109851, 109850: mean 109852.333…, squared deviations
      // 13.444…, 1.777…, 5.444… sum 20.666…, /3 = 6.888…, σ = 2.62467… points
      const sigma = Math.sqrt(62 / 9) * 1e-5;
      near(v.middle[2], 3.29557 / 3, 1e-15, 'BB middle[2]');
      near(v.upper[2], 3.29557 / 3 + 2 * sigma, 1e-14, 'BB upper[2]');
      near(v.lower[2], 3.29557 / 3 - 2 * sigma, 1e-14, 'BB lower[2]');
      expect(v.upper[1]).toBeNull();
    });
    it.each(REAL.map((b) => [b.name, b] as const))('matches technicalindicators on %s', (_, b) => {
      for (const [period, stdDev] of [[20, 2], [50, 2.5]]) {
        const ours = computeBatch(config('BB', { period, stdDev }), b.bars, b.decimals);
        const lib = BollingerBands.calculate({ period, stdDev, values: closes(b) });
        // σ in the library comes from float differences of decimal floats; at a σ of a few
        // points that costs up to ~1e-12 of a price, still far below a point
        const tol = (v: number) => 1e-9 * Math.max(1, Math.abs(v));
        expect(compareTail(ours.middle, lib.map((x) => x.middle), tol)).toBeGreaterThan(0);
        expect(compareTail(ours.upper, lib.map((x) => x.upper), tol)).toBeGreaterThan(0);
        expect(compareTail(ours.lower, lib.map((x) => x.lower), tol)).toBeGreaterThan(0);
      }
    });
  });

  // RSI(n), Wilder: change = x − previous x (from bar 1); average gain and average loss
  // are seeded with the mean of the first n gains/losses, then Wilder-smoothed
  // ((n − 1)·previous + current) / n. RSI = 100 − 100 / (1 + gain/loss); no loss = 100,
  // no gain = 0. The first value is at bar n (it needs n changes).
  // Library difference: technicalindicators rounds RSI to 2 decimals; we don't, so the
  // comparison allows 0.005.
  describe('RSI', () => {
    it('by hand', () => {
      const v = run('RSI', { period: 3 }).value;
      expect(v.slice(0, 3)).toEqual([null, null, null]);
      // changes in points: −5, −1, +12 → gain 12/3 = 4, loss 6/3 = 2, RS 2 → 66.666…
      near(v[3], 200 / 3, 1e-12, 'RSI3[3] = 100 − 100/3');
      // next change −20: gain (4·2 + 0)/3 = 8/3, loss (2·2 + 20)/3 = 8, RS 1/3 → 25
      near(v[4], 25, 1e-12, 'RSI3[4] = 25');
    });
    it.each(REAL.map((b) => [b.name, b] as const))('matches technicalindicators on %s', (_, b) => {
      for (const period of [2, 14, 50]) {
        const ours = computeBatch(config('RSI', { period }), b.bars, b.decimals).value;
        expect(compareTail(ours, RSI.calculate({ period, values: closes(b) }), () => 0.005 + 1e-9)).toBeGreaterThan(0);
      }
    });
  });

  // MACD(fast, slow, signal): EMA(fast) − EMA(slow) of the source, each EMA seeded with its
  // SMA; first MACD value at bar slow − 1. Signal = EMA(signal) of the MACD line, seeded
  // with the SMA of its first `signal` values (first at bar slow + signal − 2).
  // Histogram = MACD − signal. Same as the library with SimpleMAOscillator and
  // SimpleMASignal off.
  describe('MACD', () => {
    it('by hand', () => {
      const v = run('MACD', { fastPeriod: 2, slowPeriod: 3, signalPeriod: 2 });
      // in points: EMA2 (α 2/3) 853.5, 851.1666…, 858.3888…; EMA3 (α 1/2) —, 852.333…, 857.1666…
      // MACD[2] = −7/6, MACD[3] = 11/9; signal[3] = mean = 1/36; histogram[3] = 43/36
      expect(v.macd.slice(0, 2)).toEqual([null, null]);
      near(v.macd[2], (-7 / 6) * 1e-5, 1e-15, 'MACD[2]');
      expect(v.signal[2]).toBeNull();
      near(v.macd[3], (11 / 9) * 1e-5, 1e-15, 'MACD[3]');
      near(v.signal[3], (1 / 36) * 1e-5, 1e-15, 'signal[3]');
      near(v.histogram[3], (43 / 36) * 1e-5, 1e-15, 'histogram[3]');
    });
    it.each(REAL.map((b) => [b.name, b] as const))('matches technicalindicators on %s', (_, b) => {
      const ours = computeBatch(config('MACD', {}), b.bars, b.decimals);
      const lib = MACD.calculate({
        values: closes(b), fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false,
      });
      // differences of two prices: absolute 1e-12 (a millionth of a EUR/USD point)
      const tol = () => 1e-12 * Math.max(1, Math.abs(Number(b.replayBars[0].bid.close)));
      expect(compareTail(ours.macd, lib.map((x) => x.MACD), tol)).toBeGreaterThan(400);
      expect(compareTail(ours.signal, lib.map((x) => x.signal), tol)).toBeGreaterThan(400);
      expect(compareTail(ours.histogram, lib.map((x) => x.histogram), tol)).toBeGreaterThan(400);
    });
  });

  // ATR(n), Wilder: true range = max(high − low, |high − previous close|, |low − previous
  // close|), and high − low on the first bar (no previous close); seeded with the mean of
  // the first n true ranges (first value at bar n − 1), then Wilder-smoothed.
  // Library difference: technicalindicators starts the true range at bar 1 (it skips the
  // first bar), so its seed covers other bars. Wilder smoothing forgets its seed
  // geometrically ((n − 1)/n per bar), so after 300 bars at n = 14 the two differ by under
  // 1e-9 of the value; the comparison covers bars 300 on, at that tolerance.
  describe('ATR', () => {
    it('by hand', () => {
      const v = run('ATR', { period: 3 }).value;
      // true ranges in points: 29 (first bar, high − low), 10, 16, 19
      expect(v.slice(0, 2)).toEqual([null, null]);
      near(v[2], (55 / 3) * 1e-5, 1e-15, 'ATR3[2] = (29 + 10 + 16) / 3 points');
      near(v[3], (167 / 9) * 1e-5, 1e-15, 'ATR3[3] = (2·55/3 + 19) / 3 points');
    });
    it.each(REAL.map((b) => [b.name, b] as const))('matches technicalindicators on %s (after the seed fades)', (_, b) => {
      const ours = computeBatch(config('ATR', { period: 14 }), b.bars, b.decimals).value;
      const lib = ATR.calculate({ period: 14, high: highs(b), low: lows(b), close: closes(b) });
      expect(compareTail(ours, lib, (v) => 1e-9 * Math.abs(v) + 1e-15, 300)).toBeGreaterThan(150);
    });
  });

  // Stochastic(k, smoothing, d): raw %K = 100·(close − lowest low)/(highest high − lowest
  // low) over the last k bars; %K = SMA(smoothing) of raw %K; %D = SMA(d) of %K. A flat
  // range (highest = lowest) has no value: blank, and so is every mean that includes it.
  // Same as the library with smoothing 1 (it has no %K smoothing).
  describe('Stochastic', () => {
    it('by hand', () => {
      const v = run('STOCH', { kPeriod: 3, kSmoothing: 1, dPeriod: 2 });
      // bar 2: high 1.09859, low 1.09827, close 1.09850 → 100·23/32 = 71.875
      // bar 3: high 1.09869, low 1.09841, close 1.09862 → 100·21/28 = 75; %D = 73.4375
      expect(v.k.slice(0, 2)).toEqual([null, null]);
      near(v.k[2], 71.875, 1e-12, '%K[2]');
      near(v.k[3], 75, 1e-12, '%K[3]');
      expect(v.d[2]).toBeNull();
      near(v.d[3], 73.4375, 1e-12, '%D[3]');
      // %K smoothing 2: [3] = (71.875 + 75) / 2
      near(run('STOCH', { kPeriod: 3, kSmoothing: 2, dPeriod: 2 }).k[3], 73.4375, 1e-12, 'smoothed %K[3]');
    });
    it.each(REAL.map((b) => [b.name, b] as const))('matches technicalindicators on %s', (_, b) => {
      const ours = computeBatch(config('STOCH', { kPeriod: 14, kSmoothing: 1, dPeriod: 3 }), b.bars, b.decimals);
      const lib = Stochastic.calculate({ period: 14, signalPeriod: 3, high: highs(b), low: lows(b), close: closes(b) });
      // the library divides decimal floats; 1e-9 on a 0-100 scale
      expect(compareTail(ours.k, lib.map((x) => x.k), () => 1e-9)).toBeGreaterThan(400);
      expect(compareTail(ours.d, lib.map((x) => x.d), () => 1e-9)).toBeGreaterThan(400);
    });
  });
});
