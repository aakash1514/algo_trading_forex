/** @jest-environment ./test/jsdom-with-fetch.cjs */
// Saved drawings stay on the chart when the chart changes under them: a timeframe change (a new
// state on the same chart), the chart mounted again with the list already in RTK Query's cache
// (back to "My replays" and Resume), and the ENDED read-only view opened from "My replays".
//
// Two bugs made a saved drawing vanish in the browser, and these tests fail on both:
//   - lightweight-charts converts whole bar numbers only: a fraction comes back as x = 0 (the
//     mock answers the same way, see __harness__/mocks). A 1m anchor on a 5m or 1h chart lies
//     between two bars (16:39 is bar 16:35 + 0.8 on 5m), so it was drawn at the left edge.
//   - the list was handed to the chart's drawing layer before the chart existed whenever it was
//     already cached at mount, and never again.
//
// The 5m and 1h states are the recorded 1m state (state-calendar-before, real EUR/USD minutes of
// 2022-03-16) bucketed the way replay-service buckets them (UTC 5m/1h, open of the first minute,
// high/low over the bucket, close of the last), first partial bucket dropped. No price is made
// up: every value is one of the recorded minutes'.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Drawing, DrawingsDocument } from '@forexedge/common/replay-drawings';
import { fixture, openScreen, page, raw, renderPage, rest, serve, setupReplayPage, type Route } from '../__harness__/page';
import { mockChart, mockScale, xOfLogical, yOfPrice } from '../__harness__/mocks';
import type { ReplayBar, ReplayState } from '../../../types/replay.types';
import { readFileSync } from 'fs';
import { join } from 'path';

jest.mock('lightweight-charts', () => jest.requireActual('../__harness__/mocks').chartLibrary);
jest.mock('socket.io-client', () => ({ io: () => jest.requireActual('../__harness__/mocks').sockets.current }));

setupReplayPage();

const DIR = join(__dirname, '__fixtures__');
const drawingsBody = (name: string) => readFileSync(join(DIR, `${name}.json`));
const STATE = fixture<ReplayState>('state-calendar-before');
const ENDED = fixture<ReplayState>('open-200-ended');
const SAVED = JSON.parse(drawingsBody('drawings-get-200-saved').toString('utf8')) as DrawingsDocument;
const TREND = SAVED.drawings.find((d) => d.type === 'trendLine') as Extract<Drawing, { type: 'trendLine' }>;
const drawings = (sessionId: string, method: string, name: string): Route =>
  ({ method, path: `/${sessionId}/drawings`, status: 200, body: drawingsBody(name) });
const list = () => {
  const page1 = JSON.parse(raw('sessions-200-page1').toString('utf8')) as { nextCursor: string };
  return [rest('GET', '', 'sessions-200-page1', 200), rest('GET', `?cursor=${page1.nextCursor}`, 'sessions-200-page2', 200)];
};

const sec = (iso: string) => Date.parse(iso) / 1000;
const allBars = (s: ReplayState) => [...s.bars, ...(s.currentBar ? [s.currentBar] : [])];
const UTC = (hhmm: string) => sec(`2022-03-16T${hhmm}:00.000Z`);

// The recorded minutes as replay-service's 5m/1h bars (see the header)
function bucketed(state: ReplayState, timeframe: '5m' | '1h'): ReplayState {
  const step = timeframe === '5m' ? 300 : 3600;
  const groups = new Map<number, ReplayBar[]>();
  for (const b of allBars(state)) {
    const start = Math.floor(sec(b.time) / step) * step;
    groups.set(start, [...(groups.get(start) ?? []), b]);
  }
  const quote = (ms: ReplayBar[], side: 'bid' | 'ask') => ({
    open: ms[0][side].open,
    high: ms.map((m) => m[side].high).reduce((a, b) => (Number(b) > Number(a) ? b : a)),
    low: ms.map((m) => m[side].low).reduce((a, b) => (Number(b) < Number(a) ? b : a)),
    close: ms[ms.length - 1][side].close,
  });
  const bars: ReplayBar[] = [...groups.entries()].slice(1).map(([start, ms]) => ({
    time: new Date(start * 1000).toISOString(), lastMinute: null, minutes: ms.length, bid: quote(ms, 'bid'), ask: quote(ms, 'ask'),
  }));
  const current = { ...bars[bars.length - 1], lastMinute: state.currentBar?.lastMinute ?? null };
  return { ...state, session: { ...state.session, timeframe }, bars: bars.slice(0, -1), currentBar: current };
}

// the price scale around a state's bars (every bar inside the 500 px pane), `spacing` px per bar
function scaleTo(state: ReplayState, spacing: number) {
  const bars = allBars(state);
  mockScale.priceAtTop = Math.max(...bars.map((b) => Number(b.bid.high))) + 0.0005;
  mockScale.pricePerPx = (mockScale.priceAtTop - (Math.min(...bars.map((b) => Number(b.bid.low))) - 0.0005)) / 500;
  mockScale.spacing = spacing;
}

interface Prim { hitTest: (x: number, y: number) => { externalId: string } | null }
// the chart's drawing layer now (a chart mounted again attaches a new one, the old one is detached)
const layer = () => mockChart.primitives[mockChart.primitives.length - 1] as Prim;
const timesOf = (s: ReplayState) => allBars(s).map((b) => sec(b.time));

// A trend line is drawn where the chart's scales put it: each anchor's handle at its own
// pixel (a logical index, a fraction between two bars), and the line between them. The saved
// trend line's end lies under the saved position tool (drawn on top): `endCovered` skips it.
async function expectTrendAt(id: string, a: { logical: number; price: number }, b: { logical: number; price: number }, endCovered = false) {
  const pa = { x: xOfLogical(a.logical), y: yOfPrice(a.price) };
  const pb = { x: xOfLogical(b.logical), y: yOfPrice(b.price) };
  expect(pa.x).toBeGreaterThan(20);   // well away from the left edge, where a fraction used to land
  await waitFor(() => expect(layer().hitTest(pa.x, pa.y)?.externalId).toBe(id));
  if (!endCovered) expect(layer().hitTest(pb.x, pb.y)?.externalId).toBe(id);
  expect(layer().hitTest((pa.x + pb.x) / 2, (pa.y + pb.y) / 2)?.externalId).toBe(id);
}

const tool = (name: string) => screen.getByRole('button', { name });
const chart = () => screen.getByTestId('replay-chart');
const click = (x: number, y: number) => {
  fireEvent.pointerDown(chart(), { clientX: x, clientY: y, button: 0, pointerId: 1 });
  fireEvent.pointerUp(chart(), { clientX: x, clientY: y, button: 0, pointerId: 1 });
};
const puts = () => page.calls.filter((c) => c.method === 'PUT' && c.url.endsWith('/drawings'));

// jsdom has no PointerEvent: a MouseEvent with a pointerId stands in for it
beforeAll(() => {
  class PointerEventStub extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  }
  (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventStub;
});

beforeEach(() => scaleTo(STATE, 2));

describe('replay chart: saved drawings stay drawn', () => {
  it('a trend line drawn on 1m at 16:39-17:49 is drawn between the bars on 5m and on 1h, and on its bars back on 1m', async () => {
    await openScreen(STATE, drawings(STATE.session.id, 'GET', 'drawings-get-200-empty'),
      drawings(STATE.session.id, 'PUT', 'drawings-put-200'));
    await waitFor(() => expect((tool('Trend line') as HTMLButtonElement).disabled).toBe(false));
    const t1m = timesOf(STATE);
    const i1 = t1m.indexOf(UTC('16:39'));
    const i2 = t1m.indexOf(UTC('17:49'));
    expect(i1).toBeGreaterThan(0);
    const p1 = Number(STATE.bars[i1].bid.low);
    const p2 = Number(STATE.bars[i2].bid.high);
    fireEvent.click(tool('Trend line'));
    click(xOfLogical(i1), yOfPrice(p1));
    click(xOfLogical(i2), yOfPrice(p2));
    await waitFor(() => expect(puts()).toHaveLength(1));
    const drawn = (puts()[0].body as DrawingsDocument).drawings[0];
    expect(drawn).toMatchObject({ type: 'trendLine', a: { time: UTC('16:39'), price: p1 }, b: { time: UTC('17:49'), price: p2 } });
    await expectTrendAt(drawn.id, { logical: i1, price: p1 }, { logical: i2, price: p2 });

    // 5m (the server's state for the new timeframe): 16:39 is bar 16:35 + 4/5, 17:49 is 17:45 + 4/5
    const m5 = bucketed(STATE, '5m');
    scaleTo(m5, 8);
    page.socket.serve('state', m5);
    expect(mockChart.setData.at(-1)).toHaveLength(allBars(m5).length);
    const t5 = timesOf(m5);
    expect(t5.indexOf(UTC('16:39'))).toBe(-1);   // not a 5m bar: the anchor lies between two
    await expectTrendAt(drawn.id,
      { logical: t5.indexOf(UTC('16:35')) + 0.8, price: p1 }, { logical: t5.indexOf(UTC('17:45')) + 0.8, price: p2 });

    // 1h: 16:39 is bar 16:00 + 39/60; 17:49 is in the current bar 17:00 (the last one), + 49/60
    const h1 = bucketed(STATE, '1h');
    scaleTo(h1, 40);
    page.socket.serve('state', h1);
    const th = timesOf(h1);
    expect(th[th.length - 1]).toBe(UTC('17:00'));
    await expectTrendAt(drawn.id,
      { logical: th.indexOf(UTC('16:00')) + 39 / 60, price: p1 }, { logical: th.indexOf(UTC('17:00')) + 49 / 60, price: p2 });

    // back on 1m: on its bars again
    scaleTo(STATE, 2);
    page.socket.serve('state', STATE);
    await expectTrendAt(drawn.id, { logical: i1, price: p1 }, { logical: i2, price: p2 });
  });

  it('the saved list survives a timeframe change: on 1h the trend line\'s 17:30 lies half way through bar 17:00', async () => {
    await openScreen(STATE, drawings(STATE.session.id, 'GET', 'drawings-get-200-saved'));
    const t1m = timesOf(STATE);
    await expectTrendAt(TREND.id, { logical: t1m.indexOf(TREND.a.time), price: TREND.a.price },
      { logical: t1m.indexOf(TREND.b.time), price: TREND.b.price }, true);
    const h1 = bucketed(STATE, '1h');
    scaleTo(h1, 40);
    page.socket.serve('state', h1);
    const last = timesOf(h1).length - 1;
    expect(TREND.a.time).toBe(UTC('17:30'));
    expect(TREND.b.time).toBe(UTC('17:55'));
    await expectTrendAt(TREND.id, { logical: last + 0.5, price: TREND.a.price }, { logical: last + 55 / 60, price: TREND.b.price }, true);
  });

  it('back to "My replays" and Resume: the chart is mounted again with the list from the cache, and draws it', async () => {
    await openScreen(STATE, drawings(STATE.session.id, 'GET', 'drawings-get-200-saved'), ...list());
    const t1m = timesOf(STATE);
    const a = { logical: t1m.indexOf(TREND.a.time), price: TREND.a.price };
    const b = { logical: t1m.indexOf(TREND.b.time), price: TREND.b.price };
    await expectTrendAt(TREND.id, a, b, true);
    const gets = () => page.calls.filter((c) => c.method === 'GET' && c.url.endsWith('/drawings')).length;
    expect(gets()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'My replays' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    await screen.findByTestId('replay-badge');
    // the cached list, not a new request: what the chart has at mount is all it gets
    expect(gets()).toBe(1);
    expect(mockChart.primitives).toHaveLength(1);
    await expectTrendAt(TREND.id, a, b, true);
  });

  it('the ENDED read-only view opened from "My replays" draws the session\'s drawings, also when opened again', async () => {
    const id = ENDED.session.id;
    serve(...list(), rest('POST', `/${id}/open`, 'open-200-ended', 200), rest('GET', `/${id}/trades`, 'trades-200-page1', 200),
      drawings(id, 'GET', 'drawings-get-200-empty'), drawings(id, 'PUT', 'drawings-put-200'));
    renderPage();
    page.socket.open(STATE);
    const row = async () => (await screen.findAllByTestId('replay-session-row')).find((r) => r.getAttribute('data-id') === id) as HTMLElement;
    fireEvent.click(within(await row()).getByRole('button', { name: `View ${ENDED.session.title}` }));
    await screen.findByTestId('replay-ended-view');
    scaleTo(ENDED, 2);
    await waitFor(() => expect((tool('Trend line') as HTMLButtonElement).disabled).toBe(false));

    // a trend line on the ended session's own bars (drawings are kept for ENDED sessions too)
    const times = timesOf(ENDED);
    const [i1, i2] = [120, 300];
    const p1 = Number(ENDED.bars[i1].bid.low);
    const p2 = Number(ENDED.bars[i2].bid.high);
    fireEvent.click(tool('Trend line'));
    click(xOfLogical(i1), yOfPrice(p1));
    click(xOfLogical(i2), yOfPrice(p2));
    await waitFor(() => expect(puts()).toHaveLength(1));
    const drawn = (puts()[0].body as DrawingsDocument).drawings[0];
    expect(drawn).toMatchObject({ a: { time: times[i1] }, b: { time: times[i2] } });
    await expectTrendAt(drawn.id, { logical: i1, price: p1 }, { logical: i2, price: p2 });

    // leave (the socket resyncs to the current session), then View it again
    page.socket.onConnect = () => page.socket.open(STATE);
    fireEvent.click(screen.getByRole('button', { name: 'My replays' }));
    fireEvent.click(within(await row()).getByRole('button', { name: `View ${ENDED.session.title}` }));
    await screen.findByTestId('replay-ended-view');
    expect(screen.getByTestId('replay-read-only').textContent).toBe('Read-only');
    await expectTrendAt(drawn.id, { logical: i1, price: p1 }, { logical: i2, price: p2 });
  });
});
