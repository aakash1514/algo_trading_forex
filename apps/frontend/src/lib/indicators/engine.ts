import { INDICATOR_SPECS, type IndicatorConfig } from '@forexedge/common/replay-indicators';
import { computeBatch, type IndicatorValues } from './batch';
import type { PointBar } from './points';
import { createStream, type IndicatorStream, type Values } from './stream';

// One indicator instance on the replay chart, fed exactly when the candles are:
//   load(bars)    a full state (load, reconnect, timeframe switch): every value at once
//                 (batch.ts), and the bar-by-bar state rebuilt from the same bars
//   update(bar)   a bar event: the same start time redraws the current bar's value; a
//                 later one first commits the previous current bar (its last version is
//                 final), then gives the new bar's value
// The engine only ever sees bars the page accepted, and the server sends none after the
// replay clock, so no value can use a later bar. A bar older than the current one is
// refused (it would mean the input went backwards).
export class IndicatorEngine {
  private stream: IndicatorStream;
  private current: PointBar | null = null;

  constructor(readonly config: IndicatorConfig, private readonly decimals: number) {
    this.stream = createStream(config, decimals);
  }

  load(bars: readonly PointBar[]): IndicatorValues {
    this.stream = createStream(this.config, this.decimals);
    for (let i = 0; i < bars.length - 1; i += 1) this.stream.commit(bars[i]);
    this.current = bars.at(-1) ?? null;
    return computeBatch(this.config, bars, this.decimals);
  }

  update(bar: PointBar): Values {
    if (this.current && bar.time < this.current.time) {
      throw new Error(`indicator input went backwards: ${bar.time} after ${this.current.time}`);
    }
    if (this.current && bar.time > this.current.time) this.stream.commit(this.current);
    this.current = bar;
    return this.stream.preview(bar);
  }
}

export interface OutputLine {
  key: string;                  // the output's name in the values (value, upper, macd, k, ...)
  kind: 'line' | 'histogram';
  color: string;                // a histogram's up colour; histDown is below
  downColor?: string;
}

// The lines one instance draws, in drawing order
export function outputLines(config: IndicatorConfig): OutputLine[] {
  switch (config.type) {
    case 'SMA':
    case 'EMA':
    case 'RSI':
    case 'ATR':
      return [{ key: 'value', kind: 'line', color: config.settings.color }];
    case 'BB':
      return [
        { key: 'upper', kind: 'line', color: config.settings.upperColor },
        { key: 'middle', kind: 'line', color: config.settings.middleColor },
        { key: 'lower', kind: 'line', color: config.settings.lowerColor },
      ];
    case 'MACD':
      return [
        { key: 'histogram', kind: 'histogram', color: config.settings.histUpColor, downColor: config.settings.histDownColor },
        { key: 'macd', kind: 'line', color: config.settings.macdColor },
        { key: 'signal', kind: 'line', color: config.settings.signalColor },
      ];
    case 'STOCH':
      return [
        { key: 'k', kind: 'line', color: config.settings.kColor },
        { key: 'd', kind: 'line', color: config.settings.dColor },
      ];
  }
}

// Horizontal guide levels of an oscillator (RSI 70/30, Stochastic 80/20)
export function levels(config: IndicatorConfig): number[] {
  return config.type === 'RSI' || config.type === 'STOCH' ? [config.settings.upperLevel, config.settings.lowerLevel] : [];
}

// Decimals shown for a value: prices at the pair's decimals (+1 for MACD/ATR, which are
// differences and averages of differences), oscillators (0-100) at 2
export function valueDecimals(config: IndicatorConfig, priceDecimals: number): number {
  if (config.type === 'RSI' || config.type === 'STOCH') return 2;
  if (config.type === 'MACD' || config.type === 'ATR') return priceDecimals + 1;
  return priceDecimals;
}

export const isOverlay = (config: IndicatorConfig): boolean => INDICATOR_SPECS[config.type].pane === 'price';
