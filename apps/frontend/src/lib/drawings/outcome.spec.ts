import { realBars } from '../indicators/__test__/real-bars';
import { positionOutcome } from './outcome';
import type { ReplayBar } from '../../types/replay.types';

// Every scenario is built from real recorded bars (components/replay/__fixtures__), by
// choosing the tool's levels from those bars; no price is invented.
const eur = realBars('state-calendar-before');      // EUR/USD 1m, 5 decimals
const xau = realBars('state-before-switch');        // XAU/USD 1h, 3 decimals (a weekend gap)
const sec = (b: ReplayBar) => Date.parse(b.time) / 1000;
const num = (s: string) => Number(s);
const lastClock = (bars: readonly ReplayBar[]) => bars[bars.length - 1].lastMinute ?? bars[bars.length - 1].time;
const point = (d: number) => 10 ** -d;
const r = (v: number, d: number) => Number(v.toFixed(d));

// A long drawn on bar s whose entry is bar s+1's ask close (so bar s+1 reaches it)
function longFrom(bars: readonly ReplayBar[], s: number, stopLoss: number, takeProfit: number) {
  return { side: 'LONG' as const, start: sec(bars[s]), entry: num(bars[s + 1].ask.close), stopLoss, takeProfit };
}
// The first bar m > e whose bid high is above every bid high from e to m-1
function firstNewHigh(bars: readonly ReplayBar[], e: number): number {
  let high = num(bars[e].bid.high);
  for (let m = e + 1; m < bars.length; m += 1) {
    if (num(bars[m].bid.high) > high) return m;
    high = Math.max(high, num(bars[m].bid.high));
  }
  return -1;
}
const minLow = (bars: readonly ReplayBar[], from: number, to: number) =>
  Math.min(...bars.slice(from, to + 1).map((b) => num(b.bid.low)));

describe('position tool outcome (bars already shown only)', () => {
  const bars = eur.replayBars;
  const d = eur.decimals;
  const s = 100;
  const e = s + 1;

  // TP: bar m's own high, with the stop below every low up to m; neither inside the entry bar
  function tpCase() {
    let m = firstNewHigh(bars, e);
    while (m > 0 && num(bars[m].bid.open) >= num(bars[m].bid.high)) m = firstNewHigh(bars, m);
    const tp = num(bars[m].bid.high);
    const sl = r(minLow(bars, e, m) - point(d), d);
    return { m, tool: longFrom(bars, s, sl, tp) };
  }

  it('says TP hit on the bar whose high first reaches the target', () => {
    const { m, tool } = tpCase();
    expect(m).toBeGreaterThan(e + 1);
    expect(positionOutcome(tool, bars, lastClock(bars), d)).toEqual({ kind: 'takeProfit', at: bars[m].time });
  });

  it('never looks at a bar after the clock: with the clock before the TP bar it is still in the trade', () => {
    const { m, tool } = tpCase();
    // every bar is passed, but the clock is at the end of bar m-1
    const clock = new Date((sec(bars[m]) - 60) * 1000).toISOString();
    expect(positionOutcome(tool, bars, clock, d)).toEqual({ kind: 'open', at: bars[e].time });
  });

  it('gives the same answer from the bars up to the clock as from all bars (prefix invariance)', () => {
    const { tool } = tpCase();
    let changed = 0;
    for (let k = s; k < Math.min(bars.length, s + 120); k += 1) {
      const clock = new Date((sec(bars[k]) + 59) * 1000).toISOString();
      const fromPrefix = positionOutcome(tool, bars.slice(0, k + 1), clock, d);
      expect(positionOutcome(tool, bars, clock, d)).toEqual(fromPrefix);
      if (fromPrefix.kind !== 'waiting') changed += 1;
    }
    expect(changed).toBeGreaterThan(0);
  });

  it('says SL hit on the bar whose low first reaches the stop', () => {
    let m = -1;
    let low = num(bars[e].bid.low);
    for (let k = e + 1; k < bars.length; k += 1) {
      if (num(bars[k].bid.low) < low && num(bars[k].bid.open) > num(bars[k].bid.low)) { m = k; break; }
      low = Math.min(low, num(bars[k].bid.low));
    }
    expect(m).toBeGreaterThan(e);
    const sl = num(bars[m].bid.low);
    const tp = r(Math.max(...bars.slice(e, m + 1).map((b) => num(b.bid.high))) + point(d), d);
    expect(positionOutcome(longFrom(bars, s, sl, tp), bars, lastClock(bars), d)).toEqual({ kind: 'stopLoss', at: bars[m].time });
  });

  it('says both in one bar, order unknown, when the stop and the target are inside one bar (never TP or SL)', () => {
    // a real outside bar: its range covers the previous bar's, and it opens between its high and low
    let found = 0;
    for (let m = s + 2; m < bars.length; m += 1) {
      const p = bars[m - 1];
      const b = bars[m];
      if (!(num(b.bid.high) > num(p.bid.high) && num(b.bid.low) < num(p.bid.low))) continue;
      if (!(num(b.bid.open) < num(b.bid.high) && num(b.bid.open) > num(b.bid.low))) continue;
      const tool = longFrom(bars, m - 2, num(b.bid.low), num(b.bid.high));
      if (!(tool.stopLoss < tool.entry && tool.entry < tool.takeProfit)) continue;
      expect(positionOutcome(tool, bars, lastClock(bars), d)).toEqual({ kind: 'bothInOneBar', at: b.time });
      found += 1;
    }
    expect(found).toBeGreaterThan(0);
  });

  it('says entry and exit in one bar, order unknown, when the entry bar also reaches a level', () => {
    const tool = longFrom(bars, s, num(bars[e].bid.low), r(num(bars[e].ask.close) + 0.01, d));
    expect(tool.stopLoss).toBeLessThan(tool.entry);
    expect(positionOutcome(tool, bars, lastClock(bars), d)).toEqual({ kind: 'entryAndExitInOneBar', at: bars[e].time });
  });

  it('waits for an entry no later bar reaches, and needs the start bar loaded', () => {
    const above = Math.max(...bars.map((b) => num(b.ask.high))) + 0.001;
    const tool = { side: 'LONG' as const, start: sec(bars[s]), entry: r(above, d), stopLoss: r(above - 0.001, d), takeProfit: r(above + 0.001, d) };
    expect(positionOutcome(tool, bars, lastClock(bars), d)).toEqual({ kind: 'waiting', at: null });
    expect(positionOutcome({ ...tool, start: sec(bars[0]) - 60 }, bars, lastClock(bars), d)).toEqual({ kind: 'notEnoughBars', at: null });
    // drawn right of the last bar: nothing after it yet
    expect(positionOutcome({ ...tool, start: sec(bars[bars.length - 1]) + 600 }, bars, lastClock(bars), d).kind).toBe('waiting');
  });

  it('checks a short on the ask', () => {
    // a short entered at bar e's bid close, stop at a later bar's ask high: reached on the ask
    let m = -1;
    let high = num(bars[e].ask.high);
    for (let k = e + 1; k < bars.length; k += 1) {
      if (num(bars[k].ask.high) > high && num(bars[k].ask.open) < num(bars[k].ask.high)) { m = k; break; }
      high = Math.max(high, num(bars[k].ask.high));
    }
    const sl = num(bars[m].ask.high);
    const tp = r(Math.min(...bars.slice(e, m + 1).map((b) => num(b.ask.low))) - point(d), d);
    const tool = { side: 'SHORT' as const, start: sec(bars[s]), entry: num(bars[e].bid.close), stopLoss: sl, takeProfit: tp };
    expect(positionOutcome(tool, bars, lastClock(bars), d)).toEqual({ kind: 'stopLoss', at: bars[m].time });
    // the bid of that bar stays below the stop by the spread or more on some bar: the ask is what counts
    expect(num(bars[m].bid.high)).toBeLessThan(sl);
  });

  it('a bar that opens beyond the target hit the target first, even if its range also reaches the stop', () => {
    // XAU/USD 1h, Sunday 2020-02-09 23:00: opens above the Friday bar's high and trades below its low
    const xb = xau.replayBars;
    const m = xb.findIndex((b) => b.time === '2020-02-09T23:00:00.000Z');
    expect(m).toBeGreaterThan(2);
    const tp = r(num(xb[m].bid.open) - point(xau.decimals), xau.decimals);
    const sl = num(xb[m].bid.low);
    const tool = longFrom(xb, m - 2, sl, tp);
    expect(tool.entry).toBeLessThan(tp);
    expect(num(xb[m - 1].bid.high)).toBeLessThan(tp);
    expect(num(xb[m - 1].bid.low)).toBeGreaterThan(sl);
    expect(positionOutcome(tool, xb, lastClock(xb), xau.decimals)).toEqual({ kind: 'takeProfit', at: xb[m].time });
  });
});
