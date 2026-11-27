// Records the replay chart's indicator fixtures from the real running services (auth-service
// and replay-service): a throwaway user (replayfixture_*) creates a EUR/USD 1m session on
// 2022-03-16 17:58 UTC (the session of components/replay/__fixtures__/state-calendar-before)
// and saves, reloads and gets refused indicator lists. REST bodies are saved byte for byte;
// manifest.json lists every file with its sha256; nothing is edited by hand. Afterwards run
// tools/ops/delete-verification-users.ts.
//
//   npx ts-node --transpile-only --project tools/replay-verify/tsconfig.app.json \
//     tools/replay-verify/src/record-indicator-fixtures.ts
import { execSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const OUT = join(REPO_ROOT, 'apps/frontend/src/components/replay/indicators/__fixtures__');

interface Entry { file: string; what: string; status: number; recorded_at: string; sha256: string }
const manifest: Record<string, Entry> = {};
const commit = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT }).toString().trim();

// Each fixture names its expected status (indicators-get-200-empty, ...): anything else stops the run
function save(name: string, what: string, body: string, status: number): void {
  if (manifest[name]) throw new Error(`fixture ${name} recorded twice`);
  if (String(status) !== /-(\d{3})(?:-|$)/.exec(name)?.[1]) throw new Error(`${name}: HTTP ${status} ${body}`);
  const file = `${name}.json`;
  writeFileSync(join(OUT, file), body);
  manifest[name] = { file, what, status, recorded_at: new Date().toISOString(), sha256: createHash('sha256').update(body).digest('hex') };
  console.log(`${file}: ${what} (HTTP ${status})`);
}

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
    return { status: r.status, text: await r.text() };
  };

  const created = await rest('POST', '/sessions', { instrument: 'EUR_USD', startTime: '2022-03-16T17:58Z', timeframe: '1m' });
  if (created.status !== 201) throw new Error(`create: HTTP ${created.status} ${created.text}`);
  const session = (JSON.parse(created.text) as { id: string }).id;
  const path = `/sessions/${session}/indicators`;

  // what the page's picker and dialogs send: ids from the browser, the shared defaults
  const ema = { id: randomUUID(), type: 'EMA', visible: true, settings: { period: 20, source: 'close', color: '#38bdf8', lineWidth: 2 } };
  const rsi = { id: randomUUID(), type: 'RSI', visible: true,
    settings: { period: 14, source: 'close', upperLevel: 70, lowerLevel: 30, color: '#c084fc', lineWidth: 2 } };

  let r = await rest('GET', path);
  save('indicators-get-200-empty', 'GET /sessions/:id/indicators of a new session', r.text, r.status);
  r = await rest('PUT', path, { version: 0, indicators: [ema, rsi] });
  save('indicators-put-200', 'PUT an EMA 20 and an RSI 14 from version 0', r.text, r.status);
  r = await rest('GET', path);
  save('indicators-get-200-saved', 'GET after the save', r.text, r.status);
  r = await rest('PUT', path, { version: 1, indicators: [{ ...ema, settings: { ...ema.settings, period: 0 } }, rsi] });
  save('indicators-put-400-period', 'PUT with an EMA period of 0', r.text, r.status);
  r = await rest('PUT', path, { version: 1, indicators: [{ ...ema, type: 'VWAP' }] });
  save('indicators-put-400-type', 'PUT with an unknown type (VWAP)', r.text, r.status);
  r = await rest('PUT', path, { version: 0, indicators: [ema] });
  save('indicators-put-409-stale', 'PUT from version 0 after version 1 was saved (another tab)', r.text, r.status);
  r = await rest('GET', `/sessions/${randomUUID()}/indicators`);
  save('indicators-get-404', 'GET for a session that is not the user\'s', r.text, r.status);
  r = await rest('PUT', path, { version: 1, indicators: [{ ...ema, visible: false }, rsi] });
  save('indicators-put-200-hidden', 'PUT with the EMA hidden from version 1', r.text, r.status);

  if ((await rest('POST', `/sessions/${session}/end`)).status !== 200) throw new Error('end failed');
  writeFileSync(join(OUT, 'manifest.json'), `${JSON.stringify({ commit, fixtures: manifest }, null, 2)}\n`);
  writeFileSync(join(OUT, 'README.md'), [
    '# Replay indicator fixtures', '',
    'Real replay-service responses for `/api/replay/sessions/:id/indicators`, recorded by',
    '`tools/replay-verify/src/record-indicator-fixtures.ts` against the running auth-service and replay-service, at commit',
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
