/** @jest-environment node */
// The bar-by-bar indicators (stream.ts, through IndicatorEngine) against the whole-array
// ones (batch.ts), on real bars only (the recorded replay states):
//   - incremental == full recompute, exactly (toBe), at every bar, for every type, also
//     while a 5m bar grows minute by minute as the replay sends it
//   - no look-ahead: the value at bar i is the same from bars 0..i as from all the bars
//   - warm-up: blank exactly until the bar each definition gives its first value
import {
  defaultIndicator, INDICATOR_TYPES, type IndicatorConfig, type IndicatorType,
} from '@forexedge/common/replay-indicators';
import { computeBatch, type IndicatorValues } from './batch';
import { IndicatorEngine } from './engine';
import type { PointBar } from './points';
import { finalBars, growingFiveMinuteBars, REAL, realBars } from './__test__/real-bars';

const ID = '00000000-0000-4000-8000-000000000001';
const config = (type: IndicatorType, settings: Record<string, unknown> = {}): IndicatorConfig => {
  const d = defaultIndicator(type, ID);
  return { ...d, settings: { ...d.settings, ...settings } } as IndicatorConfig;
};

// Settings per type: the defaults, the shortest, and longer ones (incl. other sources)
const CASES: IndicatorConfig[] = [
  ...INDICATOR_TYPES.map((t) => config(t)),
  config('SMA', { period: 1 }), config('SMA', { period: 200, source: 'ohlc4' }), config('EMA', { period: 1 }),
  config('EMA', { period: 50, source: 'hlc3' }), config('BB', { period: 1 }), config('BB', { period: 100, source: 'hl2', stdDev: 0.1 }),
  config('RSI', { period: 1 }), config('RSI', { period: 30, source: 'open' }), config('ATR', { period: 1 }),
  config('MACD', { fastPeriod: 1, slowPeriod: 2, signalPeriod: 1 }), config('MACD', { fastPeriod: 5, slowPeriod: 35, signalPeriod: 5, source: 'low' }),
  config('STOCH', { kPeriod: 1, kSmoothing: 1, dPeriod: 1 }), config('STOCH', { kPeriod: 5, kSmoothing: 3, dPeriod: 3 }),
];
// The longest window a case needs (bars before its first value + 1)
const longest = (c: IndicatorConfig) => Math.max(...Object.entries(c.settings)
  .filter(([k]) => /period$|Period$|Smoothing$/.test(k)).map(([, v]) => v as number));
const label = (c: IndicatorConfig) => `${c.type} ${JSON.stringify(c.settings).replace(/"#[0-9a-f]{6}"/g, '').slice(0, 80)}`;

// Plays a sequence of bar events (a later start time = a new bar) through an engine that
// loaded `initial` first, and returns the series the chart would show: each start time's
// last value
function playIncrementally(c: IndicatorConfig, decimals: number, initial: PointBar[], events: PointBar[]): IndicatorValues {
  const engine = new IndicatorEngine(c, decimals);
  const loaded = engine.load(initial);
  const keys = Object.keys(loaded);
  const shown = new Map<number, Record<string, number | null>>();
  initial.forEach((b, i) => shown.set(b.time, Object.fromEntries(keys.map((k) => [k, loaded[k][i]]))));
  for (const bar of events) shown.set(bar.time, engine.update(bar));
  const times = [...shown.keys()].sort((a, b) => a - b);
  return Object.fromEntries(keys.map((k) => [k, times.map((t) => (shown.get(t) as Record<string, number | null>)[k])]));
}

function expectSame(actual: IndicatorValues, expected: IndicatorValues, where: string): void {
  expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  let compared = 0;
  for (const key of Object.keys(expected)) {
    expect(actual[key].length).toBe(expected[key].length);
    expected[key].forEach((v, i) => {
      // toBe: the same float, bit for bit (both blank, or both the same number)
      if (actual[key][i] !== v) expect([where, key, i, actual[key][i]]).toEqual([where, key, i, v]);
      if (v !== null) compared += 1;
    });
  }
  expect([where, compared > 0]).toEqual([where, true]);
}

describe('indicators bar by bar', () => {
  it.each(REAL.map((b) => [b.name, b] as const))('equal the full recompute at every bar on %s', (_, b) => {
    for (const c of CASES) {
      // a state with the first 100 bars, then the rest one bar event at a time
      const incremental = playIncrementally(c, b.decimals, b.bars.slice(0, 100), b.bars.slice(100));
      expectSame(incremental, computeBatch(c, b.bars, b.decimals), `${b.name} ${label(c)}`);
      // and from nothing at all: an empty state, then every bar
      expectSame(playIncrementally(c, b.decimals, [], b.bars), computeBatch(c, b.bars, b.decimals), `${b.name} ${label(c)} from empty`);
    }
  });

  it('equal the full recompute while each 5m bar grows minute by minute (real 1m bars)', () => {
    const minutes = realBars('state-calendar-before');
    const growing = growingFiveMinuteBars(minutes.bars);
    const final = finalBars(growing);
    expect(final.length).toBeGreaterThan(90);
    expect(growing.length).toBe(minutes.bars.length);
    // ~100 5m bars: the cases whose warm-up fits in them (the longer ones run on 501 bars above)
    const fitting = CASES.filter((c) => longest(c) <= 60);
    expect(fitting.length).toBeGreaterThan(15);
    for (const c of fitting) {
      const initial = final.slice(0, 20);
      const rest = growing.filter((b) => b.time > initial[initial.length - 1].time);
      expectSame(playIncrementally(c, minutes.decimals, initial, rest), computeBatch(c, final, minutes.decimals), label(c));
    }
  });

  it('the current bar\'s value is the full recompute over the bars so far, at every minute', () => {
    const minutes = realBars('state-calendar-before');
    const growing = growingFiveMinuteBars(minutes.bars);
    for (const c of [config('EMA'), config('RSI', { period: 5 }), config('MACD', { fastPeriod: 3, slowPeriod: 6, signalPeriod: 4 }), config('STOCH', { kPeriod: 5, kSmoothing: 2, dPeriod: 2 })]) {
      const engine = new IndicatorEngine(c, minutes.decimals);
      engine.load([]);
      const committed: PointBar[] = [];
      let compared = 0;
      for (const bar of growing) {
        if (committed.length > 0 && committed[committed.length - 1].time === bar.time) committed.pop();
        committed.push(bar);
        const live = engine.update(bar);
        const full = computeBatch(c, committed, minutes.decimals);
        for (const key of Object.keys(full)) {
          expect(live[key]).toBe(full[key][committed.length - 1]);
          if (live[key] !== null) compared += 1;
        }
      }
      expect(compared).toBeGreaterThan(50);
    }
  });

  it('a bar older than the current one is refused', () => {
    const b = realBars('state-calendar-before');
    const engine = new IndicatorEngine(config('SMA'), b.decimals);
    engine.load(b.bars.slice(0, 10));
    expect(() => engine.update(b.bars[8])).toThrow('indicator input went backwards');
  });
});

describe('no look-ahead', () => {
  // Every value at bar i must come from bars 0..i only: computing over the first i + 1
  // bars gives the same value as computing over all of them
  it.each(REAL.slice(0, 2).map((b) => [b.name, b] as const))('a value never changes when later bars are added, on %s', (_, b) => {
    const bars = b.bars.slice(0, 160);
    for (const c of CASES.filter((x) => !('period' in x.settings) || (x.settings as { period: number }).period <= 100)) {
      const full = computeBatch(c, bars, b.decimals);
      let compared = 0;
      for (let i = 0; i < bars.length; i += 1) {
        const prefix = computeBatch(c, bars.slice(0, i + 1), b.decimals);
        for (const key of Object.keys(full)) {
          if (prefix[key][i] !== full[key][i]) expect([label(c), key, i, prefix[key][i]]).toEqual([label(c), key, i, full[key][i]]);
          if (full[key][i] !== null) compared += 1;
        }
      }
      expect([label(c), compared > 0]).toEqual([label(c), true]);
    }
  });
});

describe('warm-up', () => {
  const b = realBars('state-calendar-before');
  const firstValue = (s: (number | null)[]) => s.findIndex((v) => v !== null);
  it.each([
    ['SMA 20', config('SMA', { period: 20 }), { value: 19 }],
    ['EMA 20', config('EMA', { period: 20 }), { value: 19 }],
    ['BB 20', config('BB', { period: 20 }), { upper: 19, middle: 19, lower: 19 }],
    ['RSI 14 (needs 14 changes)', config('RSI', { period: 14 }), { value: 14 }],
    ['MACD 12 26 9', config('MACD'), { macd: 25, signal: 33, histogram: 33 }],
    ['ATR 14', config('ATR', { period: 14 }), { value: 13 }],
    ['Stoch 14 3 3', config('STOCH', { kPeriod: 14, kSmoothing: 3, dPeriod: 3 }), { k: 15, d: 17 }],
    ['SMA 500 (no value in 501 bars until the last)', config('SMA', { period: 500 }), { value: 499 }],
  ])('%s: blank until its first value, then a value at every bar', (_, c, first) => {
    const values = computeBatch(c as IndicatorConfig, b.bars, b.decimals);
    for (const [key, index] of Object.entries(first)) {
      expect([key, firstValue(values[key])]).toEqual([key, index]);
      expect(values[key].slice(index).every((v) => v !== null && Number.isFinite(v))).toBe(true);
    }
  });
  it('fewer bars than the period: blank everywhere, never a partial average', () => {
    const v = computeBatch(config('EMA', { period: 50 }), b.bars.slice(0, 49), b.decimals);
    expect(v.value.every((x) => x === null)).toBe(true);
  });
});
