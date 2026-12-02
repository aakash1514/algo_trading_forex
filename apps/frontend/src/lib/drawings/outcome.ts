import type { DrawingOf } from '@forexedge/common/replay-drawings';
import { decimalToPoints } from '../replay';
import type { Quote, ReplayBar } from '../../types/replay.types';

// What has happened to a Long/Short position tool so far, from the bars already on the chart
// only: the completed bars and the current (partial) bar, all at or before the replay clock.
// A bar that starts after the clock is ignored as well, although the server never sends one.
// It is computed from scratch from those bars every time (no memory of earlier calls), so
// the answer for clock k is the same however the chart got there.
//
// The replay's own sides (trading-sim exitQuotes): a long is bought at the ask and exits on
// the bid; a short is sold at the bid and exits on the ask.
//
//   1. The tool starts at its start time. Until a LATER bar reaches the entry it is
//      "waiting for entry" (owner decision Q3). A bar reaches it when its entry-side range,
//      stretched to the previous bar's close (a gap jumps over the level), contains it.
//   2. If that same bar also reaches the stop or the target, the order inside the bar is
//      unknown: "entry and exit in one bar — order unknown".
//   3. From the next bar on, on the exit-side quotes: a bar that OPENS beyond a level hit
//      that level first (the open is the bar's first price; no guess). Otherwise, the stop
//      and the target both inside the bar's range is "both in one bar — order unknown"
//      (never a guess; trading-sim's levelExit assumes the stop there, which is right for
//      booking a trade but would be a guess on a chart); one of them is that one.
//   4. The first answer from 3 ends the evaluation.
// Bars are compared in integer points, so nothing depends on float rounding.

export type OutcomeKind =
  | 'notEnoughBars' | 'waiting' | 'open' | 'takeProfit' | 'stopLoss' | 'bothInOneBar' | 'entryAndExitInOneBar';

export interface Outcome {
  kind: OutcomeKind;
  at: string | null;   // the bar (start time, ISO) the entry or the exit was seen in
}

type Position = Pick<DrawingOf<'position'>, 'side' | 'start' | 'entry' | 'stopLoss' | 'takeProfit'>;

interface PointQuote { open: number; high: number; low: number; close: number }

function points(q: Quote, decimals: number): PointQuote {
  const p = (text: string) => {
    const v = decimalToPoints(text, decimals);
    if (v === null) throw new Error(`Not a price at ${decimals} decimals: ${text}`);
    return v;
  };
  return { open: p(q.open), high: p(q.high), low: p(q.low), close: p(q.close) };
}

export const OUTCOME_TEXT: Record<OutcomeKind, string> = {
  notEnoughBars: 'Not enough bars loaded to tell',
  waiting: 'Waiting for entry',
  open: 'In the trade',
  takeProfit: 'TP hit',
  stopLoss: 'SL hit',
  bothInOneBar: 'Both in one bar — order unknown',
  entryAndExitInOneBar: 'Entry and exit in one bar — order unknown',
};

export function positionOutcome(tool: Position, bars: readonly ReplayBar[], clockTime: string, decimals: number): Outcome {
  const clock = Date.parse(clockTime) / 1000;
  const shown = bars.filter((b) => Date.parse(b.time) / 1000 <= clock);
  if (shown.length === 0) return { kind: 'notEnoughBars', at: null };
  const startOf = (b: ReplayBar) => Date.parse(b.time) / 1000;
  if (tool.start < startOf(shown[0])) return { kind: 'notEnoughBars', at: null };

  const scale = 10 ** decimals;
  const entry = Math.round(tool.entry * scale);
  const sl = Math.round(tool.stopLoss * scale);
  const tp = Math.round(tool.takeProfit * scale);
  const long = tool.side === 'LONG';
  const entrySide = (b: ReplayBar) => points(long ? b.ask : b.bid, decimals);
  const exitSide = (b: ReplayBar) => points(long ? b.bid : b.ask, decimals);
  // the stop / the target inside a range of exit-side quotes
  const slIn = (q: PointQuote) => (long ? q.low <= sl : q.high >= sl);
  const tpIn = (q: PointQuote) => (long ? q.high >= tp : q.low <= tp);

  // the bar the tool was drawn on, then every later bar
  let i = shown.findIndex((b, k) => startOf(b) <= tool.start && (k === shown.length - 1 || startOf(shown[k + 1]) > tool.start));
  if (i < 0) return { kind: 'waiting', at: null };
  // 1. the entry, on a later bar
  let entered = -1;
  for (let k = i + 1; k < shown.length; k += 1) {
    const q = entrySide(shown[k]);
    const prevClose = entrySide(shown[k - 1]).close;
    if (Math.min(q.low, prevClose) <= entry && entry <= Math.max(q.high, prevClose)) { entered = k; break; }
  }
  if (entered < 0) return { kind: 'waiting', at: null };
  // 2. an exit inside the entry bar too
  const entryBar = exitSide(shown[entered]);
  if (slIn(entryBar) || tpIn(entryBar)) return { kind: 'entryAndExitInOneBar', at: shown[entered].time };
  // 3. the exits
  for (i = entered + 1; i < shown.length; i += 1) {
    const q = exitSide(shown[i]);
    const at = shown[i].time;
    if (long ? q.open <= sl : q.open >= sl) return { kind: 'stopLoss', at };
    if (long ? q.open >= tp : q.open <= tp) return { kind: 'takeProfit', at };
    const s = slIn(q);
    const t = tpIn(q);
    if (s && t) return { kind: 'bothInOneBar', at };
    if (s) return { kind: 'stopLoss', at };
    if (t) return { kind: 'takeProfit', at };
  }
  return { kind: 'open', at: shown[entered].time };
}
