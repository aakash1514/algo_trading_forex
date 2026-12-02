// Built-in indicators on the replay chart (plan docs/plans/replay-indicators.md): the
// settings a session saves, with the one validator both sides use. replay-service refuses
// anything validateIndicatorsRequest refuses; the frontend builds its dialogs from the same
// specs, so a range can't differ between the two.
//
// Pure TypeScript with no imports, reached as '@forexedge/common/replay-indicators' (the
// frontend must not pull in the barrel's NestJS code). There is no free-text field: every
// value is a number in a range, a member of a list, a colour or a uuid.

export const INDICATOR_TYPES = ['SMA', 'EMA', 'BB', 'RSI', 'MACD', 'ATR', 'STOCH'] as const;
export type IndicatorType = (typeof INDICATOR_TYPES)[number];

// Bid prices of a bar (the chart draws bid candles)
export const PRICE_SOURCES = ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4'] as const;
export type PriceSource = (typeof PRICE_SOURCES)[number];

export const MAX_INDICATORS = 20;
export const PERIOD_MIN = 1;
export const PERIOD_MAX = 500;

export type FieldSpec =
  | { kind: 'int'; label: string; min: number; max: number }
  | { kind: 'decimal'; label: string; min: number; max: number; step: number; decimals: number }
  | { kind: 'source'; label: string }
  | { kind: 'color'; label: string };

export interface SmaSettings { period: number; source: PriceSource; color: string; lineWidth: number }
export type EmaSettings = SmaSettings;
export interface BbSettings {
  period: number; source: PriceSource; stdDev: number;
  upperColor: string; middleColor: string; lowerColor: string; lineWidth: number;
}
export interface RsiSettings {
  period: number; source: PriceSource; upperLevel: number; lowerLevel: number; color: string; lineWidth: number;
}
export interface MacdSettings {
  fastPeriod: number; slowPeriod: number; signalPeriod: number; source: PriceSource;
  macdColor: string; signalColor: string; histUpColor: string; histDownColor: string; lineWidth: number;
}
export interface AtrSettings { period: number; color: string; lineWidth: number }
export interface StochSettings {
  kPeriod: number; kSmoothing: number; dPeriod: number; upperLevel: number; lowerLevel: number;
  kColor: string; dColor: string; lineWidth: number;
}

export interface IndicatorSettingsByType {
  SMA: SmaSettings; EMA: EmaSettings; BB: BbSettings; RSI: RsiSettings; MACD: MacdSettings; ATR: AtrSettings;
  STOCH: StochSettings;
}

// One saved indicator: id from the browser (a uuid), shown or hidden, its type's settings
export type IndicatorConfig = {
  [T in IndicatorType]: { id: string; type: T; visible: boolean; settings: IndicatorSettingsByType[T] }
}[IndicatorType];

// What GET answers and PUT takes: the whole list and its version (a stale version is a 409)
export interface IndicatorsDocument {
  version: number;
  indicators: IndicatorConfig[];
}

export interface IndicatorSpec<T extends IndicatorType> {
  label: string;
  pane: 'price' | 'own';   // over the candles, or a pane of its own below them
  fields: { [K in keyof IndicatorSettingsByType[T]]: FieldSpec };
  defaults: IndicatorSettingsByType[T];
}

const period = (label = 'Period'): FieldSpec => ({ kind: 'int', label, min: PERIOD_MIN, max: PERIOD_MAX });
const lineWidth: FieldSpec = { kind: 'int', label: 'Line width', min: 1, max: 4 };
const source: FieldSpec = { kind: 'source', label: 'Source' };
const color = (label = 'Colour'): FieldSpec => ({ kind: 'color', label });
const upperLevel: FieldSpec = { kind: 'int', label: 'Upper level', min: 50, max: 100 };
const lowerLevel: FieldSpec = { kind: 'int', label: 'Lower level', min: 0, max: 50 };

export const INDICATOR_SPECS: { [T in IndicatorType]: IndicatorSpec<T> } = {
  SMA: {
    label: 'Simple moving average', pane: 'price',
    fields: { period: period(), source, color: color(), lineWidth },
    defaults: { period: 20, source: 'close', color: '#f59e0b', lineWidth: 2 },
  },
  EMA: {
    label: 'Exponential moving average', pane: 'price',
    fields: { period: period(), source, color: color(), lineWidth },
    defaults: { period: 20, source: 'close', color: '#38bdf8', lineWidth: 2 },
  },
  BB: {
    label: 'Bollinger Bands', pane: 'price',
    fields: {
      period: period(), source,
      stdDev: { kind: 'decimal', label: 'Std-dev multiplier', min: 0.1, max: 10, step: 0.1, decimals: 1 },
      upperColor: color('Upper band'), middleColor: color('Middle band'), lowerColor: color('Lower band'), lineWidth,
    },
    defaults: {
      period: 20, source: 'close', stdDev: 2, upperColor: '#a78bfa', middleColor: '#f472b6', lowerColor: '#a78bfa',
      lineWidth: 1,
    },
  },
  RSI: {
    label: 'Relative strength index', pane: 'own',
    fields: { period: period(), source, upperLevel, lowerLevel, color: color(), lineWidth },
    defaults: { period: 14, source: 'close', upperLevel: 70, lowerLevel: 30, color: '#c084fc', lineWidth: 2 },
  },
  MACD: {
    label: 'MACD', pane: 'own',
    fields: {
      fastPeriod: period('Fast period'), slowPeriod: period('Slow period'), signalPeriod: period('Signal period'), source,
      macdColor: color('MACD line'), signalColor: color('Signal line'), histUpColor: color('Histogram up'),
      histDownColor: color('Histogram down'), lineWidth,
    },
    defaults: {
      fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, source: 'close', macdColor: '#38bdf8', signalColor: '#f59e0b',
      histUpColor: '#26a69a', histDownColor: '#ef5350', lineWidth: 2,
    },
  },
  ATR: {
    label: 'Average true range', pane: 'own',
    fields: { period: period(), color: color(), lineWidth },
    defaults: { period: 14, color: '#f87171', lineWidth: 2 },
  },
  STOCH: {
    label: 'Stochastic', pane: 'own',
    fields: {
      kPeriod: period('%K period'), kSmoothing: period('%K smoothing'), dPeriod: period('%D period'), upperLevel, lowerLevel,
      kColor: color('%K line'), dColor: color('%D line'), lineWidth,
    },
    defaults: {
      kPeriod: 14, kSmoothing: 1, dPeriod: 3, upperLevel: 80, lowerLevel: 20, kColor: '#38bdf8', dColor: '#f59e0b',
      lineWidth: 2,
    },
  },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COLOR = /^#[0-9a-f]{6}$/i;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

// A field's value, normalised, or the reason it is refused
function checkField(spec: FieldSpec, value: unknown): { value: unknown } | { error: string } {
  switch (spec.kind) {
    case 'int':
      return typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max
        ? { value } : { error: `must be a whole number from ${spec.min} to ${spec.max}` };
    case 'decimal': {
      const scale = 10 ** spec.decimals;
      const steps = typeof value === 'number' && Number.isFinite(value) ? Math.round(value * scale) : NaN;
      // a whole number of steps (0.1 arrives as 0.1, not exactly 1/10; a tolerance far
      // below one step absorbs only that representation error)
      const onStep = Number.isFinite(steps) && Math.abs((value as number) * scale - steps) < 1e-6;
      const normalised = steps / scale;
      return onStep && normalised >= spec.min && normalised <= spec.max
        ? { value: normalised }
        : { error: `must be a number from ${spec.min} to ${spec.max} in steps of ${spec.step}` };
    }
    case 'source':
      return typeof value === 'string' && (PRICE_SOURCES as readonly string[]).includes(value)
        ? { value } : { error: `must be one of ${PRICE_SOURCES.join(', ')}` };
    case 'color':
      return typeof value === 'string' && COLOR.test(value)
        ? { value: value.toLowerCase() } : { error: 'must be a colour like #1a2b3c' };
  }
}

// Rules between fields of one type
function crossFieldErrors(type: IndicatorType, s: Record<string, unknown>): string[] {
  if (type === 'MACD' && (s['fastPeriod'] as number) >= (s['slowPeriod'] as number)) {
    return ['fastPeriod must be smaller than slowPeriod'];
  }
  return [];
}

export type IndicatorsValidation = { ok: true; value: IndicatorsDocument } | { ok: false; errors: string[] };

// The body of PUT /sessions/:id/indicators: { version, indicators }. Every key is known,
// every value checked; the answer is the normalised document (colours lower-case,
// decimals on their step) or every reason it was refused.
export function validateIndicatorsRequest(raw: unknown): IndicatorsValidation {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ['body must be an object { version, indicators }'] };
  for (const key of Object.keys(raw)) {
    if (key !== 'version' && key !== 'indicators') errors.push(`${key}: unknown field`);
  }
  const version = raw['version'];
  if (!(typeof version === 'number' && Number.isSafeInteger(version) && version >= 0)) {
    errors.push('version: must be a whole number >= 0');
  }
  const list = raw['indicators'];
  if (!Array.isArray(list)) return { ok: false, errors: [...errors, 'indicators: must be a list'] };
  if (list.length > MAX_INDICATORS) errors.push(`indicators: at most ${MAX_INDICATORS} per session`);

  const ids = new Set<string>();
  const indicators: IndicatorConfig[] = [];
  list.slice(0, MAX_INDICATORS).forEach((item, i) => {
    const at = `indicators[${i}]`;
    if (!isPlainObject(item)) { errors.push(`${at}: must be an object`); return; }
    for (const key of Object.keys(item)) {
      if (!['id', 'type', 'visible', 'settings'].includes(key)) errors.push(`${at}.${key}: unknown field`);
    }
    const { id, type, visible, settings } = item;
    if (typeof id !== 'string' || !UUID.test(id)) errors.push(`${at}.id: must be a uuid`);
    else if (ids.has(id.toLowerCase())) errors.push(`${at}.id: used twice`);
    else ids.add(id.toLowerCase());
    if (typeof visible !== 'boolean') errors.push(`${at}.visible: must be true or false`);
    if (typeof type !== 'string' || !(INDICATOR_TYPES as readonly string[]).includes(type)) {
      errors.push(`${at}.type: must be one of ${INDICATOR_TYPES.join(', ')}`);
      return;
    }
    const spec = INDICATOR_SPECS[type as IndicatorType];
    if (!isPlainObject(settings)) { errors.push(`${at}.settings: must be an object`); return; }
    const fields = spec.fields as Record<string, FieldSpec>;
    const out: Record<string, unknown> = {};
    let fieldsOk = true;
    for (const key of Object.keys(settings)) {
      if (!(key in fields)) { errors.push(`${at}.settings.${key}: unknown setting for ${type}`); fieldsOk = false; }
    }
    for (const [key, fieldSpec] of Object.entries(fields)) {
      if (!(key in settings)) { errors.push(`${at}.settings.${key}: missing`); fieldsOk = false; continue; }
      const checked = checkField(fieldSpec, settings[key]);
      if ('error' in checked) { errors.push(`${at}.settings.${key}: ${checked.error}`); fieldsOk = false; }
      else out[key] = checked.value;
    }
    if (fieldsOk) errors.push(...crossFieldErrors(type as IndicatorType, out).map((e) => `${at}.settings: ${e}`));
    if (typeof id === 'string' && typeof visible === 'boolean') {
      // every key was checked against its type's spec above, so the shape is that type's
      indicators.push({ id: id.toLowerCase(), type, visible, settings: out } as unknown as IndicatorConfig);
    }
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { version: version as number, indicators } };
}

// A new indicator of a type, with that type's defaults
export function defaultIndicator<T extends IndicatorType>(type: T, id: string): IndicatorConfig {
  return { id, type, visible: true, settings: { ...INDICATOR_SPECS[type].defaults } } as IndicatorConfig;
}

// "EMA 50 close", "MACD 12 26 9 close", "Stoch 14 1 3": the legend's name for an instance
export function indicatorTitle(config: IndicatorConfig): string {
  switch (config.type) {
    case 'SMA':
    case 'EMA':
    case 'RSI':
      return `${config.type} ${config.settings.period} ${config.settings.source}`;
    case 'BB':
      return `BB ${config.settings.period} ${config.settings.stdDev} ${config.settings.source}`;
    case 'MACD':
      return `MACD ${config.settings.fastPeriod} ${config.settings.slowPeriod} ${config.settings.signalPeriod} ${config.settings.source}`;
    case 'ATR':
      return `ATR ${config.settings.period}`;
    case 'STOCH':
      return `Stoch ${config.settings.kPeriod} ${config.settings.kSmoothing} ${config.settings.dPeriod}`;
  }
}
