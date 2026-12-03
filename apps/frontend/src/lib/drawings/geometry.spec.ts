import { validateDrawingsRequest } from '@forexedge/common/replay-drawings';
import { realBars } from '../indicators/__test__/real-bars';
import {
  anchorToPoint, fractionalLogicalToX, logicalToTime, pointToAnchor, shiftAnchor, timeframeSeconds, timeToLogical, type Converter, type TimeAxis,
} from './geometry';

// Real bars: EUR/USD 1m on 2022-03-16 (components/replay/__fixtures__/state-calendar-before)
const eur = realBars('state-calendar-before');
const sec = (iso: string) => Date.parse(iso) / 1000;
const axis1m: TimeAxis = { times: eur.replayBars.map((b) => sec(b.time)), stepSeconds: 60 };
const bids = eur.replayBars.map((b) => ({
  open: Number(b.bid.open), high: Number(b.bid.high), low: Number(b.bid.low), close: Number(b.bid.close),
}));

// A chart's scales: `spacing` px per bar with bar `rightIndex` at x = 600, and the price
// scale 1.09 -> y 500 to 1.11 -> y 0 (what lightweight-charts would answer for one zoom)
function linear(spacing: number, rightIndex: number, low = 1.09, high = 1.11, height = 500): Converter {
  return {
    logicalToX: (l) => 600 - (rightIndex - l) * spacing,
    xToLogical: (x) => rightIndex - (600 - x) / spacing,
    priceToY: (p) => ((high - p) / (high - low)) * height,
    yToPrice: (y) => high - (y / height) * (high - low),
  };
}
const opts = { decimals: 5, magnet: false, bars: bids };

describe('drawing geometry', () => {
  it('knows each timeframe\'s length', () => {
    expect(['1m', '5m', '15m', '1h', '4h', '1d'].map(timeframeSeconds)).toEqual([60, 300, 900, 3600, 14_400, 86_400]);
    expect(() => timeframeSeconds('2m')).toThrow();
  });

  it('puts a bar\'s own time on its index, a time between bars in between, and extends past both ends', () => {
    expect(axis1m.times.length).toBeGreaterThan(400);
    axis1m.times.forEach((t, i) => expect(timeToLogical(axis1m, t)).toBe(i));
    // the real 5m bars of the same minutes: 10:02 lies 2/5 of the way from 10:00 to 10:05
    const times5m = axis1m.times.filter((t) => t % 300 === 0);
    const axis5m: TimeAxis = { times: times5m, stepSeconds: 300 };
    const i = times5m.indexOf(sec('2022-03-16T12:00:00Z'));
    expect(i).toBeGreaterThan(0);
    expect(timeToLogical(axis5m, sec('2022-03-16T12:02:00Z'))).toBeCloseTo(i + 0.4, 12);
    const last = axis1m.times.length - 1;
    expect(timeToLogical(axis1m, axis1m.times[last] + 180)).toBe(last + 3);
    expect(timeToLogical(axis1m, axis1m.times[0] - 120)).toBe(-2);
    expect(logicalToTime(axis1m, last + 3)).toBe(axis1m.times[last] + 180);
    expect(logicalToTime(axis1m, -2)).toBe(axis1m.times[0] - 120);
    expect(logicalToTime(axis1m, 10.4)).toBe(axis1m.times[10]);
    expect(timeToLogical({ times: [], stepSeconds: 60 }, 1)).toBeNull();
  });

  it('stores a click as the bar\'s time and the price, never the pixel position', () => {
    const conv = linear(8, axis1m.times.length - 1);
    const i = 300;
    const x = conv.logicalToX(i) as number;
    const anchor = pointToAnchor(axis1m, conv, { x: x + 2, y: 212 }, opts);
    // x + 2 px is still bar 300; y 212 is the price there, at the pair's decimals
    expect(anchor).toEqual({ time: axis1m.times[i], price: 1.10152 });
    expect(anchor?.time).not.toBe(x + 2);
    // the anchor is what the server accepts
    expect(validateDrawingsRequest({ version: 0, drawings: [
      { id: '00000000-0000-4000-8000-000000000001', type: 'horizontalRay', at: anchor },
    ] }).ok).toBe(true);
  });

  it('keeps the anchor through zoom, scroll and a timeframe change; only its point moves', () => {
    const before = linear(8, axis1m.times.length - 1);
    const p = { x: before.logicalToX(250) as number, y: 300 };
    const anchor = pointToAnchor(axis1m, before, p, opts);
    if (!anchor) throw new Error('no anchor');
    const saved = { ...anchor };
    // zoom in and scroll left: the same anchor lands on the same bar, at a different pixel
    const after = linear(20, 280);
    const moved = anchorToPoint(axis1m, after, anchor);
    expect(moved?.x).toBe(after.logicalToX(250));
    expect(moved?.x).not.toBe(p.x);
    expect(anchor).toEqual(saved);
    // a 5m chart of the same minutes: the 1m anchor sits inside its 5m bar
    const axis5m: TimeAxis = { times: axis1m.times.filter((t) => t % 300 === 0), stepSeconds: 300 };
    const logical5m = timeToLogical(axis5m, anchor.time) as number;
    const bucket = axis5m.times.findIndex((t) => t <= anchor.time && anchor.time < t + 300);
    expect(logical5m).toBeGreaterThanOrEqual(bucket);
    expect(logical5m).toBeLessThan(bucket + 1);
    expect(anchor).toEqual(saved);
  });

  it('with the magnet on, snaps to the nearest of the bar\'s bid open, high, low or close', () => {
    const conv = linear(8, axis1m.times.length - 1);
    const i = 120;
    const bar = bids[i];
    const yNearHigh = (conv.priceToY(bar.high) as number) - 1;
    expect(pointToAnchor(axis1m, conv, { x: conv.logicalToX(i) as number, y: yNearHigh }, { ...opts, magnet: true }))
      .toEqual({ time: axis1m.times[i], price: bar.high });
    const yNearLow = (conv.priceToY(bar.low) as number) + 1;
    expect(pointToAnchor(axis1m, conv, { x: conv.logicalToX(i) as number, y: yNearLow }, { ...opts, magnet: true }))
      .toEqual({ time: axis1m.times[i], price: bar.low });
    // right of the last bar there is no bar to snap to: the free price is kept
    const future = pointToAnchor(axis1m, conv, { x: 640, y: 250 }, { ...opts, magnet: true });
    expect(future).toEqual({ time: axis1m.times[axis1m.times.length - 1] + 5 * 60, price: 1.1 });
  });

  it('shifts an anchor by whole bars, keeping a between-bars time when it moves only in price', () => {
    const t = axis1m.times[10] + 30;
    expect(shiftAnchor(axis1m, { time: t, price: 1.1 }, 0, 0.0002, 5)).toEqual({ time: t, price: 1.1002 });
    expect(shiftAnchor(axis1m, { time: axis1m.times[10], price: 1.1 }, 3, 0, 5)).toEqual({ time: axis1m.times[13], price: 1.1 });
    expect(shiftAnchor(axis1m, { time: axis1m.times[10], price: 0.0001 }, 0, -0.0002, 5)).toBeNull();
  });
});

describe('fractionalLogicalToX', () => {
  // lightweight-charts 5.2.0's logicalToCoordinate: whole bar numbers only, a fraction is x = 0
  const library = (l: number) => (Number.isInteger(l) ? 600 - (499 - l) * 8 : 0);

  it('interpolates a fraction between its two whole neighbours (the library alone would say 0)', () => {
    expect(library(440.8)).toBe(0);
    // 16:39 on a 5m chart: bar 16:35 (index 440 here) + 4/5
    expect(fractionalLogicalToX(library, 440.8)).toBeCloseTo(library(440) + 0.8 * 8, 9);
    expect(fractionalLogicalToX(library, 440)).toBe(library(440));
    // past either end of the bars too (the scale is linear there as well)
    expect(fractionalLogicalToX(library, -2.25)).toBeCloseTo(library(-3) + 0.75 * 8, 9);
    expect(fractionalLogicalToX(library, 503.5)).toBeCloseTo(library(503) + 0.5 * 8, 9);
  });

  it('is null when the chart has no x for a neighbour, or for a non-number', () => {
    expect(fractionalLogicalToX(() => null, 3.5)).toBeNull();
    expect(fractionalLogicalToX((i) => (i === 3 ? 10 : null), 3.5)).toBeNull();
    expect(fractionalLogicalToX(library, Number.NaN)).toBeNull();
  });
});
