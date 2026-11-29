import { validateDrawingsRequest, type Drawing } from '@forexedge/common/replay-drawings';
import { clicksNeeded, createDrawing, dragDrawing, POSITION_DEFAULT_BARS } from './edit';
import type { TimeAxis } from './geometry';

const T0 = Date.UTC(2022, 2, 16, 12) / 1000;
const axis: TimeAxis = { times: Array.from({ length: 50 }, (_, i) => T0 + 60 * i), stepSeconds: 60 };
const ID = '00000000-0000-4000-8000-000000000001';
const at = (bar: number, price: number) => ({ time: T0 + 60 * bar, price });
const ctx = { id: ID, axis, decimals: 5, riskPoints: 100, lots: 0.1 };
const valid = (d: Drawing | null) => validateDrawingsRequest({ version: 0, drawings: [d] }).ok;

describe('creating and dragging drawings', () => {
  it('needs two clicks for two-point shapes, one for the rest', () => {
    expect(['trendLine', 'rectangle', 'fibRetracement'].map((t) => clicksNeeded(t as never))).toEqual([2, 2, 2]);
    expect(['horizontalLine', 'horizontalRay', 'verticalLine', 'text', 'long', 'short'].map((t) => clicksNeeded(t as never)))
      .toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('creates each type as a drawing the server accepts, and refuses degenerate ones', () => {
    const a = at(5, 1.1);
    const b = at(9, 1.102);
    for (const tool of ['trendLine', 'rectangle', 'fibRetracement'] as const) {
      expect(valid(createDrawing(tool, [a, b], null, ctx))).toBe(true);
      expect(createDrawing(tool, [a, a], null, ctx)).toBeNull();
    }
    for (const tool of ['horizontalLine', 'horizontalRay', 'verticalLine'] as const) expect(valid(createDrawing(tool, [a], null, ctx))).toBe(true);
    expect(createDrawing('text', [a], 'note', ctx)).toEqual({ id: ID, type: 'text', at: a, text: 'note' });
    expect(createDrawing('text', [a], null, ctx)).toBeNull();
  });

  it('places a position tool with the stop one risk away and the target two', () => {
    const long = createDrawing('long', [at(5, 1.1)], null, ctx);
    expect(long).toEqual({ id: ID, type: 'position', side: 'LONG', start: T0 + 300, end: T0 + 60 * (5 + POSITION_DEFAULT_BARS),
      entry: 1.1, stopLoss: 1.099, takeProfit: 1.102, lots: 0.1 });
    const short = createDrawing('short', [at(5, 1.1)], null, ctx);
    expect(short).toMatchObject({ side: 'SHORT', stopLoss: 1.101, takeProfit: 1.098 });
    expect(valid(long) && valid(short)).toBe(true);
  });

  it('moves a handle to the pointer, and the whole drawing by whole bars and price', () => {
    const line: Drawing = { id: ID, type: 'trendLine', a: at(5, 1.1), b: at(9, 1.102) };
    expect(dragDrawing(line, 'b', at(9, 1.102), at(12, 1.1031), { axis, decimals: 5 })).toEqual({ ...line, b: at(12, 1.1031) });
    expect(dragDrawing(line, 'body', at(7, 1.101), at(10, 1.1015), { axis, decimals: 5 }))
      .toEqual({ ...line, a: at(8, 1.1005), b: at(12, 1.1025) });
    // a drag that would collapse it is ignored
    expect(dragDrawing(line, 'b', at(9, 1.102), at(5, 1.1), { axis, decimals: 5 })).toBe(line);
  });

  it('keeps a position tool\'s levels on the right side of the entry while dragging', () => {
    const long = createDrawing('long', [at(5, 1.1)], null, ctx) as Extract<Drawing, { type: 'position' }>;
    const c = { axis, decimals: 5 };
    expect(dragDrawing(long, 'stopLoss', at(5, 1.099), at(5, 1.105), c)).toMatchObject({ stopLoss: 1.09999 });
    expect(dragDrawing(long, 'takeProfit', at(5, 1.102), at(5, 1.09), c)).toMatchObject({ takeProfit: 1.10001 });
    expect(dragDrawing(long, 'entry', at(5, 1.1), at(6, 1.2), c)).toMatchObject({ entry: 1.10199, start: T0 + 360 });
    expect(dragDrawing(long, 'end', at(25, 1.1), at(2, 1.1), c)).toMatchObject({ end: T0 + 360 });
    for (const part of ['stopLoss', 'takeProfit', 'entry', 'end', 'body'] as const) {
      expect(valid(dragDrawing(long, part, at(5, 1.1), at(3, 1.3), c))).toBe(true);
    }
  });
});
