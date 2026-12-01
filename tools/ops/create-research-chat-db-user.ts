// Creates (or re-passwords) the research agent's chat login, a member of
// forexedge_research_chat_writer only (SELECT, INSERT, UPDATE, DELETE on the research_chat
// tables: sections, conversations, messages and LangGraph's checkpoint tables; migration
// ResearchChat). The MCP tools keep their own read-only login (RESEARCH_DB_USER): this one can't
// read the history, users or backtest runs, and can't create anything.
// The name and password come from .env (RESEARCH_CHAT_DB_USER, RESEARCH_CHAT_DB_PASS); the
// password is never printed. Then it connects as that login and checks what it can and can't do.
//
// From the repo root, after npm run migration:run:
//   npx ts-node --transpile-only tools/ops/create-research-chat-db-user.ts
import { existsSync } from 'fs';
import * as path from 'path';
import { Client } from 'pg';

const GROUP_ROLES = ['forexedge_research_chat_writer'];
const OTHER_LOGINS = ['DB_USER', 'ML_DB_USER', 'RESEARCH_DB_USER', 'REPLAY_DB_USER'];

// Privileges are checked when a statement is planned, so the WHERE false forms prove INSERT,
// UPDATE and DELETE without touching a row
const CHAT_TABLES = ['sections', 'conversations', 'messages', 'checkpoints', 'checkpoint_blobs', 'checkpoint_writes'];
export const ALLOWED = [
  ...CHAT_TABLES.flatMap((t) => [
    `SELECT count(*)::int AS n FROM research_chat.${t}`,
    `INSERT INTO research_chat.${t} SELECT * FROM research_chat.${t} WHERE false`,
    `UPDATE research_chat.${t} SET ${t === 'checkpoints' || t === 'checkpoint_blobs' || t === 'checkpoint_writes' ? 'thread_id = thread_id' : 'id = id'} WHERE false`,
    `DELETE FROM research_chat.${t} WHERE false`,
  ]),
  'SELECT max(v) AS v FROM research_chat.checkpoint_migrations',
];

export const DENIED = [
  'SELECT 1 FROM public.users LIMIT 1',
  'SELECT 1 FROM public.historical_candles LIMIT 1',
  'SELECT 1 FROM public.historical_candles_1h LIMIT 1',
  'SELECT 1 FROM public.backtest_runs LIMIT 1',
  'SELECT 1 FROM public.orders LIMIT 1',
  'SELECT 1 FROM public.replay_sessions LIMIT 1',
  'SELECT 1 FROM public.economic_events LIMIT 1',
  'INSERT INTO research_chat.checkpoint_migrations (v) SELECT v FROM research_chat.checkpoint_migrations WHERE false',
  'DELETE FROM research_chat.checkpoint_migrations WHERE false',
  'CREATE TABLE research_chat.not_allowed (i int)',
  'CREATE TABLE public.not_allowed (i int)',
  'CREATE SCHEMA not_allowed',
];

async function main(): Promise<void> {
  // the repo's .env on a laptop; a container passes the variables instead
  const envFile = path.resolve(__dirname, '../../.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const env = process.env;
  const user = env['RESEARCH_CHAT_DB_USER'];
  const password = env['RESEARCH_CHAT_DB_PASS'];
  if (!user || !password) throw new Error('set RESEARCH_CHAT_DB_USER and RESEARCH_CHAT_DB_PASS in .env');
  if (OTHER_LOGINS.map((k) => env[k]).includes(user)) {
    throw new Error(`RESEARCH_CHAT_DB_USER must differ from ${OTHER_LOGINS.join(', ')}`);
  }
  if (password.length < 16) throw new Error('RESEARCH_CHAT_DB_PASS must be at least 16 characters');

  const connection = { host: env['DB_HOST'] || 'localhost', port: Number(env['DB_PORT']), database: env['DB_NAME'] };
  const admin = new Client({ ...connection, user: env['DB_USER'], password: env['DB_PASS'] });
  await admin.connect();
  try {
    for (const group of GROUP_ROLES) {
      const { rows } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [group]);
      if (rows.length === 0) throw new Error(`role ${group} is missing: run npm run migration:run first`);
    }
    const { rows: existing } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [user]);
    const id = admin.escapeIdentifier(user);
    const secret = admin.escapeLiteral(password);
    if (existing.length === 0) {
      await admin.query(`CREATE ROLE ${id} LOGIN PASSWORD ${secret} IN ROLE ${GROUP_ROLES.join(', ')}`);
      console.log(`created login ${user} in ${GROUP_ROLES.join(', ')}`);
    } else {
      await admin.query(`ALTER ROLE ${id} LOGIN PASSWORD ${secret}`);
      await admin.query(`GRANT ${GROUP_ROLES.join(', ')} TO ${id}`);
      console.log(`updated login ${user} (password reset, member of ${GROUP_ROLES.join(', ')})`);
    }
    // Nothing else: a login reused from elsewhere must not keep another group's rights
    const { rows: memberships } = await admin.query(
      `SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
       JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`,
      [user],
    );
    const extra = memberships.map((r: { rolname: string }) => r.rolname).filter((r: string) => !GROUP_ROLES.includes(r));
    if (extra.length > 0) throw new Error(`login ${user} is also a member of ${extra.join(', ')}: revoke that first`);
  } finally {
    await admin.end();
  }

  const chat = new Client({ ...connection, user, password });
  await chat.connect();
  try {
    for (const sql of ALLOWED) {
      const { rows } = await chat.query(sql);
      console.log(`allowed: ${sql}${rows[0] ? ` -> ${JSON.stringify(rows[0])}` : ''}`);
    }
    const { rows: version } = await chat.query('SELECT max(v) AS v FROM research_chat.checkpoint_migrations');
    if (version[0].v !== 9) throw new Error(`checkpoint schema version is ${version[0].v}, expected 9`);
    for (const sql of DENIED) {
      try {
        await chat.query(sql);
        throw new Error(`the login was allowed: ${sql}`);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== '42501') throw err; // insufficient_privilege
        console.log(`denied as expected: ${sql}`);
      }
    }
  } finally {
    await chat.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
