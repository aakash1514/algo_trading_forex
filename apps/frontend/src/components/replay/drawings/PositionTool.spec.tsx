/** @jest-environment ./test/jsdom-with-fetch.cjs */
// The Long/Short position tool through the real page (../__harness__/page.tsx), with recorded
// replay-service bodies (./__fixtures__): the saved long position of the recorded EUR/USD 1m
// session of 2022-03-16, its contract, and the order form it fills. Nothing is ever submitted
// from the tool: the user still clicks the form's own button.
import { readFileSync } from 'fs';
import { join } from 'path';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Drawing, DrawingsDocument } from '@forexedge/common/replay-drawings';
import { fixture, openScreen, page, renderPage, rest, serve, setupReplayPage, writes, type Route } from '../__harness__/page';
import { mockScale, xOfLogical, yOfPrice } from '../__harness__/mocks';
import { positionOutcome } from '../../../lib/drawings/outcome';
import { validateOrder } from '../../../lib/replay';
import type { ReplayState, SessionsPage } from '../../../types/replay.types';
import { outcomeText } from './PositionTool';

jest.mock('lightweight-charts', () => jest.requireActual('../__harness__/mocks').chartLibrary);
jest.mock('socket.io-client', () => ({ io: () => jest.requireActual('../__harness__/mocks').sockets.current }));

setupReplayPage();

const DIR = join(__dirname, '__fixtures__');
const body = (name: string) => readFileSync(join(DIR, `${name}.json`));
const STATE = fixture<ReplayState>('state-calendar-before');
const BARS = [...STATE.bars, STATE.currentBar];
const TIMES = BARS.map((b) => Date.parse(b.time) / 1000);
const SAVED = JSON.parse(body('drawings-get-200-saved').toString('utf8')) as DrawingsDocument;
const LONG = SAVED.drawings.find((d) => d.type === 'position') as Extract<Drawing, { type: 'position' }>;
const at = (id: string, path: string, method: string, name: string, status: number): Route =>
  ({ method, path: `/${id}${path}`, status, body: body(name) });
const chart = () => screen.getByTestId('replay-chart');
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const text = (id: string) => screen.getByTestId(id).textContent;

beforeAll(() => {
  class PointerEventStub extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) { super(type, init); this.pointerId = init.pointerId ?? 1; }
  }
  (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventStub;
});

// every bar and the saved tool's levels inside the 500 px pane
function scaleFor(bars: typeof BARS, extra: number[] = []) {
  const top = Math.max(...bars.map((b) => Number(b.ask.high)), ...extra) + 0.0005;
  const bottom = Math.min(...bars.map((b) => Number(b.bid.low)), ...extra) - 0.0005;
  Object.assign(mockScale, { spacing: 2, priceAtTop: top, pricePerPx: (top - bottom) / 500 });
}

async function openWithTool(...extra: Route[]) {
  scaleFor(BARS, [LONG.stopLoss, LONG.takeProfit]);
  await openScreen(STATE, at(STATE.session.id, '/drawings', 'GET', 'drawings-get-200-saved', 200),
    at(STATE.session.id, '/contract', 'GET', 'contract-200-eurusd', 200), ...extra);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Long position' }) as HTMLButtonElement).disabled).toBe(false));
  // inside its profit zone, on the bar of 17:52
  const i = TIMES.indexOf(LONG.start) + 2;
  const p = { clientX: xOfLogical(i), clientY: yOfPrice((LONG.entry + LONG.takeProfit) / 2), button: 0, pointerId: 1 };
  fireEvent.pointerDown(chart(), p);
  fireEvent.pointerUp(chart(), p);
  return screen.findByTestId('replay-position-tool');
}

describe('replay chart: Long/Short position tool', () => {
  it('shows pips, reward/risk, money at risk and to gain with the round-trip commission, from the order service\'s pip value', async () => {
    await openWithTool();
    await waitFor(() => expect(text('replay-position-pips')).toBe('20.0 / 10.0'));
    // 1 lot of EUR/USD: $10 a pip; commission 1.4 pips round trip
    expect(text('replay-position-rr')).toBe('2.00 : 1');
    expect(text('replay-position-gain')).toBe('≈ $200.00');
    expect(text('replay-position-risk')).toBe('≈ $100.00');
    expect(text('replay-position-commission')).toBe('≈ $14.00 / $14.00');
    expect(screen.getByText('Commission (round trip, 1.4 pips)')).toBeTruthy();
    expect(text('replay-position-net')).toBe('≈ $186.00 / -$114.00');
  });

  it('shows its outcome from the bars shown up to the clock', async () => {
    await openWithTool();
    const expected = outcomeText(positionOutcome(LONG, BARS, STATE.session.clockTime, STATE.priceDecimals));
    expect(text('replay-position-outcome')).toBe(expected);
    expect(screen.getByText(/long is checked on the bid/)).toBeTruthy();
  });

  it('"Place order from this" fills the order form and puts the cursor in Lots; nothing is sent', async () => {
    await openWithTool();
    expect(text('replay-position-market-note')).toContain('not the drawn entry 1.10150');
    // any submit of the form counts, even one its own validation would stop before a request
    const form = screen.getByTestId('replay-order-panel');
    const submitted = jest.fn();
    form.addEventListener('submit', submitted);
    fireEvent.click(screen.getByTestId('replay-position-prepare'));
    expect((within(form).getByLabelText('Lots') as HTMLInputElement).value).toBe('1.00');
    expect((within(form).getByLabelText('Stop loss') as HTMLInputElement).value).toBe('1.10050');
    expect((within(form).getByLabelText('Take profit') as HTMLInputElement).value).toBe('1.10350');
    expect(within(form).getByRole('button', { name: 'Buy' }).getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(within(form).getByLabelText('Lots'));
    await settle();
    expect(submitted).not.toHaveBeenCalled();
    expect(writes().filter((w) => w.url.includes('/orders'))).toEqual([]);
    expect(page.socket.sent).toEqual([]);
    // the form's own check at today's price, shown before any click
    const check = validateOrder({ side: 'BUY', lots: '1.00', stopLoss: '1.10050', takeProfit: '1.10350' },
      { bid: STATE.currentBar.bid.close, ask: STATE.currentBar.ask.close, decimals: STATE.priceDecimals });
    expect(screen.queryByTestId('replay-position-warning') !== null).toBe(!check.ok);
  });

  it('saves a new lot size, and refuses one the order form would refuse', async () => {
    await openWithTool(at(STATE.session.id, '/drawings', 'PUT', 'drawings-put-200', 200));
    const lots = screen.getByLabelText('Lots', { selector: '#replay-position-lots' });
    fireEvent.change(lots, { target: { value: '0.001' } });
    fireEvent.keyDown(lots, { key: 'Enter' });
    expect(screen.getByText('Lots must be between 0.01 and 100, with at most 2 decimals')).toBeTruthy();
    fireEvent.change(lots, { target: { value: '0.50' } });
    fireEvent.keyDown(lots, { key: 'Enter' });
    await waitFor(() => expect(writes().filter((w) => w.method === 'PUT')).toHaveLength(1));
    const sent = writes().filter((w) => w.method === 'PUT')[0].body as DrawingsDocument;
    expect(sent.drawings.find((d) => d.id === LONG.id)).toEqual({ ...LONG, lots: 0.5 });
  });

  it('a new Long has its stop below and its target above the entry', async () => {
    scaleFor(BARS);
    await openScreen(STATE, at(STATE.session.id, '/drawings', 'GET', 'drawings-get-200-empty', 200),
      at(STATE.session.id, '/contract', 'GET', 'contract-200-eurusd', 200),
      at(STATE.session.id, '/drawings', 'PUT', 'drawings-put-200', 200));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Short position' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Short position' }));
    const price = Number(BARS[450].bid.close);
    const p = { clientX: xOfLogical(450), clientY: yOfPrice(price), button: 0, pointerId: 1 };
    fireEvent.pointerDown(chart(), p);
    const putsNow = () => writes().filter((w) => w.method === 'PUT');
    await waitFor(() => expect(putsNow()).toHaveLength(1));
    const [made] = (putsNow()[0].body as DrawingsDocument).drawings as Extract<Drawing, { type: 'position' }>[];
    expect(made).toMatchObject({ type: 'position', side: 'SHORT', start: TIMES[450], entry: price, lots: 0.1 });
    expect(made.stopLoss).toBeGreaterThan(made.entry);
    expect(made.takeProfit).toBeLessThan(made.entry);
    expect(await screen.findByTestId('replay-position-tool')).toBeTruthy();
  });

  it('in an ended (read-only) session the tool works, but "Place order from this" is disabled', async () => {
    const ENDED = fixture<ReplayState>('open-200-ended');
    const PAGE1 = fixture<SessionsPage>('sessions-200-page1');
    const ended = [...ENDED.bars, ENDED.currentBar];
    scaleFor(ended);
    serve(rest('GET', '', 'sessions-200-page1', 200), rest('GET', `?cursor=${PAGE1.nextCursor}`, 'sessions-200-page2', 200),
      rest('POST', `/${ENDED.session.id}/open`, 'open-200-ended', 200),
      rest('GET', `/${ENDED.session.id}/trades`, 'trades-200-page1', 200),
      at(ENDED.session.id, '/drawings', 'GET', 'drawings-get-200-empty', 200),
      at(ENDED.session.id, '/contract', 'GET', 'contract-200-eurusd', 200),
      at(ENDED.session.id, '/drawings', 'PUT', 'drawings-put-200', 200));
    renderPage();
    page.socket.open(fixture('state-before-switch'));
    const row = await waitFor(() => {
      const r = screen.getAllByTestId('replay-session-row').find((x) => x.getAttribute('data-id') === ENDED.session.id);
      if (!r) throw new Error('no row');
      return r;
    });
    fireEvent.click(within(row).getByRole('button', { name: `View ${ENDED.session.title}` }));
    await screen.findByTestId('replay-ended-view');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Long position' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Long position' }));
    const i = ended.length - 30;
    const p = { clientX: xOfLogical(i), clientY: yOfPrice(Number(ended[i].bid.close)), button: 0, pointerId: 1 };
    fireEvent.pointerDown(chart(), p);
    await screen.findByTestId('replay-position-tool');
    expect((screen.getByTestId('replay-position-prepare') as HTMLButtonElement).disabled).toBe(true);
    expect(text('replay-position-disabled')).toBe('Read-only session: no orders');
    expect(screen.queryByTestId('replay-order-panel')).toBeNull();
    await waitFor(() => expect(writes().filter((w) => w.method === 'PUT')).toHaveLength(1));
  });
});
