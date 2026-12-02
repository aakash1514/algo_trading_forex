import type { Drawing } from '@forexedge/common/replay-drawings';
import type { Converter, TimeAxis } from './geometry';
import { distanceToSegment, drawingShape, HANDLE_RADIUS, HIT_TOLERANCE, hitTest, type ShapeContext } from './shapes';

// Bars every 60 s from T0, 10 px apart (bar 0 at x = 0); price 1.0 at y 1000, 1 px per point
const T0 = Date.UTC(2022, 2, 16, 12) / 1000;
const axis: TimeAxis = { times: Array.from({ length: 50 }, (_, i) => T0 + 60 * i), stepSeconds: 60 };
const conv: Converter = {
  logicalToX: (l) => l * 10, xToLogical: (x) => x / 10,
  priceToY: (p) => (2 - p) * 100_000 - 99_000, yToPrice: (y) => 2 - (y + 99_000) / 100_000,
};
const ctx: ShapeContext = { axis, conv, width: 500, height: 600, measure: (s) => s.length * 7, decimals: 5 };
const at = (bar: number, price: number) => ({ time: T0 + 60 * bar, price });
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const shapes = (ds: Drawing[]) => ds.map((d) => drawingShape(d, ctx)).filter((s) => s !== null);

describe('drawing shapes and hit-testing', () => {
  it('measures the distance to a segment, and to a point when it has no length', () => {
    expect(distanceToSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(3);
    expect(distanceToSegment({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
    expect(distanceToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(5);
  });

  it('hits a line within the tolerance and misses just outside it', () => {
    const line: Drawing = { id: ID(1), type: 'trendLine', a: at(2, 1.0), b: at(20, 1.0) };
    const [s] = shapes([line]);
    const y = conv.priceToY(1.0) as number;
    expect(hitTest([s], { x: 100, y: y + HIT_TOLERANCE })).toEqual({ id: ID(1), part: 'body' });
    expect(hitTest([s], { x: 100, y: y + HIT_TOLERANCE + 0.01 })).toBeNull();
    // past the end of the segment
    expect(hitTest([s], { x: 200 + HIT_TOLERANCE + 1, y })).toBeNull();
  });

  it('prefers a handle to the body, and the topmost drawing to one under it', () => {
    const a: Drawing = { id: ID(1), type: 'trendLine', a: at(2, 1.0), b: at(20, 1.0) };
    const b: Drawing = { id: ID(2), type: 'horizontalLine', price: 1.0 };
    const y = conv.priceToY(1.0) as number;
    expect(hitTest(shapes([a]), { x: 20 + HANDLE_RADIUS, y })).toEqual({ id: ID(1), part: 'a' });
    expect(hitTest(shapes([a]), { x: 200, y: y - 3 })).toEqual({ id: ID(1), part: 'b' });
    // b is drawn last, so it is on top where both are
    expect(hitTest(shapes([a, b]), { x: 100, y })).toEqual({ id: ID(2), part: 'body' });
    expect(hitTest(shapes([b, a]), { x: 100, y })).toEqual({ id: ID(1), part: 'body' });
  });

  it('spans the pane for horizontal and vertical lines, and a ray from its anchor to the right edge', () => {
    const [h] = shapes([{ id: ID(1), type: 'horizontalLine', price: 1.0002 }]);
    expect(h.segments[0]).toEqual({ from: { x: 0, y: 980 }, to: { x: 500, y: 980 } });
    const [v] = shapes([{ id: ID(2), type: 'verticalLine', time: T0 + 60 * 7 + 30 }]);
    expect(v.segments[0]).toEqual({ from: { x: 75, y: 0 }, to: { x: 75, y: 600 } });
    const [r] = shapes([{ id: ID(3), type: 'horizontalRay', at: at(10, 1.0) }]);
    expect(r.segments[0]).toEqual({ from: { x: 100, y: 1000 }, to: { x: 500, y: 1000 } });
    expect(hitTest([r], { x: 90, y: 1000 })).toBeNull();
  });

  it('a rectangle is hit inside and has four corner handles', () => {
    const [s] = shapes([{ id: ID(1), type: 'rectangle', a: at(5, 1.001), b: at(15, 1.0) }]);
    expect(s.handles.map((h) => h.key)).toEqual(['a', 'b', 'ab', 'ba']);
    expect(hitTest([s], { x: 100, y: 950 })).toEqual({ id: ID(1), part: 'body' });
    expect(hitTest([s], { x: 160 + HIT_TOLERANCE + 1, y: 950 })).toBeNull();
  });

  it('draws the seven Fibonacci levels between the anchors, labelled with ratio and price', () => {
    const [s] = shapes([{ id: ID(1), type: 'fibRetracement', a: at(5, 1.001), b: at(15, 1.002) }]);
    const levels = s.segments.filter((g) => g.label).map((g) => g.label);
    expect(levels).toEqual(['0 (1.00200)', '0.236 (1.00176)', '0.382 (1.00162)', '0.5 (1.00150)', '0.618 (1.00138)',
      '0.786 (1.00121)', '1 (1.00100)']);
  });

  it('a note is hit on its text box, sized from its lines', () => {
    const [s] = shapes([{ id: ID(1), type: 'text', at: at(10, 1.0), text: 'two\nlines!' }]);
    expect(s.text).toEqual({ x: 100, y: 1000 - 38, width: 6 * 7 + 8, height: 38, lines: ['two', 'lines!'] });
    expect(hitTest([s], { x: 120, y: 980 })).toEqual({ id: ID(1), part: 'body' });
    expect(hitTest([s], { x: 160, y: 980 })).toBeNull();
  });

  it('a position tool has a profit and a loss zone and handles for entry, stop, target and its end', () => {
    const [s] = shapes([{ id: ID(1), type: 'position', side: 'LONG', start: T0 + 600, end: T0 + 1800,
      entry: 1.0005, stopLoss: 1.0, takeProfit: 1.0015, lots: 1 }]);
    expect(s.areas).toEqual([
      { x1: 100, y1: 950, x2: 300, y2: 850, tone: 'profit' }, { x1: 100, y1: 950, x2: 300, y2: 1000, tone: 'loss' },
    ]);
    expect(s.handles.map((h) => h.key)).toEqual(['entry', 'stopLoss', 'takeProfit', 'end']);
    expect(hitTest([s], { x: 100, y: 1000 })).toEqual({ id: ID(1), part: 'stopLoss' });
  });
});
