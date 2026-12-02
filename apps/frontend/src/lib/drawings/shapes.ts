import { FIB_LEVELS, type Drawing } from '@forexedge/common/replay-drawings';
import { anchorToPoint, timeToX, type Converter, type Point, type TimeAxis } from './geometry';

// Every drawing as plain screen-space geometry for this repaint: line segments, filled
// areas, handles and text boxes. The renderer draws exactly these, and hit-testing checks
// the pointer against exactly these, so what you see is what you can click.
//
// Hit-testing in plain words: the canvas only holds coloured pixels and has no idea a line
// is "there". So for every pointer event we go through the drawings from the topmost down
// and ask: is the pointer within a few pixels of one of its handles (a small circle at an
// anchor)? Of one of its segments (the distance from a point to a line segment)? Inside one
// of its areas? The first match wins.

export type HandleKey = 'a' | 'b' | 'ab' | 'ba' | 'at' | 'entry' | 'stopLoss' | 'takeProfit' | 'end';

export interface Handle { key: HandleKey; x: number; y: number }
export interface Segment { from: Point; to: Point; dashed?: boolean; label?: string }
export interface Area { x1: number; y1: number; x2: number; y2: number; tone: 'profit' | 'loss' | 'neutral' }
export interface TextBox { x: number; y: number; width: number; height: number; lines: string[] }

export interface DrawingShape {
  id: string;
  type: Drawing['type'];
  handles: Handle[];
  segments: Segment[];
  areas: Area[];
  text: TextBox | null;
}

export interface ShapeContext {
  axis: TimeAxis;
  conv: Converter;
  width: number;    // the pane, CSS pixels
  height: number;
  measure: (text: string) => number;   // a text line's width in pixels
  decimals: number;                      // the pair's price decimals
}

export const TEXT_LINE_HEIGHT = 15;
export const TEXT_PADDING = 4;

const empty = (d: Drawing): DrawingShape => ({ id: d.id, type: d.type, handles: [], segments: [], areas: [], text: null });

// Null when the drawing can't be placed at all (no bars yet, or an anchor off every scale)
export function drawingShape(d: Drawing, ctx: ShapeContext): DrawingShape | null {
  const { axis, conv, width, height } = ctx;
  const shape = empty(d);
  switch (d.type) {
    case 'trendLine': {
      const a = anchorToPoint(axis, conv, d.a);
      const b = anchorToPoint(axis, conv, d.b);
      if (!a || !b) return null;
      shape.segments.push({ from: a, to: b });
      shape.handles.push({ key: 'a', ...a }, { key: 'b', ...b });
      return shape;
    }
    case 'horizontalLine': {
      const y = conv.priceToY(d.price);
      if (y === null) return null;
      shape.segments.push({ from: { x: 0, y }, to: { x: width, y } });
      shape.handles.push({ key: 'at', x: width / 2, y });
      return shape;
    }
    case 'horizontalRay': {
      const a = anchorToPoint(axis, conv, d.at);
      if (!a) return null;
      shape.segments.push({ from: a, to: { x: Math.max(width, a.x), y: a.y } });
      shape.handles.push({ key: 'at', ...a });
      return shape;
    }
    case 'verticalLine': {
      const x = timeToX(axis, conv, d.time);
      if (x === null) return null;
      shape.segments.push({ from: { x, y: 0 }, to: { x, y: height } });
      shape.handles.push({ key: 'at', x, y: height / 2 });
      return shape;
    }
    case 'rectangle': {
      const a = anchorToPoint(axis, conv, d.a);
      const b = anchorToPoint(axis, conv, d.b);
      if (!a || !b) return null;
      const corners = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
      corners.forEach((p, i) => shape.segments.push({ from: p, to: corners[(i + 1) % 4] }));
      shape.areas.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, tone: 'neutral' });
      // 'ab' is the corner at a's time and b's price, 'ba' the other one
      shape.handles.push({ key: 'a', ...a }, { key: 'b', ...b }, { key: 'ab', x: a.x, y: b.y }, { key: 'ba', x: b.x, y: a.y });
      return shape;
    }
    case 'fibRetracement': {
      const a = anchorToPoint(axis, conv, d.a);
      const b = anchorToPoint(axis, conv, d.b);
      if (!a || !b) return null;
      const left = Math.min(a.x, b.x);
      const right = Math.max(a.x, b.x);
      // level 0 at b (where the move ended), 1 at a (where it started), as TradingView draws it
      for (const level of FIB_LEVELS) {
        const price = d.b.price + (d.a.price - d.b.price) * level;
        const y = conv.priceToY(price);
        if (y === null) continue;
        shape.segments.push({ from: { x: left, y }, to: { x: right, y }, label: `${level} (${price.toFixed(ctx.decimals)})` });
      }
      shape.segments.push({ from: a, to: b, dashed: true });
      shape.handles.push({ key: 'a', ...a }, { key: 'b', ...b });
      return shape;
    }
    case 'text': {
      const a = anchorToPoint(axis, conv, d.at);
      if (!a) return null;
      const lines = d.text.split('\n');
      const w = Math.max(...lines.map((l) => ctx.measure(l))) + 2 * TEXT_PADDING;
      const h = lines.length * TEXT_LINE_HEIGHT + 2 * TEXT_PADDING;
      shape.text = { x: a.x, y: a.y - h, width: w, height: h, lines };
      shape.handles.push({ key: 'at', ...a });
      return shape;
    }
    case 'position': {
      const x1 = timeToX(axis, conv, d.start);
      const x2 = timeToX(axis, conv, d.end);
      const yEntry = conv.priceToY(d.entry);
      const ySl = conv.priceToY(d.stopLoss);
      const yTp = conv.priceToY(d.takeProfit);
      if (x1 === null || x2 === null || yEntry === null || ySl === null || yTp === null) return null;
      shape.areas.push({ x1, y1: yEntry, x2, y2: yTp, tone: 'profit' }, { x1, y1: yEntry, x2, y2: ySl, tone: 'loss' });
      shape.segments.push({ from: { x: x1, y: yEntry }, to: { x: x2, y: yEntry } });
      shape.handles.push(
        { key: 'entry', x: x1, y: yEntry }, { key: 'stopLoss', x: x1, y: ySl }, { key: 'takeProfit', x: x1, y: yTp },
        { key: 'end', x: x2, y: yEntry },
      );
      return shape;
    }
  }
}

// Shortest distance from p to the segment a-b (to a point when a = b)
export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const inside = (p: Point, x1: number, y1: number, x2: number, y2: number) =>
  p.x >= Math.min(x1, x2) && p.x <= Math.max(x1, x2) && p.y >= Math.min(y1, y2) && p.y <= Math.max(y1, y2);

export const HIT_TOLERANCE = 6;   // px from a line
export const HANDLE_RADIUS = 6;   // px around an anchor

export interface Hit { id: string; part: HandleKey | 'body' }

// What the pointer is on: shapes in drawing order (the last one is drawn on top, so it is
// checked first); within one drawing, its handles before its body
export function hitTest(shapes: readonly DrawingShape[], p: Point): Hit | null {
  for (let i = shapes.length - 1; i >= 0; i -= 1) {
    const s = shapes[i];
    const handle = s.handles.find((h) => Math.hypot(p.x - h.x, p.y - h.y) <= HANDLE_RADIUS);
    if (handle) return { id: s.id, part: handle.key };
    if (s.segments.some((seg) => distanceToSegment(p, seg.from, seg.to) <= HIT_TOLERANCE)) return { id: s.id, part: 'body' };
    if (s.areas.some((a) => inside(p, a.x1, a.y1, a.x2, a.y2))) return { id: s.id, part: 'body' };
    if (s.text && inside(p, s.text.x, s.text.y, s.text.x + s.text.width, s.text.y + s.text.height)) return { id: s.id, part: 'body' };
  }
  return null;
}
