import type { Anchor, Drawing, PositionSide } from '@forexedge/common/replay-drawings';
import { roundPrice, shiftAnchor, timeToLogical, logicalToTime, type TimeAxis } from './geometry';
import type { HandleKey } from './shapes';

// Creating a drawing from clicks and changing one by dragging, on anchors only (the pointer
// positions arrive already converted to anchors by geometry.pointToAnchor).

export type DrawingTool =
  | 'trendLine' | 'horizontalLine' | 'horizontalRay' | 'verticalLine' | 'rectangle' | 'fibRetracement' | 'text'
  | 'long' | 'short';

export type ActiveTool = 'select' | DrawingTool;

// Clicks a tool takes: two anchors for the two-point shapes, one for the rest
export function clicksNeeded(tool: DrawingTool): 1 | 2 {
  return tool === 'trendLine' || tool === 'rectangle' || tool === 'fibRetracement' ? 2 : 1;
}

export interface CreateContext {
  id: string;
  axis: TimeAxis;
  decimals: number;
  // a new position tool's stop distance in points (its target is twice that)
  riskPoints: number;
  lots: number;
}

export const POSITION_DEFAULT_BARS = 20;

// The drawing the clicks describe, or null when they can't make one (two equal points)
export function createDrawing(tool: DrawingTool, anchors: Anchor[], text: string | null, ctx: CreateContext): Drawing | null {
  const [a, b] = anchors;
  switch (tool) {
    case 'trendLine':
      return b && (a.time !== b.time || a.price !== b.price) ? { id: ctx.id, type: 'trendLine', a, b } : null;
    case 'rectangle':
      return b && a.time !== b.time && a.price !== b.price ? { id: ctx.id, type: 'rectangle', a, b } : null;
    case 'fibRetracement':
      return b && a.price !== b.price ? { id: ctx.id, type: 'fibRetracement', a, b } : null;
    case 'horizontalLine':
      return { id: ctx.id, type: 'horizontalLine', price: a.price };
    case 'horizontalRay':
      return { id: ctx.id, type: 'horizontalRay', at: a };
    case 'verticalLine':
      return { id: ctx.id, type: 'verticalLine', time: a.time };
    case 'text':
      return text === null ? null : { id: ctx.id, type: 'text', at: a, text };
    case 'long':
    case 'short': {
      const side: PositionSide = tool === 'long' ? 'LONG' : 'SHORT';
      const point = 10 ** -ctx.decimals;
      const risk = Math.max(ctx.riskPoints, 1) * point;
      const dir = side === 'LONG' ? 1 : -1;
      const startLogical = timeToLogical(ctx.axis, a.time);
      const end = startLogical === null ? null : logicalToTime(ctx.axis, Math.round(startLogical) + POSITION_DEFAULT_BARS);
      if (end === null || end <= a.time) return null;
      const stopLoss = roundPrice(a.price - dir * risk, ctx.decimals);
      const takeProfit = roundPrice(a.price + dir * 2 * risk, ctx.decimals);
      if (stopLoss <= 0 || takeProfit <= 0) return null;
      return { id: ctx.id, type: 'position', side, start: a.time, end, entry: a.price, stopLoss, takeProfit, lots: ctx.lots };
    }
  }
}

export interface DragContext {
  axis: TimeAxis;
  decimals: number;
}

// The drawing after dragging `part` from one pointer anchor to another. Handles move their
// anchor to the pointer; the body moves every anchor by the same number of bars and price.
// The position tool keeps its levels in order: a stop or target dragged past the entry stops
// one point short of it (the shared validator would refuse the save anyway), and its right
// edge stays at least one bar right of the start.
export function dragDrawing(d: Drawing, part: HandleKey | 'body', from: Anchor, to: Anchor, ctx: DragContext): Drawing {
  const { axis, decimals } = ctx;
  const fromLogical = timeToLogical(axis, from.time);
  const toLogical = timeToLogical(axis, to.time);
  const bars = fromLogical === null || toLogical === null ? 0 : Math.round(toLogical) - Math.round(fromLogical);
  const dPrice = to.price - from.price;
  const shift = (a: Anchor) => shiftAnchor(axis, a, bars, dPrice, decimals) ?? a;

  if (part === 'body') {
    switch (d.type) {
      case 'trendLine':
      case 'rectangle':
      case 'fibRetracement':
        return { ...d, a: shift(d.a), b: shift(d.b) };
      case 'horizontalLine': {
        const price = roundPrice(d.price + dPrice, decimals);
        return price > 0 ? { ...d, price } : d;
      }
      case 'horizontalRay':
      case 'text':
        return { ...d, at: shift(d.at) };
      case 'verticalLine':
        return { ...d, time: shift({ time: d.time, price: 1 }).time };
      case 'position': {
        const start = shift({ time: d.start, price: d.entry });
        const end = shift({ time: d.end, price: d.entry }).time;
        const sl = roundPrice(d.stopLoss + dPrice, decimals);
        const tp = roundPrice(d.takeProfit + dPrice, decimals);
        if (sl <= 0 || tp <= 0 || start.price <= 0) return d;
        return { ...d, start: start.time, end, entry: start.price, stopLoss: sl, takeProfit: tp };
      }
    }
  }

  switch (d.type) {
    case 'trendLine':
    case 'fibRetracement': {
      const next = part === 'a' ? { ...d, a: to } : part === 'b' ? { ...d, b: to } : d;
      if (next.type === 'trendLine' && next.a.time === next.b.time && next.a.price === next.b.price) return d;
      if (next.type === 'fibRetracement' && next.a.price === next.b.price) return d;
      return next;
    }
    case 'rectangle': {
      let { a, b } = d;
      if (part === 'a') a = to;
      else if (part === 'b') b = to;
      else if (part === 'ab') { a = { ...a, time: to.time }; b = { ...b, price: to.price }; }
      else if (part === 'ba') { b = { ...b, time: to.time }; a = { ...a, price: to.price }; }
      return a.time !== b.time && a.price !== b.price ? { ...d, a, b } : d;
    }
    case 'horizontalLine':
      return { ...d, price: to.price };
    case 'horizontalRay':
    case 'text':
      return { ...d, at: to };
    case 'verticalLine':
      return { ...d, time: to.time };
    case 'position': {
      const point = 10 ** -decimals;
      const long = d.side === 'LONG';
      const r = (v: number) => roundPrice(v, decimals);
      switch (part) {
        case 'stopLoss':
          return { ...d, stopLoss: r(long ? Math.min(to.price, d.entry - point) : Math.max(to.price, d.entry + point)) };
        case 'takeProfit':
          return { ...d, takeProfit: r(long ? Math.max(to.price, d.entry + point) : Math.min(to.price, d.entry - point)) };
        case 'entry': {
          const low = Math.min(d.stopLoss, d.takeProfit) + point;
          const high = Math.max(d.stopLoss, d.takeProfit) - point;
          const start = to.time < d.end ? to.time : d.start;
          return { ...d, entry: r(Math.min(Math.max(to.price, low), high)), start };
        }
        case 'end': {
          const startLogical = timeToLogical(axis, d.start);
          const minEnd = startLogical === null ? null : logicalToTime(axis, Math.round(startLogical) + 1);
          return { ...d, end: minEnd !== null && to.time < minEnd ? minEnd : to.time };
        }
        default:
          return d;
      }
    }
  }
}
