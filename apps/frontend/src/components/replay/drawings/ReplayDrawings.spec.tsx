/** @jest-environment ./test/jsdom-with-fetch.cjs */
// The drawing tools on the replay chart, through the real page (../__harness__/page.tsx), with
// recorded replay-service bodies (./__fixtures__, sha256 in its manifest) on the recorded
// EUR/USD 1m state of 2022-03-16 (the session the drawings were recorded on). The chart is
// lightweight-charts' mock with known linear scales (mockScale), so a bar and a price have a
// known pixel, and the pointer events a user makes are fired at those pixels.
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Drawing, DrawingsDocument } from '@forexedge/common/replay-drawings';
import { fixture, openScreen, page, setupReplayPage, writes, type Route } from '../__harness__/page';
import { mockChart, mockScale, xOfLogical, yOfPrice } from '../__harness__/mocks';
import type { ReplayState } from '../../../types/replay.types';
import manifest from './__fixtures__/manifest.json';

jest.mock('lightweight-charts', () => jest.requireActual('../__harness__/mocks').chartLibrary);
jest.mock('socket.io-client', () => ({ io: () => jest.requireActual('../__harness__/mocks').sockets.current }));

setupReplayPage();

const DIR = join(__dirname, '__fixtures__');
const body = (name: string) => readFileSync(join(DIR, `${name}.json`));
const doc = (name: string) => JSON.parse(body(name).toString('utf8')) as DrawingsDocument;
const STATE = fixture<ReplayState>('state-calendar-before');
const BARS = [...STATE.bars, STATE.currentBar];
const TIMES = BARS.map((b) => Date.parse(b.time) / 1000);
const PATH = `/${STATE.session.id}/drawings`;
const route = (method: string, name: string, status: number): Route => ({ method, path: PATH, status, body: body(name) });
const SAVED = doc('drawings-get-200-saved');
const TREND = SAVED.drawings.find((d) => d.type === 'trendLine') as Extract<Drawing, { type: 'trendLine' }>;
const NOTE = SAVED.drawings.find((d) => d.type === 'text') as Extract<Drawing, { type: 'text' }>;
const puts = () => writes().filter((w) => w.method === 'PUT' && w.url.endsWith('/drawings'));
const sentBody = (i = 0) => puts()[i].body as DrawingsDocument;
const chart = () => screen.getByTestId('replay-chart');
const tool = (name: string) => screen.getByRole('button', { name });
const pressed = (name: string) => tool(name).getAttribute('aria-pressed');
const at = (index: number, price: number) => ({ clientX: xOfLogical(index), clientY: yOfPrice(price) });
const indexOf = (time: number) => TIMES.indexOf(time);
interface Prim { hitTest: (x: number, y: number) => { externalId: string } | null }
const primitive = () => mockChart.primitives[0] as Prim;
// lets every request a handler started go out (a save is async), so "nothing was sent" is checked after it could have been
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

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

// the price scale around the state's bars: every bar inside the 500 px pane
beforeEach(() => {
  const highs = BARS.map((b) => Number(b.bid.high));
  const lows = BARS.map((b) => Number(b.bid.low));
  mockScale.priceAtTop = Math.max(...highs) + 0.0005;
  mockScale.pricePerPx = (mockScale.priceAtTop - (Math.min(...lows) - 0.0005)) / 500;
  mockScale.spacing = 2;
});

async function open(...extra: Route[]) {
  await openScreen(STATE, route('GET', 'drawings-get-200-saved', 200), ...extra);
  await waitFor(() => expect((tool('Trend line') as HTMLButtonElement).disabled).toBe(false));
}
const click = (p: { clientX: number; clientY: number }) => {
  fireEvent.pointerDown(chart(), { ...p, button: 0, pointerId: 1 });
  fireEvent.pointerUp(chart(), { ...p, button: 0, pointerId: 1 });
};

describe('replay drawing fixtures', () => {
  it('match the sha256 the recorder wrote', () => {
    const entries = Object.values(manifest.fixtures as Record<string, { file: string; sha256: string }>);
    expect(entries.length).toBe(13);
    for (const e of entries) expect(createHash('sha256').update(body(e.file.replace(/\.json$/, ''))).digest('hex')).toBe(e.sha256);
    expect(SAVED.drawings.map((d) => d.type)).toEqual(['trendLine', 'text', 'position']);
  });
});

describe('replay chart: drawings', () => {
  it('restores the session\'s drawings on its bars: the saved trend line is under its pixels', async () => {
    await open();
    const a = indexOf(TREND.a.time);
    const b = indexOf(TREND.b.time);
    expect(a).toBeGreaterThan(0);
    const mid = { x: (xOfLogical(a) + xOfLogical(b)) / 2, y: (yOfPrice(TREND.a.price) + yOfPrice(TREND.b.price)) / 2 };
    await waitFor(() => expect(primitive().hitTest(mid.x, mid.y)?.externalId).toBe(TREND.id));
    expect(primitive().hitTest(mid.x, mid.y + 40)).toBeNull();
  });

  it('a horizontal line is one click; it saves as a price, and the tool goes back to Select', async () => {
    await open(route('PUT', 'drawings-put-200', 200));
    fireEvent.click(tool('Horizontal line'));
    expect(pressed('Horizontal line')).toBe('true');
    const price = Number(BARS[200].bid.close);
    click(at(200, price));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sentBody()).toEqual({ version: 1, drawings: [...SAVED.drawings, { id: expect.any(String), type: 'horizontalLine', price }] });
    expect(pressed('Select')).toBe('true');
  });

  it('a trend line is two clicks, saved as the bars\' start times and prices (never pixels)', async () => {
    await open(route('PUT', 'drawings-put-200', 200));
    fireEvent.click(tool('Trend line'));
    const p1 = Number(BARS[300].bid.low);
    const p2 = Number(BARS[340].bid.high);
    // 0.4 px right of each bar: still that bar
    click({ ...at(300, p1), clientX: xOfLogical(300) + 0.4 });
    expect(puts()).toHaveLength(0);
    click({ ...at(340, p2), clientX: xOfLogical(340) + 0.4 });
    await waitFor(() => expect(puts()).toHaveLength(1));
    const added = sentBody().drawings[3];
    expect(added).toEqual({ id: expect.any(String), type: 'trendLine', a: { time: TIMES[300], price: p1 }, b: { time: TIMES[340], price: p2 } });
  });

  it('with the magnet on, snaps to the bar\'s high', async () => {
    await open(route('PUT', 'drawings-put-200', 200));
    fireEvent.click(tool('Magnet'));
    fireEvent.click(tool('Horizontal ray'));
    const high = Number(BARS[250].bid.high);
    click({ clientX: xOfLogical(250), clientY: yOfPrice(high) - 1 });
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sentBody().drawings[3]).toMatchObject({ type: 'horizontalRay', at: { time: TIMES[250], price: high } });
  });

  it('Esc cancels a tool after its first click: nothing is saved', async () => {
    await open();
    fireEvent.click(tool('Rectangle'));
    click(at(100, Number(BARS[100].bid.close)));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(pressed('Select')).toBe('true');
    click(at(150, Number(BARS[150].bid.close)));
    await settle();
    expect(puts()).toHaveLength(0);
  });

  it('selecting a drawing and pressing Delete removes it', async () => {
    await open(route('PUT', 'drawings-put-200-removed', 200));
    const a = indexOf(TREND.a.time);
    click({ clientX: xOfLogical(a) + 20, clientY: yOfPrice(TREND.a.price) + 20 * ((yOfPrice(TREND.b.price) - yOfPrice(TREND.a.price)) / (xOfLogical(indexOf(TREND.b.time)) - xOfLogical(a))) });
    fireEvent.keyDown(window, { key: 'Delete' });
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sentBody()).toEqual({ version: 1, drawings: SAVED.drawings.filter((d) => d.id !== TREND.id) });
  });

  it("dragging a handle moves that anchor, with the chart's own scroll off during the drag", async () => {
    await open(route('PUT', 'drawings-put-200', 200));
    // the trend's first point (its end lies under the saved position tool, which is on top)
    const a = indexOf(TREND.a.time);
    const start = { clientX: xOfLogical(a), clientY: yOfPrice(TREND.a.price), button: 0, pointerId: 1 };
    fireEvent.pointerDown(chart(), start);
    expect(mockChart.chartOptions.at(-1)).toEqual({ handleScroll: false, handleScale: false });
    const newPrice = Number(BARS[a + 10].bid.close);
    fireEvent.pointerMove(chart(), { ...at(a + 10, newPrice), pointerId: 1 });
    fireEvent.pointerUp(chart(), { ...at(a + 10, newPrice), pointerId: 1 });
    expect(mockChart.chartOptions.at(-1)).toEqual({ handleScroll: true, handleScale: true });
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sentBody().drawings[0]).toEqual({ ...TREND, a: { time: TIMES[a + 10], price: newPrice } });
  });

  it('a note: click, type, Enter saves it; Delete and B while typing edit the text only', async () => {
    await open(route('PUT', 'drawings-put-200', 200));
    fireEvent.click(tool('Text note'));
    click(at(220, Number(BARS[220].bid.close)));
    const box = await screen.findByLabelText('Note text');
    fireEvent.change(box, { target: { value: 'Range high' } });
    // the keys land in the textarea: no drawing removed, no order prepared, nothing sent
    fireEvent.keyDown(box, { key: 'Delete' });
    fireEvent.keyDown(box, { key: 'b' });
    fireEvent.keyDown(box, { key: ' ' });
    await settle();
    expect(puts()).toHaveLength(0);
    expect(page.socket.sent).toEqual([]);
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sentBody().drawings[3]).toEqual({
      id: expect.any(String), type: 'text', at: { time: TIMES[220], price: Number(BARS[220].bid.close) }, text: 'Range high',
    });
    expect(screen.queryByLabelText('Note text')).toBeNull();
  });

  it('Delete while editing a selected note\'s text keeps the note', async () => {
    await open();
    const i = indexOf(NOTE.at.time);
    const p = { clientX: xOfLogical(i) + 5, clientY: yOfPrice(NOTE.at.price) - 10 };
    click(p);
    fireEvent.doubleClick(chart(), p);
    const box = await screen.findByLabelText('Note text');
    expect((box as HTMLTextAreaElement).value).toBe(NOTE.text);
    fireEvent.keyDown(box, { key: 'Delete' });
    await settle();
    expect(puts()).toHaveLength(0);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByLabelText('Note text')).toBeNull();
    await settle();
    expect(puts()).toHaveLength(0);
    // still on the chart, where it was
    expect(primitive().hitTest(p.clientX, p.clientY)?.externalId).toBe(NOTE.id);
  });

  it('the replay keys are off while a drawing tool is active, and back after Esc', async () => {
    await open();
    fireEvent.click(tool('Trend line'));
    fireEvent.keyDown(document.body, { key: ' ' });
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(page.socket.sent).toEqual([]);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(page.socket.sent.map((s) => s.name)).toEqual(['step']);
  });

  it('a stale save (another tab) reloads the list and says why', async () => {
    await open(route('PUT', 'drawings-put-409-stale', 409));
    fireEvent.click(tool('Horizontal line'));
    click(at(200, Number(BARS[200].bid.close)));
    expect((await screen.findByTestId('replay-drawings-problem')).textContent).toBe('Drawings were changed in another tab');
    const gets = page.calls.filter((c) => c.method === 'GET' && c.url.endsWith('/drawings'));
    expect(gets.length).toBeGreaterThanOrEqual(2);
  });

  it('lists Delete and Esc in the shortcuts panel', async () => {
    await open();
    await act(async () => { fireEvent.keyDown(document.body, { key: '?' }); });
    const help = screen.getByTestId('replay-shortcuts-help');
    expect(help.textContent).toContain('DeleteRemove the selected drawing');
    expect(help.textContent).toContain('EscCancel the drawing tool, or close this list or the End-session question');
    expect(help.textContent).toContain('Replay keys are off while a drawing tool is active or a note is being edited.');
  });
});
