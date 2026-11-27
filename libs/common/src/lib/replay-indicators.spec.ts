import {
  defaultIndicator, FieldSpec, INDICATOR_SPECS, INDICATOR_TYPES, IndicatorType, indicatorTitle, MAX_INDICATORS,
  PERIOD_MAX, PERIOD_MIN, validateIndicatorsRequest,
} from './replay-indicators';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const body = (indicators: unknown[], version = 0) => ({ version, indicators });
const withSetting = (type: IndicatorType, key: string, value: unknown) => {
  const ind = defaultIndicator(type, ID(1)) as unknown as { settings: Record<string, unknown> };
  return { ...ind, settings: { ...ind.settings, [key]: value } };
};
const errorsOf = (raw: unknown) => {
  const r = validateIndicatorsRequest(raw);
  return r.ok ? [] : r.errors;
};

describe('replay indicator settings', () => {
  it('accepts every type with its defaults, and an empty list', () => {
    const all = INDICATOR_TYPES.map((t, i) => defaultIndicator(t, ID(i)));
    const r = validateIndicatorsRequest(body(all, 3));
    expect(r).toEqual({ ok: true, value: { version: 3, indicators: all } });
    expect(validateIndicatorsRequest(body([]))).toEqual({ ok: true, value: { version: 0, indicators: [] } });
  });

  it('has no VWAP (no real traded volume in the history; BACKLOG)', () => {
    expect(INDICATOR_TYPES).not.toContain('VWAP');
    expect(errorsOf(body([{ id: ID(1), type: 'VWAP', visible: true, settings: {} }])))
      .toEqual(['indicators[0].type: must be one of SMA, EMA, BB, RSI, MACD, ATR, STOCH']);
  });

  it('refuses an unknown type', () => {
    expect(errorsOf(body([{ id: ID(1), type: 'FOO', visible: true, settings: {} }]))).toHaveLength(1);
    expect(errorsOf(body([{ id: ID(1), type: 'sma', visible: true, settings: {} }]))).toHaveLength(1);
  });

  // Every int field of every type, at both ends and just outside them
  const intFields = INDICATOR_TYPES.flatMap((type) =>
    Object.entries(INDICATOR_SPECS[type].fields as Record<string, FieldSpec>)
      .filter(([, f]) => f.kind === 'int')
      .map(([key, f]) => [type, key, f] as [IndicatorType, string, Extract<FieldSpec, { kind: 'int' }>]));

  it('checks every whole-number field', () => {
    expect(intFields.length).toBeGreaterThan(10);
    for (const [type, key, f] of intFields) {
      const ok = (v: number) => {
        const s = withSetting(type, key, v);
        // MACD's fast < slow: fast 500 or slow 1 can never hold, so those two are refused by
        // the cross rule instead (and the other period moves out of the way otherwise)
        if (type === 'MACD' && ((key === 'fastPeriod' && v === PERIOD_MAX) || (key === 'slowPeriod' && v === PERIOD_MIN))) {
          expect(errorsOf(body([s]))).toEqual(['indicators[0].settings: fastPeriod must be smaller than slowPeriod']);
          return;
        }
        if (type === 'MACD' && key === 'fastPeriod') s.settings['slowPeriod'] = PERIOD_MAX;
        if (type === 'MACD' && key === 'slowPeriod') s.settings['fastPeriod'] = PERIOD_MIN;
        expect([type, key, v, errorsOf(body([s]))]).toEqual([type, key, v, []]);
      };
      ok(f.min);
      ok(f.max);
      for (const bad of [f.min - 1, f.max + 1, f.min + 0.5, Number.NaN, Number.POSITIVE_INFINITY, String(f.min), null]) {
        expect([type, key, bad, errorsOf(body([withSetting(type, key, bad)])).length]).toEqual([type, key, bad, 1]);
      }
    }
  });

  it('periods are 1-500: 0 and 501 are refused', () => {
    expect(errorsOf(body([withSetting('SMA', 'period', 0)])))
      .toEqual(['indicators[0].settings.period: must be a whole number from 1 to 500']);
    expect(errorsOf(body([withSetting('RSI', 'period', 501)]))).toHaveLength(1);
    expect(errorsOf(body([withSetting('SMA', 'period', 1)]))).toEqual([]);
    expect(errorsOf(body([withSetting('SMA', 'period', 500)]))).toEqual([]);
  });

  it('std-dev is 0.1-10 in steps of 0.1, normalised', () => {
    const ok = (v: number, expected: number) => {
      const r = validateIndicatorsRequest(body([withSetting('BB', 'stdDev', v)]));
      expect(r.ok && (r.value.indicators[0].settings as { stdDev: number }).stdDev).toBe(expected);
    };
    ok(0.1, 0.1);
    ok(10, 10);
    ok(2.5, 2.5);
    ok(0.1 + 0.2, 0.3); // 0.30000000000000004 is the step 0.3
    for (const bad of [0, 0.05, 10.1, 2.55, -1, Number.NaN, '2']) {
      expect([bad, errorsOf(body([withSetting('BB', 'stdDev', bad)])).length]).toEqual([bad, 1]);
    }
  });

  it('MACD fast must be below slow', () => {
    expect(errorsOf(body([withSetting('MACD', 'fastPeriod', 26)])))
      .toEqual(['indicators[0].settings: fastPeriod must be smaller than slowPeriod']);
  });

  it('sources and colours come from their lists', () => {
    for (const s of ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4']) {
      expect(errorsOf(body([withSetting('EMA', 'source', s)]))).toEqual([]);
    }
    expect(errorsOf(body([withSetting('EMA', 'source', 'volume')]))).toHaveLength(1);
    const r = validateIndicatorsRequest(body([withSetting('EMA', 'color', '#ABCDEF')]));
    expect(r.ok && (r.value.indicators[0].settings as { color: string }).color).toBe('#abcdef');
    for (const bad of ['red', '#abc', '#abcdefg', 'url(x)', '#12345g', 1]) {
      expect([bad, errorsOf(body([withSetting('EMA', 'color', bad)])).length]).toEqual([bad, 1]);
    }
  });

  it('refuses unknown and missing settings, and settings of another type', () => {
    expect(errorsOf(body([withSetting('SMA', 'stdDev', 2)])))
      .toEqual(['indicators[0].settings.stdDev: unknown setting for SMA']);
    const ind = defaultIndicator('SMA', ID(1)) as unknown as { settings: Record<string, unknown> };
    delete ind.settings['period'];
    expect(errorsOf(body([ind]))).toEqual(['indicators[0].settings.period: missing']);
    expect(errorsOf(body([{ ...defaultIndicator('RSI', ID(1)), type: 'ATR' }])).length).toBeGreaterThan(0);
  });

  it('refuses more than 20 indicators', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => defaultIndicator('EMA', ID(i)));
    // literal 20 and 21 (the agreed limit), not MAX_INDICATORS: raising the constant must fail here
    expect(MAX_INDICATORS).toBe(20);
    expect(validateIndicatorsRequest(body(many(20))).ok).toBe(true);
    expect(errorsOf(body(many(21)))).toEqual(['indicators: at most 20 per session']);
  });

  it('checks the envelope: version, ids, visible, unknown fields', () => {
    const ok = defaultIndicator('EMA', ID(1));
    expect(errorsOf({ indicators: [] })).toEqual(['version: must be a whole number >= 0']);
    expect(errorsOf({ version: -1, indicators: [] })).toHaveLength(1);
    expect(errorsOf({ version: 1.5, indicators: [] })).toHaveLength(1);
    expect(errorsOf({ version: 0, indicators: [], extra: 1 })).toEqual(['extra: unknown field']);
    expect(errorsOf({ version: 0 })).toEqual(['indicators: must be a list']);
    expect(errorsOf(null)).toHaveLength(1);
    expect(errorsOf([])).toHaveLength(1);
    expect(errorsOf(body([{ ...ok, id: 'not-a-uuid' }]))).toEqual(['indicators[0].id: must be a uuid']);
    expect(errorsOf(body([ok, { ...ok }]))).toEqual(['indicators[1].id: used twice']);
    expect(errorsOf(body([{ ...ok, visible: 'yes' }]))).toEqual(['indicators[0].visible: must be true or false']);
    expect(errorsOf(body([{ ...ok, label: 'x' }]))).toEqual(['indicators[0].label: unknown field']);
    expect(errorsOf(body([{ ...ok, settings: [] }]))).toEqual(['indicators[0].settings: must be an object']);
  });

  it('names each instance for the legend', () => {
    expect(indicatorTitle(defaultIndicator('EMA', ID(1)))).toBe('EMA 20 close');
    expect(indicatorTitle(defaultIndicator('MACD', ID(1)))).toBe('MACD 12 26 9 close');
    expect(indicatorTitle(defaultIndicator('BB', ID(1)))).toBe('BB 20 2 close');
    expect(indicatorTitle(defaultIndicator('STOCH', ID(1)))).toBe('Stoch 14 1 3');
    expect(indicatorTitle(defaultIndicator('ATR', ID(1)))).toBe('ATR 14');
  });

  it('has no import (the frontend loads this file alone)', () => {
    const text: string = require('fs').readFileSync(require.resolve('./replay-indicators.ts'), 'utf8');
    expect(text).not.toMatch(/^\s*import\s/m);
    expect(text).not.toMatch(/require\(/);
  });
});
