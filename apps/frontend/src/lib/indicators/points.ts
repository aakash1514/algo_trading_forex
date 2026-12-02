import type { PriceSource } from '@forexedge/common/replay-indicators';
import type { ReplayBar } from '../../types/replay.types';
import { decimalToPoints } from '../replay';

// A bid bar as integer points (price x 10^decimals), the form every indicator here works
// in: sums of points are exact (no float drift in a running sum), and one division at the
// end gives the price. time is the bar's start in Unix seconds (the chart's time).
export interface PointBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export function toPointBar(bar: ReplayBar, decimals: number): PointBar {
  const p = (text: string) => {
    const v = decimalToPoints(text, decimals);
    if (v === null) throw new Error(`Not a price at ${decimals} decimals: ${text}`);
    return v;
  };
  return {
    time: Date.parse(bar.time) / 1000,
    open: p(bar.bid.open), high: p(bar.bid.high), low: p(bar.bid.low), close: p(bar.bid.close),
  };
}

// A source as a whole number: hl2, hlc3 and ohlc4 are kept as sums (scale 2, 3, 4), so
// they stay integers; the price is value / (scale x 10^decimals).
export function sourceScale(source: PriceSource): number {
  return source === 'hl2' ? 2 : source === 'hlc3' ? 3 : source === 'ohlc4' ? 4 : 1;
}

export function sourceValue(bar: PointBar, source: PriceSource): number {
  switch (source) {
    case 'open': return bar.open;
    case 'high': return bar.high;
    case 'low': return bar.low;
    case 'close': return bar.close;
    case 'hl2': return bar.high + bar.low;
    case 'hlc3': return bar.high + bar.low + bar.close;
    case 'ohlc4': return bar.open + bar.high + bar.low + bar.close;
  }
}

// The largest sum the window indicators may hold and still be exact in a float64 (2^53)
export function assertExact(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Error(`Indicator sum ${value} is beyond exact integer range`);
  return value;
}
