// A replay session's saved indicators (plan docs/plans/replay-indicators.md) through the
// real app over HTTP (the global ValidationPipe, JWT guard and routes), against
// <DB_NAME>_test as a login with forexedge_replay's grants. Skipped unless RUN_DB_TESTS=true:
//   RUN_DB_TESTS=true npx nx test replay-service --testFile=indicators.db.spec.ts --skip-nx-cache
import { defaultIndicator, IndicatorsDocument } from '@forexedge/common/replay-indicators';
import { createReplayTestDb, EURUSD_2022_01_03, ReplayTestDb } from '../../test/replay-test-db';
import { accessToken, http, ReplayApp, startReplayApp } from '../../test/replay-app';
import { replayServices, ReplayServices } from '../../test/replay-services';

const run = process.env['RUN_DB_TESTS'] === 'true' ? describe : describe.skip;
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

run('replay session indicators (real app, real DB, replay login)', () => {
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
  const get = (token: string, id: string) => http<IndicatorsDocument>(app.url, token, 'GET', `/sessions/${id}/indicators`);
  const put = (token: string, id: string, body: unknown) =>
    http<IndicatorsDocument & { message: string | string[] }>(app.url, token, 'PUT', `/sessions/${id}/indicators`, body);
  const row = async (id: string) =>
    (await db.admin.query(`SELECT version, indicators FROM replay_session_indicators WHERE session_id = $1`, [id]))[0] ?? null;

  const ema20 = defaultIndicator('EMA', ID(1));
  const ema50 = { ...defaultIndicator('EMA', ID(2)), settings: { ...defaultIndicator('EMA', ID(2)).settings, period: 50 } };
  const rsi = defaultIndicator('RSI', ID(3));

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
    expect((await get(token, id)).body).toEqual({ version: 0, indicators: [] });

    const first = await put(token, id, { version: 0, indicators: [ema20, ema50, rsi] });
    expect([first.status, first.body.version]).toEqual([200, 1]);
    expect((await get(token, id)).body).toEqual({ version: 1, indicators: [ema20, ema50, rsi] });

    // hide one, remove one: the whole list is replaced
    const second = await put(token, id, { version: 1, indicators: [{ ...ema20, visible: false }, rsi] });
    expect(second.body).toEqual({ version: 2, indicators: [{ ...ema20, visible: false }, rsi] });
    expect(await row(id)).toEqual({ version: 2, indicators: [{ ...ema20, visible: false }, rsi] });
    // another session of the same user has its own (none)
    const other = await create(token);
    expect((await get(token, other)).body).toEqual({ version: 0, indicators: [] });
    expect((await get(token, id)).body.version).toBe(2);
  });

  it('refuses invalid settings with the validator\'s reasons (400), and stores nothing', async () => {
    const { token } = await user();
    const id = await create(token);
    const bad = async (body: unknown, message: string) => {
      const res = await put(token, id, body);
      expect([res.status, res.body.message]).toEqual([400, [message]]);
    };
    await bad({ version: 0, indicators: [{ ...ema20, settings: { ...ema20.settings, period: 0 } }] },
      'indicators[0].settings.period: must be a whole number from 1 to 500');
    await bad({ version: 0, indicators: [{ ...ema20, type: 'FOO' }] },
      'indicators[0].type: must be one of SMA, EMA, BB, RSI, MACD, ATR, STOCH');
    await bad({ version: 0, indicators: [{ id: ID(9), type: 'VWAP', visible: true, settings: {} }] },
      'indicators[0].type: must be one of SMA, EMA, BB, RSI, MACD, ATR, STOCH');
    await bad({ version: 0, indicators: Array.from({ length: 21 }, (_, i) => defaultIndicator('SMA', ID(i))) },
      'indicators: at most 20 per session');
    await bad({ version: 0, indicators: [ema20], extra: true }, 'extra: unknown field');
    expect((await put(token, id, { version: 0, indicators: [], pad: 'x'.repeat(40_000) })).status).toBe(413);
    expect((await http(app.url, token, 'PUT', '/sessions/not-a-uuid/indicators', { version: 0, indicators: [] })).status).toBe(400);
    expect(await row(id)).toBeNull();
  });

  it('a stale version is a 409 (two tabs), also for two first saves at once', async () => {
    const { token } = await user();
    const id = await create(token);
    const both = await Promise.all([
      put(token, id, { version: 0, indicators: [ema20] }),
      put(token, id, { version: 0, indicators: [rsi] }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = both.find((r) => r.status === 200);
    expect(both.find((r) => r.status === 409)?.body.message).toBe('Indicators were changed in another tab');
    expect((await get(token, id)).body).toEqual(winner?.body);

    expect((await put(token, id, { version: 1, indicators: [ema50] })).status).toBe(200);
    expect((await put(token, id, { version: 1, indicators: [rsi] })).status).toBe(409);
    expect((await get(token, id)).body).toEqual({ version: 2, indicators: [ema50] });
  });

  it('another user\'s session is a 404 for both, and its indicators are unchanged', async () => {
    const owner = await user();
    const other = await user();
    const id = await create(owner.token);
    expect((await put(owner.token, id, { version: 0, indicators: [ema20] })).status).toBe(200);

    expect((await get(other.token, id)).status).toBe(404);
    expect((await get(other.token, id)).body).not.toHaveProperty('indicators');
    expect((await put(other.token, id, { version: 1, indicators: [] })).status).toBe(404);
    expect((await put(other.token, id, { version: 0, indicators: [] })).status).toBe(404);
    expect(await row(id)).toEqual({ version: 1, indicators: [ema20] });
  });

  it('an ENDED session\'s indicators can still be edited (owner decision)', async () => {
    const { token } = await user();
    const id = await create(token);
    expect((await http(app.url, token, 'POST', `/sessions/${id}/end`)).status).toBe(200);
    expect((await put(token, id, { version: 0, indicators: [rsi] })).status).toBe(200);
    expect((await get(token, id)).body).toEqual({ version: 1, indicators: [rsi] });
  });

  it('deleting an ENDED session removes its indicators too (replay login)', async () => {
    const { userId, token } = await user();
    const id = await create(token);
    expect((await put(token, id, { version: 0, indicators: [ema20, rsi] })).status).toBe(200);
    await svc.sessions.end(userId, id);
    expect(await row(id)).not.toBeNull();
    const [{ user: login }] = await db.replay.query('SELECT current_user AS user');
    expect(login).toMatch(/^forexedge_replay_t/);

    await svc.sessions.remove(userId, id);
    expect(await row(id)).toBeNull();
    expect((await db.admin.query(`SELECT count(*)::int AS n FROM replay_sessions WHERE id = $1`, [id]))[0].n).toBe(0);
  });

  it('the previous release\'s delete (positions, then the session) still works: the row cascades', async () => {
    const { userId, token } = await user();
    const id = await create(token);
    expect((await put(token, id, { version: 0, indicators: [ema20] })).status).toBe(200);
    await svc.sessions.end(userId, id);
    // exactly what ReplaySessionService.remove ran before this table existed, as the replay login
    await db.replay.transaction(async (m) => {
      await m.query(`DELETE FROM replay_positions WHERE session_id = $1`, [id]);
      await m.query(`DELETE FROM replay_sessions WHERE id = $1 AND user_id = $2 AND status = 'ENDED'`, [id, userId]);
    });
    expect(await row(id)).toBeNull();
  });

  it('the table refuses a non-list or more than 20 entries by itself', async () => {
    const { token } = await user();
    const id = await create(token);
    const insert = (json: string) => db.admin.query(
      `INSERT INTO replay_session_indicators (session_id, indicators, version) VALUES ($1, $2::jsonb, 1)`, [id, json]);
    await expect(insert('{}')).rejects.toMatchObject({ code: '23514' });
    await expect(insert(JSON.stringify(Array.from({ length: 21 }, () => ({}))))).rejects.toMatchObject({ code: '23514' });
  });
});
