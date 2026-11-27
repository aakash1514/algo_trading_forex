import type { IndicatorConfig } from '@forexedge/common/replay-indicators';
import { emaAlpha, emaNext, meanOf, populationStdDev, rawStochastic, rmaNext, rsiValue, trueRange } from './formulas';
import { assertExact, sourceScale, sourceValue, type PointBar } from './points';

// Every indicator bar by bar, for the replay as it plays. Two calls:
//   commit(bar)   a finished bar joins the state (it never changes again)
//   preview(bar)  the value at the current bar, which may still grow on the next steps
//                 (a 5m bar is rebuilt from each new minute): computed from the committed
//                 state plus this bar, and nothing is kept
// So a step costs a few operations per indicator, not a pass over the history. Bars are
// committed oldest first and preview only ever sees the latest bar: no later bar exists
// here, so nothing can look ahead. batch.ts computes the same over a whole array; the
// tests hold the two equal at every bar.

export type Values = Record<string, number | null>;

export interface IndicatorStream {
  commit(bar: PointBar): void;
  preview(bar: PointBar): Values;
}

// The last `capacity` values, oldest first (a ring buffer: no shifting)
class Ring<T> {
  private readonly items: T[] = [];
  private start = 0;
  constructor(readonly capacity: number) {}
  get size(): number {
    return this.items.length;
  }
  // Adds x; returns the value it pushed out, if the ring was full
  push(x: T): { dropped: T } | null {
    if (this.capacity === 0) return { dropped: x };
    if (this.items.length < this.capacity) {
      this.items.push(x);
      return null;
    }
    const dropped = this.items[this.start];
    this.items[this.start] = x;
    this.start = (this.start + 1) % this.capacity;
    return { dropped };
  }
  toArray(): T[] {
    return [...this.items.slice(this.start), ...this.items.slice(0, this.start)];
  }
}

// Mean of the first n inputs, then `next` (EMA or Wilder's RMA). null inputs before the
// first defined one are skipped (an input still warming up).
class Smoothed {
  private seen = 0;
  private seedSum = 0;
  private value: number | null = null;
  constructor(private readonly n: number, private readonly next: (prev: number, x: number) => number) {}

  private after(x: number | null): { seen: number; seedSum: number; value: number | null } {
    if (x === null) {
      if (this.seen > 0) throw new Error('a smoothed input has a gap after its warm-up');
      return { seen: 0, seedSum: 0, value: null };
    }
    const seen = this.seen + 1;
    if (seen < this.n) return { seen, seedSum: this.seedSum + x, value: null };
    if (seen === this.n) return { seen, seedSum: this.seedSum, value: (this.seedSum + x) / this.n };
    return { seen, seedSum: this.seedSum, value: this.next(this.value as number, x) };
  }
  // Returns the committed value (null while warming up)
  commit(x: number | null): number | null {
    const s = this.after(x);
    this.seen = s.seen;
    this.seedSum = s.seedSum;
    this.value = s.value;
    return s.value;
  }
  preview(x: number | null): number | null {
    return this.after(x).value;
  }
}

const emaStream = (n: number) => new Smoothed(n, (p, x) => emaNext(p, x, emaAlpha(n)));
const rmaStream = (n: number) => new Smoothed(n, (p, x) => rmaNext(p, x, n));

// Exact sums of the last n - 1 committed integers; preview adds the current one
class WindowSums {
  private readonly ring: Ring<number>;
  private sum = 0;
  private squares = 0n;
  constructor(private readonly n: number) {
    this.ring = new Ring(n - 1);
  }
  commit(x: number): void {
    this.sum += x;
    this.squares += BigInt(x) * BigInt(x);
    const out = this.ring.push(x);
    if (out) {
      this.sum -= out.dropped;
      this.squares -= BigInt(out.dropped) * BigInt(out.dropped);
    }
  }
  preview(x: number): { sum: number; squares: bigint } | null {
    if (this.ring.size < this.n - 1) return null;
    return { sum: assertExact(this.sum + x), squares: this.squares + BigInt(x) * BigInt(x) };
  }
}

// The mean of the last n - 1 committed values and the current one; null while warming up
// or if any is null
class WindowMean {
  private readonly ring: Ring<number | null>;
  constructor(private readonly n: number) {
    this.ring = new Ring(n - 1);
  }
  commit(x: number | null): void {
    this.ring.push(x);
  }
  preview(x: number | null): number | null {
    return this.ring.size < this.n - 1 ? null : meanOf([...this.ring.toArray(), x]);
  }
}

// The highest (or lowest) of the last n - 1 committed values: a monotonic deque, so each
// value enters and leaves once
class WindowExtreme {
  private readonly deque: { index: number; value: number }[] = [];
  private count = 0;
  constructor(private readonly n: number, private readonly better: (a: number, b: number) => boolean) {}
  commit(x: number): void {
    while (this.deque.length > 0 && !this.better(this.deque[this.deque.length - 1].value, x)) this.deque.pop();
    this.deque.push({ index: this.count, value: x });
    this.count += 1;
    while (this.deque.length > 0 && this.deque[0].index <= this.count - this.n) this.deque.shift();
  }
  preview(x: number): number | null {
    if (this.count < this.n - 1) return null;
    const front = this.deque[0];
    return front && this.better(front.value, x) ? front.value : x;
  }
}

export function createStream(config: IndicatorConfig, decimals: number): IndicatorStream {
  const price = 10 ** decimals;
  switch (config.type) {
    case 'SMA': {
      const { period: n, source } = config.settings;
      const div = sourceScale(source) * price;
      const w = new WindowSums(n);
      return {
        commit: (bar) => w.commit(sourceValue(bar, source)),
        preview: (bar) => {
          const s = w.preview(sourceValue(bar, source));
          return { value: s === null ? null : s.sum / (n * div) };
        },
      };
    }
    case 'EMA': {
      const { period: n, source } = config.settings;
      const div = sourceScale(source) * price;
      const e = emaStream(n);
      return {
        commit: (bar) => e.commit(sourceValue(bar, source)),
        preview: (bar) => {
          const v = e.preview(sourceValue(bar, source));
          return { value: v === null ? null : v / div };
        },
      };
    }
    case 'BB': {
      const { period: n, source, stdDev: k } = config.settings;
      const div = sourceScale(source) * price;
      const w = new WindowSums(n);
      return {
        commit: (bar) => w.commit(sourceValue(bar, source)),
        preview: (bar) => {
          const s = w.preview(sourceValue(bar, source));
          if (s === null) return { upper: null, middle: null, lower: null };
          const sd = populationStdDev(n, s.sum, s.squares);
          return {
            upper: (s.sum / n + k * sd) / div,
            middle: s.sum / (n * div),
            lower: (s.sum / n - k * sd) / div,
          };
        },
      };
    }
    case 'RSI': {
      const { period: n, source } = config.settings;
      const up = rmaStream(n);
      const down = rmaStream(n);
      let prev: number | null = null;
      const change = (x: number) => ({
        gain: prev === null ? null : Math.max(x - prev, 0),
        loss: prev === null ? null : Math.max(prev - x, 0),
      });
      return {
        commit: (bar) => {
          const x = sourceValue(bar, source);
          const c = change(x);
          up.commit(c.gain);
          down.commit(c.loss);
          prev = x;
        },
        preview: (bar) => {
          const c = change(sourceValue(bar, source));
          const g = up.preview(c.gain);
          return { value: g === null ? null : rsiValue(g, down.preview(c.loss) as number) };
        },
      };
    }
    case 'MACD': {
      const { fastPeriod, slowPeriod, signalPeriod, source } = config.settings;
      const div = sourceScale(source) * price;
      const fast = emaStream(fastPeriod);
      const slow = emaStream(slowPeriod);
      const signal = emaStream(signalPeriod);
      const macdOf = (f: number | null, s: number | null) => (s === null ? null : (f as number) - s);
      return {
        commit: (bar) => {
          const x = sourceValue(bar, source);
          const f = fast.commit(x);
          signal.commit(macdOf(f, slow.commit(x)));
        },
        preview: (bar) => {
          const x = sourceValue(bar, source);
          const m = macdOf(fast.preview(x), slow.preview(x));
          const s = signal.preview(m);
          return {
            macd: m === null ? null : m / div,
            signal: s === null ? null : s / div,
            histogram: s === null ? null : ((m as number) - s) / div,
          };
        },
      };
    }
    case 'ATR': {
      const { period: n } = config.settings;
      const atr = rmaStream(n);
      let prevClose: number | null = null;
      return {
        commit: (bar) => {
          atr.commit(trueRange(bar.high, bar.low, prevClose));
          prevClose = bar.close;
        },
        preview: (bar) => {
          const v = atr.preview(trueRange(bar.high, bar.low, prevClose));
          return { value: v === null ? null : v / price };
        },
      };
    }
    case 'STOCH': {
      const { kPeriod, kSmoothing, dPeriod } = config.settings;
      const highest = new WindowExtreme(kPeriod, (a, b) => a >= b);
      const lowest = new WindowExtreme(kPeriod, (a, b) => a <= b);
      const k = new WindowMean(kSmoothing);
      const d = new WindowMean(dPeriod);
      const rawOf = (bar: PointBar) => {
        const hh = highest.preview(bar.high);
        const ll = lowest.preview(bar.low);
        return hh === null || ll === null ? null : rawStochastic(bar.close, ll, hh);
      };
      return {
        commit: (bar) => {
          const raw = rawOf(bar);
          const kValue = k.preview(raw);
          d.commit(kValue);
          k.commit(raw);
          highest.commit(bar.high);
          lowest.commit(bar.low);
        },
        preview: (bar) => {
          const kValue = k.preview(rawOf(bar));
          return { k: kValue, d: d.preview(kValue) };
        },
      };
    }
  }
}
