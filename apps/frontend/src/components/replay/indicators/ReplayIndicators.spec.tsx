/** @jest-environment ./test/jsdom-with-fetch.cjs */
// Indicators on the replay chart through the real page, store, RTK Query and socket hook
// (../__harness__/page.tsx), with recorded replay-service bodies: the session's indicators
// (./__fixtures__, record-indicator-fixtures.ts) and the replay states (../__fixtures__).
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { IndicatorConfig, IndicatorsDocument } from '@forexedge/common/replay-indicators';
import { computeBatch } from '../../../lib/indicators/batch';
import { toPointBar } from '../../../lib/indicators/points';
import type { BarEvent, ReplayBar } from '../../../types/replay.types';
import { mockChart, type MockIndicatorSeries } from '../__harness__/mocks';
import { fixture, openScreen, page, setupReplayPage, STATE_PAUSED, writes, type Route } from '../__harness__/page';
import manifest from './__fixtures__/manifest.json';

jest.mock('lightweight-charts', () => jest.requireActual('../__harness__/mocks').chartLibrary);
jest.mock('socket.io-client', () => ({ io: () => jest.requireActual('../__harness__/mocks').sockets.current }));

setupReplayPage();

const DIR = join(__dirname, '__fixtures__');
const body = (name: string) => readFileSync(join(DIR, `${name}.json`));
const doc = (name: string) => JSON.parse(body(name).toString('utf8')) as IndicatorsDocument;
const PATH = `/${STATE_PAUSED.session.id}/indicators`;
const route = (method: string, name: string, status: number): Route => ({ method, path: PATH, status, body: body(name) });
const SAVED = doc('indicators-get-200-saved');
const [EMA, RSI] = SAVED.indicators;
const puts = () => writes().filter((w) => w.method === 'PUT');
const live = () => mockChart.indicators.filter((s) => !s.removed);
const values = (s: MockIndicatorSeries) => s.data.map((p) => p.value ?? null);
const ALL_BARS: ReplayBar[] = [...STATE_PAUSED.bars, STATE_PAUSED.currentBar];
const expected = (config: IndicatorConfig, bars: ReplayBar[], key = 'value') =>
  computeBatch(config, bars.map((b) => toPointBar(b, STATE_PAUSED.priceDecimals)), STATE_PAUSED.priceDecimals)[key];

async function openWithSaved(...extra: Route[]) {
  await openScreen(STATE_PAUSED, route('GET', 'indicators-get-200-saved', 200), ...extra);
  await screen.findByTestId('replay-indicator-legend');
}

describe('replay indicator fixtures', () => {
  it('match the sha256 the recorder wrote and cover the answers the page handles', () => {
    const entries = Object.values(manifest.fixtures as Record<string, { file: string; sha256: string; status: number }>);
    expect(entries.length).toBe(8);
    for (const e of entries) expect(createHash('sha256').update(body(e.file.replace(/\.json$/, ''))).digest('hex')).toBe(e.sha256);
    expect(entries.map((e) => e.status).sort()).toEqual([200, 200, 200, 200, 400, 400, 404, 409]);
    expect(SAVED.indicators.map((i) => i.type)).toEqual(['EMA', 'RSI']);
  });
});

describe('replay chart: indicators', () => {
  it('restores the session\'s saved indicators: EMA over the candles, RSI in its own pane', async () => {
    await openWithSaved();
    const rows = screen.getAllByTestId('replay-indicator-row').map((r) => r.textContent);
    expect(rows[0]).toContain('EMA 20 close');
    expect(rows[1]).toContain('RSI 14 close · pane');
    const [ema, rsi] = live();
    expect([ema.kind, ema.pane, ema.options['color']]).toEqual(['Line', 0, (EMA.settings as { color: string }).color]);
    expect([rsi.kind, rsi.pane, rsi.priceLines]).toEqual(['Line', 1, [70, 30]]);
    // every bar on the chart, blank (whitespace) during the warm-up, the maths' values after
    expect(ema.data.map((p) => p.time)).toEqual(ALL_BARS.map((b) => Date.parse(b.time) / 1000));
    expect(values(ema)).toEqual(expected(EMA, ALL_BARS));
    expect(values(ema).slice(0, 19).every((v) => v === null)).toBe(true);
    expect(values(rsi)).toEqual(expected(RSI, ALL_BARS));
  });

  it('a bar event updates each indicator from the bars so far (none after the clock)', async () => {
    await openWithSaved();
    const bar = fixture<BarEvent>('bar-1m');
    page.socket.serve('bar', bar);
    const [ema, rsi] = live();
    const time = Date.parse(bar.bar.time) / 1000;
    expect(ema.updates.at(-1)).toEqual({ time, value: expected(EMA, [...ALL_BARS, bar.bar]).at(-1) });
    expect(rsi.updates.at(-1)).toEqual({ time, value: expected(RSI, [...ALL_BARS, bar.bar]).at(-1) });
  });

  it('Indicators adds one with its defaults and saves the whole list', async () => {
    await openWithSaved(route('PUT', 'indicators-put-200', 200));
    fireEvent.click(screen.getByTestId('replay-indicators-button'));
    const picker = await screen.findByTestId('replay-indicator-picker');
    fireEvent.click(within(picker).getByTestId('indicator-add-SMA'));
    await waitFor(() => expect(puts()).toHaveLength(1));
    const sent = puts()[0].body as IndicatorsDocument;
    expect(sent.version).toBe(1);
    expect(sent.indicators.slice(0, 2)).toEqual(SAVED.indicators);
    expect(sent.indicators[2]).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      type: 'SMA', visible: true, settings: { period: 20, source: 'close', color: '#f59e0b', lineWidth: 2 },
    });
    await waitFor(() => expect(screen.queryByTestId('replay-indicator-picker')).toBeNull());
  });

  it('Hide saves visible: false and takes the line off the chart; the row stays', async () => {
    await openWithSaved(route('PUT', 'indicators-put-200-hidden', 200));
    fireEvent.click(screen.getByRole('button', { name: 'Hide EMA 20 close' }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0].body).toEqual({ version: 1, indicators: [{ ...EMA, visible: false }, RSI] });
    await screen.findByRole('button', { name: 'Show EMA 20 close' });
    expect(live().map((s) => s.pane)).toEqual([1]); // only the RSI is drawn
  });

  it('Remove saves the list without it', async () => {
    await openWithSaved(route('PUT', 'indicators-put-200', 200));
    fireEvent.click(screen.getByRole('button', { name: 'Remove RSI 14 close' }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0].body).toEqual({ version: 1, indicators: [EMA] });
  });

  it('settings outside the shared ranges are refused before anything is sent', async () => {
    await openWithSaved();
    fireEvent.click(screen.getByRole('button', { name: 'Settings of EMA 20 close' }));
    const dialog = await screen.findByTestId('replay-indicator-settings');
    fireEvent.change(within(dialog).getByLabelText(/^Period/), { target: { value: '0' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect((await within(dialog).findByRole('alert')).textContent)
      .toBe('indicators[0].settings.period: must be a whole number from 1 to 500');
    expect(puts()).toEqual([]);
  });

  it('a stale save (another tab saved first) says so and reloads the list', async () => {
    await openWithSaved(route('PUT', 'indicators-put-409-stale', 409));
    const gets = () => page.calls.filter((c) => c.method === 'GET' && c.url.endsWith('/indicators')).length;
    expect(gets()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Settings of EMA 20 close' }));
    const dialog = await screen.findByTestId('replay-indicator-settings');
    fireEvent.change(within(dialog).getByLabelText(/^Period/), { target: { value: '50' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Indicators were changed in another tab');
    expect((puts()[0].body as IndicatorsDocument).indicators[0].settings).toEqual({ ...EMA.settings, period: 50 });
    await waitFor(() => expect(gets()).toBe(2));
  });

  it('a session that is not the user\'s (404) shows no indicators and no picker', async () => {
    await openScreen(STATE_PAUSED, route('GET', 'indicators-get-404', 404));
    await act(async () => undefined);
    expect(screen.queryByTestId('replay-indicator-legend')).toBeNull();
    expect((screen.getByTestId('replay-indicators-button') as HTMLButtonElement).disabled).toBe(true);
    expect(mockChart.indicators).toEqual([]);
  });

  it('shortcuts are ignored inside the indicator dialogs (they count as typing)', async () => {
    await openWithSaved();
    fireEvent.click(screen.getByTestId('replay-indicators-button'));
    const picker = await screen.findByTestId('replay-indicator-picker');
    for (const key of [' ', 'ArrowRight', 'ArrowUp', 'b', 's']) fireEvent.keyDown(picker, { key });
    expect(page.socket.sent).toEqual([]);
    fireEvent.keyDown(picker, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('replay-indicator-picker')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Settings of RSI 14 close' }));
    const dialog = await screen.findByTestId('replay-indicator-settings');
    const period = within(dialog).getByLabelText(/^Period/);
    for (const key of [' ', 'ArrowRight', 'b']) fireEvent.keyDown(period, { key });
    expect(page.socket.sent).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('replay-indicator-settings')).toBeNull());

    // and outside them the same key still steps (the check above is not vacuous)
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(page.socket.sent.map((s) => s.name)).toEqual(['step']);
  });
});
