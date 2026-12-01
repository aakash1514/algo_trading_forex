// A replay session's saved drawings and its contract spec (plan docs/plans/replay-drawings.md)
// through the real app over HTTP (the global ValidationPipe, JWT guard, the drawings body
// reader and routes), against <DB_NAME>_test as a login with forexedge_replay's grants.
// Skipped unless RUN_DB_TESTS=true:
//   RUN_DB_TESTS=true npx nx test replay-service --testFile=drawings.db.spec.ts --skip-nx-cache
import { Drawing, DrawingsDocument } from '@forexedge/common/replay-drawings';
import { createReplayTestDb, EURUSD_2022_01_03, ReplayTestDb } from '../../test/replay-test-db';
import { accessToken, http, ReplayApp, startReplayApp } from '../../test/replay-app';
import { replayServices, ReplayServices } from '../../test/replay-services';
import { request as httpRequest } from 'http';
import { DRAWINGS_BODY_LIMIT } from '../app/drawings-body';

const run = process.env['RUN_DB_TESTS'] === 'true' ? describe : describe.skip;
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// 2022-01-03 09:00 and 09:05 UTC, on the session's real EUR/USD minutes
const T1 = Date.UTC(2022, 0, 3, 9, 0) / 1000;
const T2 = T1 + 300;

run('replay session drawings (real app, real DB, replay login)', () => {
  jest.setTimeout(180_000);
  let db: ReplayTestDb;
  let app: ReplayApp;
  let svc: ReplayServices;

  const user = async () => {
    const userId = await db.createUser();
    return { userId, token: accessToken(userId) };
  };
  const create = async (token: string) => {
    const res = await http<{ id: string }>(app.url, token, 'POST', '/sessions',
      { instrument: 'EUR_USD', startTime: '2022-01-03T09:00Z', timeframe: '5m' });
    expect(res.status).toBe(201);
    return res.body.id;
  };
  const get = (token: string, id: string) => http<DrawingsDocument>(app.url, token, 'GET', `/sessions/${id}/drawings`);
  const put = (token: string, id: string, body: unknown) =>
    http<DrawingsDocument & { message: string | string[] }>(app.url, token, 'PUT', `/sessions/${id}/drawings`, body);
  // a request whose body is sent as given (the size and parser checks); the status and raw text back
  const raw = async (token: string, path: string, body: string, headers: Record<string, string> = {}, method = 'PUT') => {
    const res = await fetch(`${app.url}/api/replay${path}`, {
      method, body,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    });
    return { status: res.status, text: await res.text() };
  };
  // A PUT whose body is sent in 16 KB chunks with no Content-Length (chunked), stopping when the
  // answer arrives: its status and how many bytes had been sent by then
  const chunkedPut = (token: string, path: string, total: number) => new Promise<{ status: number; sent: number }>((resolve, reject) => {
    const url = new URL(`${app.url}/api/replay${path}`);
    let sent = 0;
    let answered = false;
    const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Transfer-Encoding': 'chunked' } },
    (res) => { answered = true; res.resume(); resolve({ status: res.statusCode ?? 0, sent }); });
    req.on('error', (err) => { if (!answered) reject(err); });
    const head = '{"version":0,"drawings":[],"pad":"';
    req.write(head);
    sent += head.length;
    const step = () => {
      if (answered) return req.destroy();
      if (sent >= total) { req.end('"}'); return; }
      const n = Math.min(16 * 1024, total - sent);
      req.write('x'.repeat(n));
      sent += n;
      setTimeout(step, 2);
    };
    step();
  });
  const row = async (id: string) =>
    (await db.admin.query(`SELECT version, drawings FROM replay_session_drawings WHERE session_id = $1`, [id]))[0] ?? null;

  const trend: Drawing = { id: ID(1), type: 'trendLine', a: { time: T1, price: 1.13012 }, b: { time: T2, price: 1.13105 } };
  const level: Drawing = { id: ID(2), type: 'horizontalLine', price: 1.1305 };
  const note: Drawing = { id: ID(3), type: 'text', at: { time: T1, price: 1.131 }, text: 'Asia range high' };
  const long: Drawing = {
    id: ID(4), type: 'position', side: 'LONG', start: T1, end: T2, entry: 1.1302, stopLoss: 1.1292, takeProfit: 1.1322, lots: 1,
  };
  const lines = (n: number) => Array.from({ length: n }, (_, i): Drawing => ({ ...level, id: ID(100 + i) }));

  beforeAll(async () => {
    db = await createReplayTestDb([EURUSD_2022_01_03]);
    app = await startReplayApp(db);
    svc = replayServices(db);
  });

  afterAll(async () => {
    await svc?.playback.onModuleDestroy();
    await app?.close();
    await db?.close();
  });

  it('saves the whole list per session, restores it, and counts versions', async () => {
    const { token } = await user();
    const id = await create(token);
    expect((await get(token, id)).body).toEqual({ version: 0, drawings: [] });

    const first = await put(token, id, { version: 0, drawings: [trend, level, note, long] });
    expect([first.status, first.body.version]).toEqual([200, 1]);
    expect((await get(token, id)).body).toEqual({ version: 1, drawings: [trend, level, note, long] });

    const second = await put(token, id, { version: 1, drawings: [note] });
    expect(second.body).toEqual({ version: 2, drawings: [note] });
    expect(await row(id)).toEqual({ version: 2, drawings: [note] });
    // stored as time/price anchors exactly as sent
    expect((await db.admin.query(`SELECT drawings->0->'at' AS at FROM replay_session_drawings WHERE session_id = $1`, [id]))[0].at)
      .toEqual({ time: T1, price: 1.131 });
    const other = await create(token);
    expect((await get(token, other)).body).toEqual({ version: 0, drawings: [] });
  });

  it('refuses invalid drawings with the validator\'s reasons (400), and stores nothing', async () => {
    const { token } = await user();
    const id = await create(token);
    const bad = async (body: unknown, message: string) => {
      const res = await put(token, id, body);
      expect([res.status, res.body.message]).toEqual([400, [message]]);
    };
    await bad({ version: 0, drawings: [{ ...trend, a: { time: 350, price: 212 } }] },
      'drawings[0].a.time: must be whole UTC seconds from 2000-01-01 to 2099-12-31');
    await bad({ version: 0, drawings: [{ ...trend, type: 'arrow' }] },
      'drawings[0].type: must be one of trendLine, horizontalLine, horizontalRay, verticalLine, rectangle, fibRetracement, text, position');
    await bad({ version: 0, drawings: [{ ...long, stopLoss: 1.1312 }] }, 'drawings[0]: the stop loss of a long must be below the entry');
    await bad({ version: 0, drawings: [{ ...note, text: 'a‮b' }] },
      'drawings[0].text: must not contain control or invisible formatting characters');
    await bad({ version: 0, drawings: lines(201) }, 'drawings: at most 200 per session');
    await bad({ version: 0, drawings: [], extra: true }, 'extra: unknown field');
    expect((await http(app.url, token, 'PUT', '/sessions/not-a-uuid/drawings', { version: 0, drawings: [] })).status).toBe(400);
    expect(await row(id)).toBeNull();
    // 200 is accepted
    expect((await put(token, id, { version: 0, drawings: lines(200) })).status).toBe(200);
  });

  it('reads up to 256 KB on this route only; every other route keeps the default limit', async () => {
    const { token } = await user();
    const id = await create(token);
    // the largest real case: 200 notes of 200 emoji (4 bytes each in UTF-8), ~190 KB
    const notes = Array.from({ length: 200 }, (_, i): Drawing => ({ ...note, id: ID(300 + i), text: '😀'.repeat(200) }));
    const big = JSON.stringify({ version: 0, drawings: notes });
    expect(Buffer.byteLength(big)).toBeGreaterThan(100 * 1024);
    expect(Buffer.byteLength(big)).toBeLessThan(DRAWINGS_BODY_LIMIT);
    const saved = await raw(token, `/sessions/${id}/drawings`, big);
    expect(saved.status).toBe(200);
    expect((await row(id)).drawings).toHaveLength(200);

    // over 256 KB: 413, nothing stored
    const id2 = await create(token);
    const huge = await raw(token, `/sessions/${id2}/drawings`, JSON.stringify({ version: 0, drawings: [], pad: 'x'.repeat(DRAWINGS_BODY_LIMIT) }));
    expect([huge.status, JSON.parse(huge.text).message]).toEqual([413, `At most ${DRAWINGS_BODY_LIMIT} bytes of drawings`]);
    expect(await row(id2)).toBeNull();
    // not JSON, another charset, a Content-Encoding
    expect((await raw(token, `/sessions/${id2}/drawings`, '{"version":0,')).status).toBe(400);
    expect((await raw(token, `/sessions/${id2}/drawings`, '{}', { 'Content-Type': 'application/json; charset=latin1' })).status).toBe(415);
    expect((await raw(token, `/sessions/${id2}/drawings`, '{}', { 'Content-Encoding': 'gzip' })).status).toBe(415);

    // ~160 KB to the rename route (no size check of its own): Nest's default 100 KB parser
    // still refuses it (413; were it parsed, the unknown field would be a 400)
    const rename = JSON.stringify({ title: 'x', pad: '😀'.repeat(40_000) });
    expect((await raw(token, `/sessions/${id2}`, rename, {}, 'PATCH')).status).toBe(413);
    expect((await raw(token, `/sessions/${id2}`, JSON.stringify({ title: 'x', pad: 1 }), {}, 'PATCH')).status).toBe(400);
    // and a normal PUT elsewhere is parsed as before
    expect((await raw(token, `/sessions/${id2}/indicators`, JSON.stringify({ version: 0, indicators: [] }))).status).toBe(200);
  });

  it('owner review: 250 KB is read, 300 KB is refused while reading, other routes keep 100 KB, auth unchanged', async () => {
    const { token } = await user();
    const id = await create(token);
    const KB = 1024;
    const padded = (bytes: number) => {
      const shell = JSON.stringify({ version: 0, drawings: [], pad: '' });
      return JSON.stringify({ version: 0, drawings: [], pad: 'x'.repeat(bytes - Buffer.byteLength(shell)) });
    };
    // 250 KB: read and parsed (the validator answers, not the size limit)
    const b250 = padded(250 * KB);
    expect(Buffer.byteLength(b250)).toBe(250 * KB);
    const r250 = await raw(token, `/sessions/${id}/drawings`, b250);
    expect([r250.status, JSON.parse(r250.text).message]).toEqual([400, ['pad: unknown field']]);
    // 300 KB with its Content-Length: refused before reading
    const r300 = await raw(token, `/sessions/${id}/drawings`, padded(300 * KB));
    expect([r300.status, JSON.parse(r300.text).message]).toEqual([413, `At most ${DRAWINGS_BODY_LIMIT} bytes of drawings`]);
    // 300 KB chunked (no length up front): refused while it is still being sent
    const chunked = await chunkedPut(token, `/sessions/${id}/drawings`, 300 * KB);
    expect(chunked.status).toBe(413);
    expect(chunked.sent).toBeLessThan(300 * KB);
    expect(await row(id)).toBeNull();

    // other routes still refuse 160 KB (Nest's default 100 KB parser): rename and create
    const big = (extra: object) => JSON.stringify({ ...extra, pad: 'x'.repeat(160 * KB) });
    expect((await raw(token, `/sessions/${id}`, big({ title: 'x' }), {}, 'PATCH')).status).toBe(413);
    expect((await raw(token, '/sessions', big({ instrument: 'EUR_USD', startTime: '2022-01-03T09:00Z', timeframe: '5m' }), {}, 'POST')).status).toBe(413);

    // invalid JSON and a wrong content type
    expect((await raw(token, `/sessions/${id}/drawings`, '{"version":0,')).status).toBe(400);
    expect((await raw(token, `/sessions/${id}/drawings`, 'version=0', { 'Content-Type': 'application/x-www-form-urlencoded' })).status).toBe(415);
    expect((await raw(token, `/sessions/${id}/drawings`, '{"version":0,"drawings":[]}', { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect(await row(id)).toBeNull();

    // no token: 401, for reading and for saving
    const anon = async (method: string, bodyText?: string) => (await fetch(`${app.url}/api/replay/sessions/${id}/drawings`, {
      method, body: bodyText, headers: bodyText ? { 'Content-Type': 'application/json' } : {},
    })).status;
    expect(await anon('GET')).toBe(401);
    expect(await anon('PUT', JSON.stringify({ version: 0, drawings: [] }))).toBe(401);
    expect(await row(id)).toBeNull();
  });

  it('a stale version is a 409 (two tabs), also for two first saves at once', async () => {
    const { token } = await user();
    const id = await create(token);
    const both = await Promise.all([
      put(token, id, { version: 0, drawings: [trend] }),
      put(token, id, { version: 0, drawings: [level] }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)?.body.message).toBe('Drawings were changed in another tab');
    expect((await get(token, id)).body).toEqual(both.find((r) => r.status === 200)?.body);

    expect((await put(token, id, { version: 1, drawings: [note] })).status).toBe(200);
    expect((await put(token, id, { version: 1, drawings: [long] })).status).toBe(409);
    expect((await get(token, id)).body).toEqual({ version: 2, drawings: [note] });
  });

  it('another user\'s session is a 404 for drawings and contract, and its drawings are unchanged', async () => {
    const owner = await user();
    const other = await user();
    const id = await create(owner.token);
    expect((await put(owner.token, id, { version: 0, drawings: [trend] })).status).toBe(200);

    const read = await get(other.token, id);
    expect(read.status).toBe(404);
    expect(read.body).not.toHaveProperty('drawings');
    expect((await put(other.token, id, { version: 1, drawings: [] })).status).toBe(404);
    expect((await put(other.token, id, { version: 0, drawings: [] })).status).toBe(404);
    expect((await http(app.url, other.token, 'GET', `/sessions/${id}/contract`)).status).toBe(404);
    expect(await row(id)).toEqual({ version: 1, drawings: [trend] });
  });

  it('the contract is the instruments row and the commission replay books', async () => {
    const { token } = await user();
    const id = await create(token);
    const res = await http(app.url, token, 'GET', `/sessions/${id}/contract`);
    const [inst] = await db.admin.query(`SELECT lot_size, pip_size, max_leverage FROM instruments WHERE pair = 'EUR/USD'`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      pair: 'EUR/USD', lotSize: Number(inst.lot_size), pipSize: Number(inst.pip_size), pipPoints: 10, priceDecimals: 5,
      maxLeverage: inst.max_leverage === null ? null : Number(inst.max_leverage), commissionPipsPerSide: 0.7,
    });
  });

  it('an ENDED session\'s drawings can still be edited (owner decision)', async () => {
    const { token } = await user();
    const id = await create(token);
    expect((await http(app.url, token, 'POST', `/sessions/${id}/end`)).status).toBe(200);
    expect((await put(token, id, { version: 0, drawings: [note] })).status).toBe(200);
    expect((await get(token, id)).body).toEqual({ version: 1, drawings: [note] });
    expect((await http(app.url, token, 'GET', `/sessions/${id}/contract`)).status).toBe(200);
  });

  it('deleting an ENDED session removes its drawings too (replay login)', async () => {
    const { userId, token } = await user();
    const id = await create(token);
    expect((await put(token, id, { version: 0, drawings: [trend, long] })).status).toBe(200);
    await svc.sessions.end(userId, id);
    expect(await row(id)).not.toBeNull();
    const [{ user: login }] = await db.replay.query('SELECT current_user AS user');
    expect(login).toMatch(/^forexedge_replay_t/);

    await svc.sessions.remove(userId, id);
    expect(await row(id)).toBeNull();
    expect((await db.admin.query(`SELECT count(*)::int AS n FROM replay_sessions WHERE id = $1`, [id]))[0].n).toBe(0);
  });

  it('the previous release\'s delete (positions, indicators, then the session) still works: the row cascades', async () => {
    const { userId, token } = await user();
    const id = await create(token);
    expect((await put(token, id, { version: 0, drawings: [trend] })).status).toBe(200);
    await svc.sessions.end(userId, id);
    // exactly what ReplaySessionService.remove ran before this table existed, as the replay login
    await db.replay.transaction(async (m) => {
      await m.query(`DELETE FROM replay_positions WHERE session_id = $1`, [id]);
      await m.query(`DELETE FROM replay_session_indicators WHERE session_id = $1`, [id]);
      await m.query(`DELETE FROM replay_sessions WHERE id = $1 AND user_id = $2 AND status = 'ENDED'`, [id, userId]);
    });
    expect(await row(id)).toBeNull();
  });

  it('the table refuses a non-list or more than 200 entries by itself', async () => {
    const { token } = await user();
    const id = await create(token);
    const insert = (json: string) => db.admin.query(
      `INSERT INTO replay_session_drawings (session_id, drawings, version) VALUES ($1, $2::jsonb, 1)`, [id, json]);
    await expect(insert('{}')).rejects.toMatchObject({ code: '23514' });
    await expect(insert(JSON.stringify(Array.from({ length: 201 }, () => ({}))))).rejects.toMatchObject({ code: '23514' });
    await insert(JSON.stringify(Array.from({ length: 200 }, () => ({}))));
  });
});
