// Drawings on the replay chart (plan docs/plans/replay-drawings.md): what a session saves,
// with the one validator both sides use. replay-service refuses anything
// validateDrawingsRequest refuses; the frontend checks every save with it first.
//
// Pure TypeScript with no imports, reached as '@forexedge/common/replay-drawings' (the
// frontend must not pull in the barrel's NestJS code).
//
// Every point is an anchor in market terms, { time, price }: time in whole UTC seconds (a
// bar's start, or a time between or after bars), price in the pair's quote currency. Never
// pixels: a pixel position means nothing after a zoom, a scroll or a timeframe change. The
// time bounds below are a sanity check that a pixel value (e.g. 350) can't pass.

export const DRAWING_TYPES = [
  'trendLine', 'horizontalLine', 'horizontalRay', 'verticalLine', 'rectangle', 'fibRetracement', 'text', 'position',
] as const;
export type DrawingType = (typeof DRAWING_TYPES)[number];

export const MAX_DRAWINGS = 200;
export const TEXT_MAX_CHARS = 200;
// 2000-01-01T00:00:00Z <= time < 2100-01-01T00:00:00Z
export const TIME_MIN = 946_684_800;
export const TIME_MAX = 4_102_444_800;
export const PRICE_MAX = 1_000_000;
// The order form's rule (frontend lib/replay MIN_LOTS/MAX_LOTS, replay-service's DTO)
export const LOTS_MIN = 0.01;
export const LOTS_MAX = 100;
// The Fibonacci retracement's levels, fixed (not saved)
export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

export interface Anchor { time: number; price: number }

export type PositionSide = 'LONG' | 'SHORT';

// One member per type, so a type name narrows to exactly its shape
export interface TwoPointDrawing<T extends 'trendLine' | 'rectangle' | 'fibRetracement'> { id: string; type: T; a: Anchor; b: Anchor }

export type Drawing =
  | TwoPointDrawing<'trendLine'> | TwoPointDrawing<'rectangle'> | TwoPointDrawing<'fibRetracement'>
  | { id: string; type: 'horizontalLine'; price: number }
  | { id: string; type: 'horizontalRay'; at: Anchor }
  | { id: string; type: 'verticalLine'; time: number }
  | { id: string; type: 'text'; at: Anchor; text: string }
  | {
    id: string; type: 'position'; side: PositionSide; start: number; end: number;
    entry: number; stopLoss: number; takeProfit: number; lots: number;
  };

export type DrawingOf<T extends DrawingType> = Extract<Drawing, { type: T }>;

// What GET answers and PUT takes: the whole list and its version (a stale version is a 409)
export interface DrawingsDocument {
  version: number;
  drawings: Drawing[];
}

// Each type's keys besides id and type, exactly
const KEYS: { [T in DrawingType]: string[] } = {
  trendLine: ['a', 'b'],
  rectangle: ['a', 'b'],
  fibRetracement: ['a', 'b'],
  horizontalLine: ['price'],
  horizontalRay: ['at'],
  verticalLine: ['time'],
  text: ['at', 'text'],
  position: ['side', 'start', 'end', 'entry', 'stopLoss', 'takeProfit', 'lots'],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Control characters other than the newline, format characters (e.g. U+202E, which makes
// text display as something else, or zero-width ones), line and paragraph separators
const TEXT_FORBIDDEN = /[\p{Cf}\p{Zl}\p{Zp}]|(?![\n])\p{Cc}/u;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

const isTime = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= TIME_MIN && v < TIME_MAX;
const isPrice = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= PRICE_MAX;
const TIME_ERROR = 'must be whole UTC seconds from 2000-01-01 to 2099-12-31';
const PRICE_ERROR = `must be a number above 0 and at most ${PRICE_MAX}`;

// Lots: 0.01-100 with at most 2 decimals (a tolerance far below one step absorbs only the
// binary representation of e.g. 0.29)
export function isValidLots(v: unknown): v is number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  const hundredths = Math.round(v * 100);
  return Math.abs(v * 100 - hundredths) < 1e-6 && hundredths >= LOTS_MIN * 100 && hundredths <= LOTS_MAX * 100;
}

// A note's text, trimmed, or the reason it is refused
export function normalizeNoteText(raw: unknown): { text: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'must be text' };
  if (TEXT_FORBIDDEN.test(raw)) return { error: 'must not contain control or invisible formatting characters' };
  const text = raw.trim();
  const length = [...text].length; // code points: an emoji is one
  if (length < 1 || length > TEXT_MAX_CHARS) return { error: `must be 1 to ${TEXT_MAX_CHARS} characters` };
  return { text };
}

// The order the levels must be in: LONG stop < entry < target, SHORT target < entry < stop
export function positionLevelsError(side: PositionSide, entry: number, stopLoss: number, takeProfit: number): string | null {
  if (side === 'LONG') {
    if (!(stopLoss < entry)) return 'the stop loss of a long must be below the entry';
    if (!(takeProfit > entry)) return 'the take profit of a long must be above the entry';
  } else {
    if (!(stopLoss > entry)) return 'the stop loss of a short must be above the entry';
    if (!(takeProfit < entry)) return 'the take profit of a short must be below the entry';
  }
  return null;
}

function checkAnchor(value: unknown, at: string, errors: string[]): Anchor | null {
  if (!isPlainObject(value)) { errors.push(`${at}: must be an object { time, price }`); return null; }
  let ok = true;
  for (const key of Object.keys(value)) {
    if (key !== 'time' && key !== 'price') { errors.push(`${at}.${key}: unknown field`); ok = false; }
  }
  if (!isTime(value['time'])) { errors.push(`${at}.time: ${TIME_ERROR}`); ok = false; }
  if (!isPrice(value['price'])) { errors.push(`${at}.price: ${PRICE_ERROR}`); ok = false; }
  return ok ? { time: value['time'] as number, price: value['price'] as number } : null;
}

// One drawing's fields after id and type, normalised, or null with the reasons in errors
function checkBody(type: DrawingType, item: Record<string, unknown>, at: string, errors: string[]): Record<string, unknown> | null {
  const before = errors.length;
  switch (type) {
    case 'trendLine':
    case 'rectangle':
    case 'fibRetracement': {
      const a = checkAnchor(item['a'], `${at}.a`, errors);
      const b = checkAnchor(item['b'], `${at}.b`, errors);
      if (!a || !b) return null;
      if (type === 'trendLine' && a.time === b.time && a.price === b.price) errors.push(`${at}: the two points must differ`);
      if (type === 'rectangle' && (a.time === b.time || a.price === b.price)) errors.push(`${at}: the rectangle must have a width and a height`);
      if (type === 'fibRetracement' && a.price === b.price) errors.push(`${at}: the two prices must differ`);
      return errors.length === before ? { a, b } : null;
    }
    case 'horizontalLine':
      if (!isPrice(item['price'])) { errors.push(`${at}.price: ${PRICE_ERROR}`); return null; }
      return { price: item['price'] };
    case 'horizontalRay': {
      const anchor = checkAnchor(item['at'], `${at}.at`, errors);
      return anchor ? { at: anchor } : null;
    }
    case 'verticalLine':
      if (!isTime(item['time'])) { errors.push(`${at}.time: ${TIME_ERROR}`); return null; }
      return { time: item['time'] };
    case 'text': {
      const anchor = checkAnchor(item['at'], `${at}.at`, errors);
      const note = normalizeNoteText(item['text']);
      if ('error' in note) errors.push(`${at}.text: ${note.error}`);
      return anchor && 'text' in note ? { at: anchor, text: note.text } : null;
    }
    case 'position': {
      const { side, start, end, entry, stopLoss, takeProfit, lots } = item;
      if (side !== 'LONG' && side !== 'SHORT') errors.push(`${at}.side: must be LONG or SHORT`);
      if (!isTime(start)) errors.push(`${at}.start: ${TIME_ERROR}`);
      if (!isTime(end)) errors.push(`${at}.end: ${TIME_ERROR}`);
      for (const [key, v] of [['entry', entry], ['stopLoss', stopLoss], ['takeProfit', takeProfit]] as const) {
        if (!isPrice(v)) errors.push(`${at}.${key}: ${PRICE_ERROR}`);
      }
      if (!isValidLots(lots)) errors.push(`${at}.lots: must be from ${LOTS_MIN} to ${LOTS_MAX}, with at most 2 decimals`);
      if (errors.length !== before) return null;
      if ((start as number) >= (end as number)) errors.push(`${at}: start must be before end`);
      const levels = positionLevelsError(side as PositionSide, entry as number, stopLoss as number, takeProfit as number);
      if (levels) errors.push(`${at}: ${levels}`);
      return errors.length === before
        ? { side, start, end, entry, stopLoss, takeProfit, lots: Math.round((lots as number) * 100) / 100 }
        : null;
    }
  }
}

export type DrawingsValidation = { ok: true; value: DrawingsDocument } | { ok: false; errors: string[] };

// The body of PUT /sessions/:id/drawings: { version, drawings }. Every key is known, every
// value checked; the answer is the normalised document (ids lower-case, note text trimmed)
// or every reason it was refused.
export function validateDrawingsRequest(raw: unknown): DrawingsValidation {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ['body must be an object { version, drawings }'] };
  for (const key of Object.keys(raw)) {
    if (key !== 'version' && key !== 'drawings') errors.push(`${key}: unknown field`);
  }
  const version = raw['version'];
  if (!(typeof version === 'number' && Number.isSafeInteger(version) && version >= 0)) {
    errors.push('version: must be a whole number >= 0');
  }
  const list = raw['drawings'];
  if (!Array.isArray(list)) return { ok: false, errors: [...errors, 'drawings: must be a list'] };
  if (list.length > MAX_DRAWINGS) errors.push(`drawings: at most ${MAX_DRAWINGS} per session`);

  const ids = new Set<string>();
  const drawings: Drawing[] = [];
  list.slice(0, MAX_DRAWINGS).forEach((item, i) => {
    const at = `drawings[${i}]`;
    if (!isPlainObject(item)) { errors.push(`${at}: must be an object`); return; }
    const { id, type } = item;
    let idOk = false;
    if (typeof id !== 'string' || !UUID.test(id)) errors.push(`${at}.id: must be a uuid`);
    else if (ids.has(id.toLowerCase())) errors.push(`${at}.id: used twice`);
    else { ids.add(id.toLowerCase()); idOk = true; }
    if (typeof type !== 'string' || !(DRAWING_TYPES as readonly string[]).includes(type)) {
      errors.push(`${at}.type: must be one of ${DRAWING_TYPES.join(', ')}`);
      return;
    }
    const keys = KEYS[type as DrawingType];
    let keysOk = true;
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'type' && !keys.includes(key)) {
        errors.push(`${at}.${key}: unknown field for ${type}`);
        keysOk = false;
      }
    }
    for (const key of keys) {
      if (!(key in item)) { errors.push(`${at}.${key}: missing`); keysOk = false; }
    }
    if (!keysOk) return;
    const body = checkBody(type as DrawingType, item, at, errors);
    if (body && idOk) drawings.push({ id: (id as string).toLowerCase(), type, ...body } as Drawing);
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { version: version as number, drawings } };
}
