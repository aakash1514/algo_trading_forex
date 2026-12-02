// Real bars for the indicator specs: the replay-service states recorded in
// components/replay/__fixtures__ (Dukascopy history, sha256 in its manifest). Test code only.
import { readFileSync } from 'fs';
import { join } from 'path';
import type { ReplayBar, ReplayState } from '../../../types/replay.types';
import { toPointBar, type PointBar } from '../points';

const DIR = join(__dirname, '../../../components/replay/__fixtures__');

export interface RealBars {
  name: string;
  decimals: number;
  replayBars: ReplayBar[];   // the history then the current bar, oldest first
  bars: PointBar[];
}

export function realBars(fixture: string): RealBars {
  const state = JSON.parse(readFileSync(join(DIR, `${fixture}.json`), 'utf8')) as ReplayState;
  if (!state?.session) throw new Error(`${fixture} has no session`);
  const replayBars = state.currentBar ? [...state.bars, state.currentBar] : state.bars;
  return {
    name: `${state.session.instrument} ${state.session.timeframe} (${fixture})`,
    decimals: state.priceDecimals,
    replayBars,
    bars: replayBars.map((b) => toPointBar(b, state.priceDecimals)),
  };
}

// EUR/USD 1m (5 decimals), XAU/USD 1h and USD/JPY 1h (3), GBP/USD 15m (5): 501 bars each
export const REAL = [
  'state-calendar-before', 'state-before-switch', 'state-usdjpy-open-positions', 'open-200-paused',
].map(realBars);

// How a higher-timeframe bar grows while the replay plays: the 1m bars grouped into 5m
// buckets, and for each minute the 5m bar as it stands at that minute (open of its first
// minute, highest high, lowest low, close of this minute). replay-service rebuilds its
// current bar from M1 minutes the same way; nothing here is invented.
export function growingFiveMinuteBars(minutes: readonly PointBar[]): PointBar[] {
  const out: PointBar[] = [];
  let bar: PointBar | null = null;
  for (const m of minutes) {
    const bucket = Math.floor(m.time / 300) * 300;
    bar = bar && bar.time === bucket
      ? { time: bucket, open: bar.open, high: Math.max(bar.high, m.high), low: Math.min(bar.low, m.low), close: m.close }
      : { time: bucket, open: m.open, high: m.high, low: m.low, close: m.close };
    out.push(bar);
  }
  return out;
}

// The finished bars of a growing sequence: the last version of each start time
export function finalBars(growing: readonly PointBar[]): PointBar[] {
  return growing.filter((b, i) => i === growing.length - 1 || growing[i + 1].time !== b.time);
}
