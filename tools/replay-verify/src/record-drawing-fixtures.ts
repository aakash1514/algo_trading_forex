// Records the replay chart's drawing fixtures from the real running services (auth-service
// and replay-service): a throwaway user (replayfixture_*) saves, reloads and gets refused
// drawing lists, reads the contract of three pairs, and lets real trades close at their stop
// loss and take profit (EUR/USD and USD/JPY), so the position tool's amounts can be compared
// with what replay books. REST bodies are saved byte for byte; manifest.json lists every file
// with its sha256; nothing is edited by hand. Afterwards run tools/ops/delete-verification-users.ts.
//
//   npx ts-node --transpile-only --project tools/replay-verify/tsconfig.app.json \
//     tools/replay-verify/src/record-drawing-fixtures.ts
import { execSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { io, Socket } from 'socket.io-client';

const REPO_ROOT = resolve(__dirname, '../../..');
const OUT = join(REPO_ROOT, 'apps/frontend/src/components/replay/drawings/__fixtures__');

interface Entry { file: string; what: string; status: number; recorded_at: string; sha256: string }
const manifest: Record<string, Entry> = {};
const commit = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT }).toString().trim();

// Each fixture names its expected status (drawings-get-200-empty, ...): anything else stops the run
function save(name: string, what: string, body: string, status: number): void {
  if (manifest[name]) throw new Error(`fixture ${name} recorded twice`);
  if (String(status) !== /-(\d{3})(?:-|$)/.exec(name)?.[1]) throw new Error(`${name}: HTTP ${status} ${body}`);
  const file = `${name}.json`;
  writeFileSync(join(OUT, file), body);
  manifest[name] = { file, what, status, recorded_at: new Date().toISOString(), sha256: createHash('sha256').update(body).digest('hex') };
  console.log(`${file}: ${what} (HTTP ${status})`);
}

interface Quote { close: string }
interface Bar { time: string; bid: Quote; ask: Quote }
interface State { session: { id: string; clockTime: string } | null; currentBar: Bar; priceDecimals: number }
interface Trade { status: string; exitReason: string | null }

async function main(): Promise<void> {
  process.loadEnvFile(join(REPO_ROOT, '.env'));
  const authUrl = process.env['VERIFY_AUTH_URL'] ?? 'http://localhost:3000/api';
  const replayUrl = process.env['VERIFY_REPLAY_URL'] ?? 'http://localhost:3008';
  mkdirSync(OUT, { recursive: true });

  const id = randomBytes(4).toString('hex');
  const reg = await fetch(`${authUrl}/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `replayfixture_${id}@example.com`, username: `rfix_${id}`,
      password: `Fix@${randomBytes(6).toString('hex')}1A`, firstName: 'Replay', lastName: 'Fixture' }),
  });
  if (!reg.ok) throw new Error(`register: HTTP ${reg.status} ${await reg.text()}`);
  const { accessToken: token } = (await reg.json()) as { accessToken: string };
  const rest = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${replayUrl}/api/replay${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, text, json: text ? JSON.parse(text) : null };
  };
  const create = async (instrument: string, startTime: string) => {
    const r = await rest('POST', '/sessions', { instrument, startTime, timeframe: '1m', startingBalance: 100000 });
    if (r.status !== 201) throw new Error(`create ${instrument}: HTTP ${r.status} ${r.text}`);
    return r.json.id as string;
  };
  // The state the server sends on connect, and a command acknowledged
  const connect = async () => {
    const socket: Socket = io(`${replayUrl}/replay`, { path: '/api/replay/socket.io', auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    const state = await new Promise<State>((ok, fail) => {
      socket.once('state', ok);
      socket.once('connect_error', fail);
    });
    const ack = (cmd: string) => new Promise<{ ok: boolean; error?: string }>(
      (ok) => socket.emit(cmd, { sessionId: state.session?.id }, ok));
    return { state, ack, close: () => socket.disconnect() };
  };
  // A level `pips` away from the clock minute's close, on the side's exit quote
  const away = (close: string, pips: number, decimals: number) =>
    Number(((Number(close.replace('.', '')) + pips * 10) / 10 ** decimals).toFixed(decimals));

  // ── Drawings: EUR/USD, 2022-03-16 17:58 UTC on 1m (the session of state-calendar-before) ──
  const eur = await create('EUR_USD', '2022-03-16T17:58Z');
  const path = `/sessions/${eur}/drawings`;
  const t = Date.UTC(2022, 2, 16, 17, 30) / 1000;
  // what the page's tools send: ids from the browser, anchors as (UTC seconds, price)
  const trend = { id: randomUUID(), type: 'trendLine', a: { time: t, price: 1.10012 }, b: { time: t + 1500, price: 1.10245 } };
  const note = { id: randomUUID(), type: 'text', at: { time: t + 600, price: 1.1031 }, text: 'FOMC at 18:00' };
  const long = { id: randomUUID(), type: 'position', side: 'LONG', start: t + 1200, end: t + 3000,
    entry: 1.1015, stopLoss: 1.1005, takeProfit: 1.1035, lots: 1 };

  let r = await rest('GET', path);
  save('drawings-get-200-empty', 'GET /sessions/:id/drawings of a new session', r.text, r.status);
  r = await rest('PUT', path, { version: 0, drawings: [trend, note, long] });
  save('drawings-put-200', 'PUT a trend line, a note and a long position from version 0', r.text, r.status);
  r = await rest('GET', path);
  save('drawings-get-200-saved', 'GET after the save', r.text, r.status);
  r = await rest('PUT', path, { version: 1, drawings: [{ ...trend, a: { time: 350, price: 212 } }] });
  save('drawings-put-400-pixels', 'PUT with pixel coordinates (x 350, y 212) as an anchor', r.text, r.status);
  r = await rest('PUT', path, { version: 0, drawings: [trend] });
  save('drawings-put-409-stale', 'PUT from version 0 after version 1 was saved (another tab)', r.text, r.status);
  r = await rest('GET', `/sessions/${randomUUID()}/drawings`);
  save('drawings-get-404', 'GET for a session that is not the user\'s', r.text, r.status);
  r = await rest('PUT', path, { version: 1, drawings: [trend, long] });
  save('drawings-put-200-removed', 'PUT with the note removed from version 1', r.text, r.status);
  r = await rest('GET', `/sessions/${eur}/contract`);
  save('contract-200-eurusd', 'GET /sessions/:id/contract (EUR/USD)', r.text, r.status);
  r = await rest('GET', `/sessions/${randomUUID()}/contract`);
  save('contract-404', 'GET /sessions/:id/contract for a session that is not the user\'s', r.text, r.status);

  // ── Real closes at the levels: a BUY and a SELL, each with SL and TP the same distance away ──
  const levelCloses = async (instrument: string, start: string, pips: number, name: string) => {
    const session = await create(instrument, start);
    if (!manifest[`contract-200-${name}`]) {
      r = await rest('GET', `/sessions/${session}/contract`);
      save(`contract-200-${name}`, `GET /sessions/:id/contract (${instrument.replace('_', '/')})`, r.text, r.status);
    }
    const c = await connect();
    const { bid, ask } = { bid: c.state.currentBar.bid.close, ask: c.state.currentBar.ask.close };
    const d = c.state.priceDecimals;
    for (const order of [
      { side: 'BUY', lots: 1, stopLoss: away(bid, -pips, d), takeProfit: away(bid, pips, d) },
      { side: 'SELL', lots: 1, stopLoss: away(ask, pips, d), takeProfit: away(ask, -pips, d) },
    ]) {
      const placed = await rest('POST', `/sessions/${session}/orders`, order);
      if (placed.status !== 201) throw new Error(`order ${instrument}: HTTP ${placed.status} ${placed.text}`);
    }
    for (let i = 0; i < 600; i++) {
      const ack = await c.ack('step');
      if (!ack.ok) throw new Error(`step: ${ack.error}`);
      if (i % 10 === 9) {
        const trades = (await rest('GET', `/sessions/${session}/trades`)).json.trades as Trade[];
        if (trades.length === 2) break;
      }
      await sleep(5);
    }
    c.close();
    r = await rest('GET', `/sessions/${session}/trades`);
    const trades = r.json.trades as Trade[];
    if (trades.length !== 2 || trades.some((x) => x.exitReason !== 'SL' && x.exitReason !== 'TP')) {
      throw new Error(`${instrument}: the two trades did not close at their levels: ${r.text}`);
    }
    save(`trades-200-${name}-levels`, `GET /sessions/:id/trades: a BUY and a SELL (1 lot, ${pips} pips to SL and TP) closed at their levels`, r.text, r.status);
    if ((await rest('POST', `/sessions/${session}/end`)).status !== 200) throw new Error('end failed');
  };
  await levelCloses('EUR_USD', '2022-03-01T09:30Z', 8, 'eurusd');
  // the night of the Brexit referendum result: wide real moves
  await levelCloses('USD_JPY', '2016-06-23T22:00Z', 15, 'usdjpy');

  const xau = await create('XAU_USD', '2022-03-16T17:58Z');
  r = await rest('GET', `/sessions/${xau}/contract`);
  save('contract-200-xauusd', 'GET /sessions/:id/contract (XAU/USD)', r.text, r.status);
  await rest('POST', `/sessions/${xau}/end`);
  await rest('POST', `/sessions/${eur}/end`);

  writeFileSync(join(OUT, 'manifest.json'), `${JSON.stringify({ commit, fixtures: manifest }, null, 2)}\n`);
  writeFileSync(join(OUT, 'README.md'), [
    '# Replay drawing fixtures', '',
    'Real replay-service responses for `/api/replay/sessions/:id/drawings`, `/contract` and `/trades`, recorded by',
    '`tools/replay-verify/src/record-drawing-fixtures.ts` against the running auth-service and replay-service, at commit',
    `\`${commit}\`, as a throwaway replayfixture_* user (deleted afterwards with \`tools/ops/delete-verification-users.ts\`).`,
    'Nothing here is written or edited by hand. Bodies are byte for byte; `manifest.json` has each sha256.', '',
    '| File | What | HTTP | sha256 |', '|---|---|---|---|',
    ...Object.values(manifest).map((e) => `| ${e.file} | ${e.what} | ${e.status} | \`${e.sha256}\` |`), '',
  ].join('\n'));
  console.log(`${Object.keys(manifest).length} fixtures in ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
