import type { Anchor } from '@forexedge/common/replay-drawings';

// Where a drawing is on screen, worked out again at every repaint from its anchors.
//
// A drawing is stored as anchors (time in UTC seconds, price), never pixels: a pixel position
// is only true for one zoom, one scroll position, one window size and one timeframe. To
// draw, each anchor is converted to a point with the chart's current scales; to edit, a
// pointer position is converted back to an anchor.
//
// price <-> y  the chart's price scale (series.priceToCoordinate / coordinateToPrice)
// time  <-> x  through the *logical index*: bar number 0, 1, 2 ... on the chart, fractions
//              allowed. lightweight-charts converts a logical index to x and back
//              (timeScale().logicalToCoordinate / coordinateToLogical), and we convert a time
//              to a logical index ourselves, because the chart's own timeToCoordinate only
//              knows the exact start times of its bars. Our anchors often aren't one:
//                - a 1m anchor on a 5m chart (10:02 between bars 10:00 and 10:05 is 40.4)
//                - an anchor right of the last bar (drawn into the future)
//                - an anchor older than the loaded bars (the history is the last 500)
//              Inside the bars we interpolate between the two neighbouring bars; outside them
//              we extend by the timeframe's length per bar.
// All of it is pure, behind the small Converter interface, so tests run it without a canvas.

// The chart's bar start times (UTC seconds, ascending) and the timeframe's length
export interface TimeAxis {
  times: readonly number[];
  stepSeconds: number;
}

// The chart's scales: what lightweight-charts converts for us (null outside the pane/data)
export interface Converter {
  logicalToX(logical: number): number | null;
  xToLogical(x: number): number | null;
  priceToY(price: number): number | null;
  yToPrice(y: number): number | null;
}

export interface Point { x: number; y: number }

const STEP_SECONDS: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14_400, '1d': 86_400 };

export function timeframeSeconds(timeframe: string): number {
  const s = STEP_SECONDS[timeframe];
  if (s === undefined) throw new Error(`Unknown timeframe ${timeframe}`);
  return s;
}

// Index of the last bar starting at or before t (-1 if t is before the first bar)
export function barIndexAt(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

export function timeToLogical(axis: TimeAxis, t: number): number | null {
  const { times, stepSeconds } = axis;
  const n = times.length;
  if (n === 0) return null;
  if (t <= times[0]) return (t - times[0]) / stepSeconds;
  if (t >= times[n - 1]) return n - 1 + (t - times[n - 1]) / stepSeconds;
  const i = barIndexAt(times, t);
  return i + (t - times[i]) / (times[i + 1] - times[i]);
}

// A whole logical index's time: a bar's start on the chart, or a step past either end
export function logicalToTime(axis: TimeAxis, logical: number): number | null {
  const { times, stepSeconds } = axis;
  const n = times.length;
  if (n === 0 || !Number.isFinite(logical)) return null;
  const i = Math.round(logical);
  if (i < 0) return times[0] + i * stepSeconds;
  if (i > n - 1) return times[n - 1] + (i - (n - 1)) * stepSeconds;
  return times[i];
}

// x of a logical index that may be a fraction, from the x of whole indexes only.
//
// lightweight-charts' timeScale().logicalToCoordinate only handles whole bar numbers: for a
// fraction it returns 0 (5.2.0, TimeScale.indexToCoordinate: `if (... !isInteger(index)) return 0`),
// i.e. the chart's left edge, with no error. A 1m anchor on a 5m or 1h chart is a fraction
// (16:39 on 5m is bar 16:35 + 0.8), so it was drawn at x = 0 and the drawing disappeared off
// the left edge. The time scale is linear in the index (x = width - (base - index) x spacing),
// so the x of a fraction is exactly the straight line between its two whole neighbours.
export function fractionalLogicalToX(wholeToX: (index: number) => number | null, logical: number): number | null {
  if (!Number.isFinite(logical)) return null;
  const i = Math.floor(logical);
  const x0 = wholeToX(i);
  if (logical === i || x0 === null) return x0;
  const x1 = wholeToX(i + 1);
  return x1 === null ? null : x0 + (logical - i) * (x1 - x0);
}

export function timeToX(axis: TimeAxis, conv: Converter, t: number): number | null {
  const logical = timeToLogical(axis, t);
  return logical === null ? null : conv.logicalToX(logical);
}

export function anchorToPoint(axis: TimeAxis, conv: Converter, a: Anchor): Point | null {
  const x = timeToX(axis, conv, a.time);
  const y = conv.priceToY(a.price);
  return x === null || y === null ? null : { x, y };
}

export function roundPrice(price: number, decimals: number): number {
  return Number(price.toFixed(decimals));
}

// The bid O/H/L/C of the bar at an index, for the magnet (the candles drawn are bid)
export interface MagnetBar { open: number; high: number; low: number; close: number }

export interface ToAnchorOptions {
  decimals: number;
  magnet: boolean;
  bars: readonly MagnetBar[];   // the same order as axis.times
}

// A pointer position as an anchor: the time of the bar under it (or a step past the ends),
// the price at the pair's decimals, or with the magnet on, the nearest of that bar's
// O/H/L/C. Null outside the pane or at a price <= 0.
export function pointToAnchor(axis: TimeAxis, conv: Converter, p: Point, opts: ToAnchorOptions): Anchor | null {
  const logical = conv.xToLogical(p.x);
  const raw = conv.yToPrice(p.y);
  if (logical === null || raw === null) return null;
  const index = Math.round(logical);
  const time = logicalToTime(axis, index);
  if (time === null) return null;
  let price = raw;
  const bar = opts.magnet && index >= 0 && index < opts.bars.length ? opts.bars[index] : null;
  if (bar) {
    price = [bar.open, bar.high, bar.low, bar.close]
      .reduce((best, v) => (Math.abs(v - raw) < Math.abs(best - raw) ? v : best), bar.open);
  }
  price = roundPrice(price, opts.decimals);
  return price > 0 ? { time, price } : null;
}

// An anchor moved by whole bars and a price difference (dragging a whole drawing): a move of
// 0 bars keeps the time exactly (it may lie between bars, e.g. drawn on a lower timeframe)
export function shiftAnchor(axis: TimeAxis, a: Anchor, bars: number, dPrice: number, decimals: number): Anchor | null {
  let time = a.time;
  if (bars !== 0) {
    const logical = timeToLogical(axis, a.time);
    const moved = logical === null ? null : logicalToTime(axis, Math.round(logical) + bars);
    if (moved === null) return null;
    time = moved;
  }
  const price = roundPrice(a.price + dPrice, decimals);
  return price > 0 ? { time, price } : null;
}
