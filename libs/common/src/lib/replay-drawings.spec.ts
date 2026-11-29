import {
  Drawing, DrawingOf, DRAWING_TYPES, FIB_LEVELS, isValidLots, MAX_DRAWINGS, normalizeNoteText, TIME_MAX, TIME_MIN,
  validateDrawingsRequest,
} from './replay-drawings';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const body = (drawings: unknown[], version = 0) => ({ version, drawings });
const errorsOf = (raw: unknown) => {
  const r = validateDrawingsRequest(raw);
  return r.ok ? [] : r.errors;
};
// 2022-03-16 14:00 and 14:05 UTC; EUR/USD prices
const T1 = Date.UTC(2022, 2, 16, 14, 0) / 1000;
const T2 = T1 + 300;
const A = { time: T1, price: 1.10012 };
const B = { time: T2, price: 1.10245 };

const one: { [K in Drawing['type']]: DrawingOf<K> } = {
  trendLine: { id: ID(1), type: 'trendLine', a: A, b: B },
  rectangle: { id: ID(2), type: 'rectangle', a: A, b: B },
  fibRetracement: { id: ID(3), type: 'fibRetracement', a: A, b: B },
  horizontalLine: { id: ID(4), type: 'horizontalLine', price: 1.1 },
  horizontalRay: { id: ID(5), type: 'horizontalRay', at: A },
  verticalLine: { id: ID(6), type: 'verticalLine', time: T1 },
  text: { id: ID(7), type: 'text', at: A, text: 'FOMC reaction' },
  position: {
    id: ID(8), type: 'position', side: 'LONG', start: T1, end: T2, entry: 1.1, stopLoss: 1.099, takeProfit: 1.102, lots: 0.5,
  },
};
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...one.horizontalLine, id: ID(i + 1) }));

describe('replay drawings', () => {
  it('accepts every type and an empty list', () => {
    const all = DRAWING_TYPES.map((t) => one[t]);
    expect(validateDrawingsRequest(body(all, 4))).toEqual({ ok: true, value: { version: 4, drawings: all } });
    expect(validateDrawingsRequest(body([]))).toEqual({ ok: true, value: { version: 0, drawings: [] } });
  });

  it('takes at most 200 drawings: the 200th is accepted, the 201st refused', () => {
    expect(MAX_DRAWINGS).toBe(200);
    // the literal limit, not MAX_DRAWINGS + 1: a raised constant must fail here
    expect(validateDrawingsRequest(body(many(200))).ok).toBe(true);
    expect(errorsOf(body(many(201)))).toEqual(['drawings: at most 200 per session']);
  });

  it('refuses an unknown type, an unknown key and a missing key', () => {
    expect(errorsOf(body([{ id: ID(1), type: 'arrow', a: A, b: B }])))
      .toEqual([`drawings[0].type: must be one of ${DRAWING_TYPES.join(', ')}`]);
    expect(errorsOf(body([{ ...one.trendLine, color: '#ff0000' }]))).toEqual(['drawings[0].color: unknown field for trendLine']);
    expect(errorsOf(body([{ id: ID(1), type: 'trendLine', a: A }]))).toEqual(['drawings[0].b: missing']);
    expect(errorsOf(body([{ ...one.trendLine, a: { ...A, x: 3 } }]))).toEqual(['drawings[0].a.x: unknown field']);
    expect(errorsOf({ version: 0, drawings: [], extra: 1 })).toEqual(['extra: unknown field']);
  });

  it('refuses a pixel position where a time belongs (anchors are time and price)', () => {
    // what a pointer event gives: x = 350, y = 212 (CSS pixels)
    expect(errorsOf(body([{ ...one.trendLine, a: { time: 350, price: 212 } }])))
      .toEqual(['drawings[0].a.time: must be whole UTC seconds from 2000-01-01 to 2099-12-31']);
    expect(errorsOf(body([{ ...one.verticalLine, time: TIME_MIN - 1 }]))).toHaveLength(1);
    expect(errorsOf(body([{ ...one.verticalLine, time: TIME_MAX }]))).toHaveLength(1);
    expect(errorsOf(body([{ ...one.verticalLine, time: TIME_MIN }]))).toEqual([]);
    // milliseconds instead of seconds are out of range too
    expect(errorsOf(body([{ ...one.verticalLine, time: T1 * 1000 }]))).toHaveLength(1);
    expect(errorsOf(body([{ ...one.verticalLine, time: T1 + 0.5 }]))).toHaveLength(1);
  });

  it('takes finite positive prices only', () => {
    for (const price of [0, -1, NaN, Infinity, '1.1', null, 1_000_001]) {
      expect(errorsOf(body([{ ...one.horizontalLine, price }]))).toEqual(['drawings[0].price: must be a number above 0 and at most 1000000']);
    }
  });

  it('refuses degenerate shapes', () => {
    expect(errorsOf(body([{ ...one.trendLine, b: A }]))).toEqual(['drawings[0]: the two points must differ']);
    expect(errorsOf(body([{ ...one.rectangle, b: { ...B, time: A.time } }]))).toEqual(['drawings[0]: the rectangle must have a width and a height']);
    expect(errorsOf(body([{ ...one.fibRetracement, b: { ...B, price: A.price } }]))).toEqual(['drawings[0]: the two prices must differ']);
    // a vertical trend line is fine
    expect(errorsOf(body([{ ...one.trendLine, b: { ...B, time: A.time } }]))).toEqual([]);
  });

  it('checks the position tool: levels on the right side of the entry, lots and times', () => {
    const long = one.position;
    expect(errorsOf(body([{ ...long, stopLoss: 1.1 }]))).toEqual(['drawings[0]: the stop loss of a long must be below the entry']);
    expect(errorsOf(body([{ ...long, takeProfit: 1.0995 }]))).toEqual(['drawings[0]: the take profit of a long must be above the entry']);
    const short = { ...long, side: 'SHORT', stopLoss: 1.101, takeProfit: 1.098 };
    expect(errorsOf(body([short]))).toEqual([]);
    expect(errorsOf(body([{ ...short, stopLoss: 1.0999 }]))).toEqual(['drawings[0]: the stop loss of a short must be above the entry']);
    expect(errorsOf(body([{ ...short, takeProfit: 1.1001 }]))).toEqual(['drawings[0]: the take profit of a short must be below the entry']);
    expect(errorsOf(body([{ ...long, side: 'BUY' }]))).toEqual(['drawings[0].side: must be LONG or SHORT']);
    expect(errorsOf(body([{ ...long, end: long.start }]))).toEqual(['drawings[0]: start must be before end']);
    for (const lots of [0, 0.001, 100.01, 1.005, '1']) {
      expect(errorsOf(body([{ ...long, lots }]))).toEqual(['drawings[0].lots: must be from 0.01 to 100, with at most 2 decimals']);
    }
    expect(isValidLots(0.29)).toBe(true);
    expect(isValidLots(100)).toBe(true);
    expect(isValidLots(0.01)).toBe(true);
  });

  it('keeps a note plain text: 1-200 code points, newlines allowed, no control or invisible characters', () => {
    expect(normalizeNoteText('  two\nlines  ')).toEqual({ text: 'two\nlines' });
    expect(normalizeNoteText('😀'.repeat(200))).toEqual({ text: '😀'.repeat(200) });
    expect(normalizeNoteText('x'.repeat(201))).toEqual({ error: 'must be 1 to 200 characters' });
    expect(normalizeNoteText('   ')).toEqual({ error: 'must be 1 to 200 characters' });
    for (const bad of ['a\tb', 'a\u0000b', 'a‮b', 'a​b', 'a b', 'a\rb']) {
      expect(normalizeNoteText(bad)).toEqual({ error: 'must not contain control or invisible formatting characters' });
    }
    // HTML is just text (it is drawn on a canvas, never parsed)
    expect(normalizeNoteText('<img src=x onerror=alert(1)>')).toEqual({ text: '<img src=x onerror=alert(1)>' });
    const r = validateDrawingsRequest(body([{ ...one.text, text: ' note ' }]));
    expect(r.ok && r.value.drawings[0]).toEqual({ ...one.text, text: 'note' });
  });

  it('refuses a duplicate id and a non-uuid, and lower-cases ids', () => {
    expect(errorsOf(body([one.trendLine, { ...one.rectangle, id: ID(1) }]))).toEqual(['drawings[1].id: used twice']);
    expect(errorsOf(body([{ ...one.trendLine, id: 'x' }]))).toEqual(['drawings[0].id: must be a uuid']);
    const upper = ID(1).replace('4000', '4ABC');
    const r = validateDrawingsRequest(body([{ ...one.trendLine, id: upper.toUpperCase() }]));
    expect(r.ok && r.value.drawings[0].id).toBe(upper.toLowerCase());
  });

  it('refuses a bad version or body', () => {
    expect(errorsOf({ version: -1, drawings: [] })).toEqual(['version: must be a whole number >= 0']);
    expect(errorsOf({ version: 1.5, drawings: [] })).toEqual(['version: must be a whole number >= 0']);
    expect(errorsOf([])).toEqual(['body must be an object { version, drawings }']);
    expect(errorsOf({ version: 0, drawings: {} })).toEqual(['drawings: must be a list']);
  });

  it('has the agreed Fibonacci levels', () => {
    expect(FIB_LEVELS).toEqual([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]);
  });

  it('has no import (the frontend loads this file alone)', () => {
    const text: string = require('fs').readFileSync(require.resolve('./replay-drawings.ts'), 'utf8');
    expect(text).not.toMatch(/^\s*import\s/m);
    expect(text).not.toMatch(/require\(/);
  });
});
