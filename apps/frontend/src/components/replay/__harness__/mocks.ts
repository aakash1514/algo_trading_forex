import { act } from '@testing-library/react';

// The two edges a Replay page spec replaces, in a module that imports neither the app nor
// the libraries it stands in for, so the specs' jest.mock factories can require it:
//   jest.mock('lightweight-charts', () => jest.requireActual('./__harness__/mocks').chartLibrary);
//   jest.mock('socket.io-client', () => ({ io: () => jest.requireActual('./__harness__/mocks').sockets.current }));

type CrosshairHandler = (param: { time?: number; point?: { x: number; y: number } }) => void;
// An indicator series the page added (line or histogram), with what it was given
export interface MockIndicatorSeries {
  kind: 'Line' | 'Histogram';
  pane: number;
  options: Record<string, unknown>;
  data: { time: number; value?: number; color?: string }[];
  updates: { time: number; value?: number; color?: string }[];
  priceLines: number[];
  removed: boolean;
}
// What the page drew: candles (setData, update), every marker list it set, and the
// crosshair handler it subscribed (a test calls it to hover a bar)
export const mockChart = {
  setData: [] as unknown[][],
  update: [] as { time: number; close: number }[],
  markers: [] as { time: number; text: string; color: string }[][],
  crosshair: null as CrosshairHandler | null,
  indicators: [] as MockIndicatorSeries[],
};

// The panes in use: the candles' (0) and every pane holding an indicator series not removed
export const mockPanes = () => 1 + new Set(mockChart.indicators.filter((s) => !s.removed && s.pane > 0).map((s) => s.pane)).size;

export const chartLibrary = {
  CandlestickSeries: { type: 'Candlestick' },
  LineSeries: { type: 'Line' },
  HistogramSeries: { type: 'Histogram' },
  LineStyle: { Dashed: 2 },
  createSeriesMarkers: () => ({
    setMarkers: (m: { time: number; text: string; color: string }[]) => mockChart.markers.push(m),
  }),
  ColorType: { Solid: 'solid' },
  createChart: () => ({
    addSeries: (def: { type?: string }, options: Record<string, unknown> = {}, pane = 0) => {
      if (def.type === 'Line' || def.type === 'Histogram') {
        const s: MockIndicatorSeries = { kind: def.type, pane, options, data: [], updates: [], priceLines: [], removed: false };
        mockChart.indicators.push(s);
        return {
          setData: (d: MockIndicatorSeries['data']) => { s.data = d; },
          update: (p: MockIndicatorSeries['data'][number]) => s.updates.push(p),
          createPriceLine: (o: { price: number }) => s.priceLines.push(o.price),
          applyOptions: () => undefined,
          mock: s,
        };
      }
      return {
        setData: (d: unknown[]) => mockChart.setData.push(d),
        update: (b: { time: number; close: number }) => mockChart.update.push(b),
        applyOptions: () => undefined,
      };
    },
    removeSeries: (api: { mock?: MockIndicatorSeries }) => { if (api.mock) api.mock.removed = true; },
    panes: () => Array.from({ length: mockPanes() }, () => ({ setStretchFactor: () => undefined })),
    applyOptions: () => undefined,
    subscribeCrosshairMove: (h: CrosshairHandler) => { mockChart.crosshair = h; },
    unsubscribeCrosshairMove: () => { mockChart.crosshair = null; },
    remove: () => undefined,
    timeScale: () => ({ setVisibleLogicalRange: () => undefined }),
  }),
};

type Handler = (payload?: unknown) => void;
export class FakeSocket {
  handlers = new Map<string, Handler[]>();
  connected = false;
  active = true;
  sent: { name: string; body: unknown; resolve: (ack: unknown) => void }[] = [];
  connects = 0;
  onConnect: (() => void) | null = null;
  io = { on: () => undefined, removeAllListeners: () => undefined };
  on(event: string, h: Handler) { this.handlers.set(event, [...(this.handlers.get(event) ?? []), h]); return this; }
  removeAllListeners() { this.handlers.clear(); return this; }
  connect() { this.connects += 1; this.onConnect?.(); return this; }
  disconnect() { this.connected = false; return this; }
  timeout() {
    return { emitWithAck: (name: string, body: unknown) => new Promise((resolve) => this.sent.push({ name, body, resolve })) };
  }
  // what replay-service sends
  serve(event: string, payload?: unknown) { act(() => { for (const h of this.handlers.get(event) ?? []) h(payload); }); }
  open(state: unknown) { this.connected = true; this.serve('connect'); this.serve('state', state); }
}

// The socket io() hands out; a fresh one per test (setupReplayPage)
export const sockets = { current: new FakeSocket() };
