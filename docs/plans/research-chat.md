# Research chat history (branch `research-chat`)

Chats for the research agent, like ChatGPT/Claude: conversations kept per user on the server, sections
(like Claude Projects), a sidebar with search, and answers streamed over SSE with a Stop button. The
agreed design is in the task; this file says how it is built, what is tested, and every decision taken
without the owner (marked **D1**, **D2**, ... and listed together at the end).

Base: `main` (the replay PRs #20-#23 are not touched). PR base: `main`, not merged.

## 1. What exists today (read before planning)

- `apps/research-agent`: FastAPI + LangGraph (`StateGraph`, compiled without a checkpointer) over a FastMCP
  stdio server started per request. `POST /api/research/ask` is stateless: one question in, one verified
  `Report` out. Every number goes through `verifier.py`; anything that fails is `could_not_verify`.
- JWT: `auth.current_user` (HS256, issuer/audience pinned, `sub` required). The user id is only ever the
  token's subject.
- Quota: `quota.DailyQuota.spend(user_id)`, Redis `INCR` + `EXPIRE NX` on `research:quota:<user>:<UTC date>`,
  called once per `/ask` after the token and body are valid, before the agent runs; 429 past the limit, 503
  without Redis (fails closed).
- DB: login `forexedge_research` (roles `forexedge_readonly` + `forexedge_research_reader`), sessions opened
  read-only. Used only by the MCP child (tools).
- Route: Caddy `@research path /api/research /api/research/*` -> `research-agent:3007`, site-wide
  `encode zstd gzip`; `next dev` rewrites `/api/research/*` to 127.0.0.1:3007.
- Frontend `/research`: one textarea, `askResearch` RTK mutation (100 s timeout, no retry), `ResearchReport`
  renders text nodes only; `could_not_verify` shows a fixed warning only.

## 2. Data model (migration `1793500000000-ResearchChat`, additive only)

Everything lives in a new schema **`research_chat`** (D4), owned by the migration user:

| Table | Columns (main) | Notes |
|---|---|---|
| `research_chat.sections` | id uuid, user_id uuid -> users ON DELETE CASCADE, name varchar(160), created_at, updated_at | unique (id, user_id) for the composite FK below |
| `research_chat.conversations` | id uuid, user_id -> users ON DELETE CASCADE, title, section_id, pinned bool, archived bool, created_at, updated_at | FK (section_id, user_id) -> sections(id, user_id) **ON DELETE SET NULL (section_id)** (PG 15+; ours is 16): a chat can only be in its owner's section, and deleting a section never deletes a chat |
| `research_chat.messages` | id uuid, conversation_id -> conversations ON DELETE CASCADE, role (user/assistant), content text, report jsonb NULL, status (streaming/complete/stopped/error), created_at, updated_at | `content` is what the UI shows and search reads; `report` is today's `Report` (claims, tool calls, data ranges, verification) |
| `research_chat.checkpoint_migrations`, `checkpoints`, `checkpoint_blobs`, `checkpoint_writes` | exactly `langgraph-checkpoint-postgres` 3.1.2's `MIGRATIONS` | created by the migration, never by `setup()` at app start; `checkpoint_migrations` holds versions 0-9 so a stray `setup()` would be a no-op (and it would fail anyway: the login has no CREATE) |

Indexes: conversations `(user_id, archived, pinned, updated_at DESC, id DESC)`, `(user_id, section_id, ...)`;
messages `(conversation_id, created_at, id)`; full-text GIN expression indexes
`to_tsvector('english', title)` and `to_tsvector('english', content)` (no stored tsvector column: nothing
derived is stored); checkpoint `thread_id` indexes (plain, not CONCURRENTLY: a migration runs in a transaction
and the tables are new).

Group role `forexedge_research_chat_writer` (NOLOGIN, created if missing): `USAGE` on schema
`research_chat`; `SELECT, INSERT, UPDATE, DELETE` on the six data tables; `SELECT` on `checkpoint_migrations`.
Nothing in `public` (no history, no users). Same pattern as `ReplayTables` (role cluster-wide, grants per
database, `down()` revokes and drops the new objects, keeps the role).

Login **`forexedge_research_chat`** (D3): `tools/ops/create-research-chat-db-user.ts` from
`RESEARCH_CHAT_DB_USER` / `RESEARCH_CHAT_DB_PASS`, a member of the writer role only, then proves what it can
and can't do (reads/writes its tables; denied: `public.users`, `historical_candles`, `backtest_runs`, CREATE in
`research_chat` and `public`). Added to `bootstrap-prod.ts` after the research login, to `make-env.sh`, the
prod compose (research-agent only, never the MCP child: `CHILD_SETTINGS` unchanged) and `check-compose.mjs`.

## 3. Backend (research-agent)

New modules:

| File | What |
|---|---|
| `chat_db.py` | `psycopg_pool.ConnectionPool` (sync, see D14) as the chat login, `search_path=research_chat`, `autocommit` (what the saver needs); refuses to start as `DB_USER`/`RESEARCH_DB_USER`/`ML_DB_USER` |
| `chat_text.py` | title and section-name rules (1-60 / 1-40 code points after trim; no `Cc`, `Cf`, `Cs`, `Co`, `Cn`, `Zl`, `Zp`, and no invisible fillers U+115F, U+1160, U+3164, U+FFA0); `auto_title(question)` (whitespace collapsed, disallowed characters dropped, first 60 code points; no LLM call) |
| `chat_store.py` | every SQL statement for chats, sections, messages and search. Every function takes the user id first and scopes in the SQL (`WHERE id = %s AND user_id = %s`); a miss is `NotFound` -> 404. Delete = one transaction: messages, conversation, and the thread's rows in `checkpoints`, `checkpoint_blobs`, `checkpoint_writes`. Sections: max 50 per user under `pg_advisory_xact_lock` (no race past 50). Keyset paging `(updated_at DESC, id DESC)`, 20 a page, opaque base64url cursor |
| `chat_api.py` | the routes (below), exact-key pydantic bodies (`extra="forbid"`) |
| `chat_run.py` | one running answer: the agent turn as its own asyncio task, an event queue for the SSE response, cancellation, saving the outcome |
| `context.py` | what the LLM sees from earlier turns (below) |
| `body_limit.py` | ASGI middleware: any request body over 16 KiB -> 413 before parsing (Content-Length or streamed) (D9) |

Routes (all JWT, all owner-scoped, another user's id -> 404):

```
GET    /api/research/chats?view=recent|archived|pinned&section=<uuid>|none&cursor=   list (20)
POST   /api/research/chats                      {question, sectionId?}  -> SSE (creates the chat)
GET    /api/research/chats/{id}                 chat + its latest 50 messages
GET    /api/research/chats/{id}/messages?before= older messages (50)
POST   /api/research/chats/{id}/messages        {question}  -> SSE
PATCH  /api/research/chats/{id}                 {title?, pinned?, archived?, sectionId? (uuid|null)}
DELETE /api/research/chats/{id}                 messages + checkpoints, one transaction
GET    /api/research/sections                   all (max 50)
POST   /api/research/sections                   {name}
PATCH  /api/research/sections/{id}              {name}
DELETE /api/research/sections/{id}              chats move to "No section"
GET    /api/research/search?q=&cursor=          20, snippet, archived labelled
POST   /api/research/ask                        unchanged (stateless, same quota)
```

### Agent changes (`agent.py`)

- The graph gets a `prepare` node at START and two persistent channels, `turns` (recent turns: question,
  outcome type, verified answer text) and `summary` (older turns, rolled up). `prepare` resets the per-turn
  channels (`messages`, `calls`, `submitted`, `verification`, `retries`, `stop`) and builds this turn's
  messages. For a first question that is exactly today's `[System(SYSTEM_PROMPT), Human(question)]`, so `/ask`
  and the eval see the same prompt as before.
- Chats compile the graph with `AsyncPostgresSaver` (thread_id = conversation id, strict msgpack allowlist of
  our own state types). After every turn (answered, stopped, failed) the turn is written into the thread with
  `aupdate_state(..., as_node="respond")`, which also closes a run that was cut short, so the next question
  always starts clean from the saved state - after a refresh or on another device.
- `ask()` keeps its behaviour (no checkpointer).

### Context sent to the LLM (`context.py`, D7)

Only this thread's state: the last 4 turns (question up to 500 code points, answer up to 800) and a rolling
summary of older ones (one line per turn: question and outcome, each cut to 120; the whole summary at most
1,200 characters, oldest lines dropped first). Upper bound about 7,500 characters (~1,900 tokens) on top of
today's prompt, far inside gpt-oss-120b's 131k context and small next to the free tier's per-minute token
budget. It goes into the **user** message ("Earlier in this chat (context only; fetch any number again with a
tool) ... Current question: ..."), never the system prompt; no user id, email, or other chat is ever in it
(the MCP child still gets the user id in its environment only, as today). Earlier answers are context only:
the verifier checks this turn's claims against this turn's tool calls, as before.

### Streaming (D1, D2)

`text/event-stream` from a `StreamingResponse`, `Cache-Control: no-cache, no-transform`,
`X-Accel-Buffering: no`, a `: ping` comment every 15 s. Events:

```
start     {conversation, userMessage, assistantMessage}     (rows already saved)
progress  {step: "model" | "tool" | "verify", tool?, attempt?}
delta     {text}                                            (verified text only)
done      {message}                                         (final row: complete | error)
error     {code, message}                                   (before start: quota, 409 busy, ...)
```

**D1, the verifier wins over raw token streaming.** The model answers only through the `submit_report` tool
call, and an answer is shown only after the verifier passes. Streaming the raw tokens would show unverified
numbers, which the research rules forbid. So the stream shows live progress while the model and tools run,
and the answer text streams as `delta` events once verified.

Stop and disconnect: the answer runs in its own task. When the client aborts the fetch (Stop) or goes away
(refresh, closed tab), Starlette cancels the response, and the `finally` cancels the task. The cancellation
reaches the awaited LLM call (`ainvoke`) and the MCP child, and the row is saved with status `stopped`, in a
shielded block so the save isn't cancelled too.

**D2, what a stopped answer keeps:** the verified text already streamed (if any) and the tool calls made so
far (the same tool-call log as today). Never unverified model text. A refresh mid-answer shows the saved row
(`streaming` while it runs; a reloaded page that finds a `streaming` row polls until it is final).

**Quota rule (D5):** one `spend()` per question POST, after the token, the body and the chat's ownership are
checked and before the agent task starts. Stopped, failed and `could_not_verify` answers count; the
verifier's retry, reconnects, reads and refreshes don't. A second question while one is running in the same
chat is a 409 and isn't counted.

**Caddy:** `reverse_proxy` flushes `text/event-stream` responses immediately. The site-wide `encode` is the
risk (a compressor buffers). Checked against the real `caddy:2.10.2-alpine` image with the production
Caddyfile and an SSE upstream that sends an event every second: the first event must arrive before the last
is sent (`tools/caddy-sse-check`). If `encode` buffers, the fix is in the Caddyfile only (exclude
`text/event-stream` from `encode`), no other service changes.

## 4. Frontend (`/research`)

Plain-words decisions (for a backend developer):

- **Why not RTK Query for the answer?** RTK Query waits for the whole response. A stream is read piece by
  piece, so a small hook (`useResearchStream`) calls `fetch` itself, reads `response.body` with a
  `ReadableStream` reader, splits the text on blank lines into SSE events, and dispatches each into a
  `researchChat` slice. `EventSource` can't send the `Authorization` header, so it isn't used.
- **Stop** = `AbortController.abort()` on that fetch. The server sees the disconnect and saves "stopped".
- **401 before the stream starts:** `refreshSession()` once, then retry once (nothing was counted: the quota is
  spent only after the token is valid). Never retried after `start`.
- **Everything else (list, sections, search, rename, pin, archive, move, delete) is RTK Query** with cache tags,
  so a rename or move refreshes the sidebar by itself.
- **Date groups** (Today / Yesterday / Previous 7 days / Older) are computed in the browser from `updated_at`
  with the browser's own calendar days (local timezone), in a pure function with tests.
- **Text only:** titles, section names, snippets, questions and answers render as React text nodes
  (no `dangerouslySetInnerHTML`, no markdown), as the Research page does today.
- **Delete** uses a dialog: "Delete '<title>'? This can't be undone."

Components: `ResearchChatPage` (layout), `ChatSidebar` (New chat, search box, Pinned, Sections, date groups,
Load more, Archived), `SectionList`, `ChatListItem` (menu: rename, pin, archive, move, delete), `ChatView`
(messages, composer, Stop), `ChatMessage` (reuses `ResearchReport`), `SearchResults`.

## 5. Groups (one commit each)

| # | Group | Checks |
|---|---|---|
| 1 | This plan | - |
| 2 | Deps (`langgraph-checkpoint-postgres` 3.1.2, `psycopg-pool` 3.3.3: wheels compared byte for byte with their source tags, README), migration, role, login tool, bootstrap, make-env, compose, check-compose | auth-service lint/typecheck; migration on the dev DB; login tool's own checks; DB tests (grants) |
| 3 | Chat store + CRUD/search API + body limit + text rules | ruff, mypy, pytest (unit + DB suite once) |
| 4 | Agent: checkpointer, context, SSE, Stop, quota | ruff, mypy, pytest (unit + DB suite once) |
| 5 | Caddy SSE check | the check against the real image |
| 6 | Frontend | frontend lint/typecheck/specs |
| 7 | Docs (CLAUDE.md, README, DEPLOY, BACKLOG, browser checklist), eval once | eval; `nx affected -t lint typecheck test build --parallel=1 --base=origin/main` |

DB tests write only to `<DB_NAME>_research_test` (created and migrated per run by `createTestDatabase`, with a
temporary login in the writer role), never the dev DB.

## 6. Tests and planted faults

Each fault is planted by hand, the named test must fail, then the fault is reverted and the test passes:

| Planted fault | Test that must fail |
|---|---|
| another user's chat readable (get) | `test_chat_db.py::test_other_users_chat_is_404` |
| ... (list) | `test_chat_db.py::test_list_is_owner_scoped` |
| ... (search) | `test_chat_db.py::test_search_is_owner_scoped` |
| ... (stream-continue) | `test_chat_stream_db.py::test_continue_other_users_chat_is_404` |
| delete leaves messages or checkpoints | `test_chat_stream_db.py::test_delete_removes_messages_and_checkpoints` |
| 61-char title accepted | `test_chat_text.py` + `test_chat_db.py::test_rename_validates_on_the_server` |
| deleting a section deletes its chats | `test_chat_db.py::test_deleting_a_section_keeps_its_chats` |
| Stop doesn't cancel the server-side LLM call | `test_chat_stream_db.py::test_disconnect_cancels_the_llm_call` |
| quota counted twice for one streamed answer | `test_chat_stream_db.py::test_quota_counted_once_per_question` |
| another chat's messages sent to the LLM | `test_chat_stream_db.py::test_llm_sees_only_this_chats_history` |
| search returns another user's messages | `test_chat_db.py::test_search_is_owner_scoped` |

## 7. Decisions made without Aakash

- **D1** Streaming shows live progress, then the verified answer as `delta` events; raw model tokens are never
  sent (they are unverified tool-call JSON). This keeps the verifier rule.
- **D2** A stopped answer keeps the verified text already sent (if any) and the tool calls made so far, with
  status `stopped`; never unverified text. A transient status `streaming` exists while an answer runs; a row
  left `streaming` by a crash is marked `error` at the next start.
- **D3** A separate login `forexedge_research_chat` for the chat tables, so the MCP tools' login stays
  read-only and the chat login can't read the history or users.
- **D4** All chat and checkpoint tables in schema `research_chat` (the saver's table names are generic, e.g.
  `checkpoints`; the schema avoids clashes and lets the login's `search_path` be that schema only).
- **D5** Quota: one count per question POST, after auth/body/ownership checks, before the agent starts. A Stop, the
  wall-clock budget and a failed verification keep the count (tokens were spent on the user's question). Changed
  after review: a failure of the service itself is given back (`DailyQuota.refund`, an atomic Redis decrement
  that never goes below 0, on the same day's key): an error in the turn, the LLM provider or a tool failing (the
  agent's `error: ...` stop reason), or the question's rows failing to save. A second question while one runs
  in the same chat: 409, not counted.
- **D6** `updated_at` (the order of the list) moves only when a question is asked; rename, pin, archive and
  move don't reorder the list.
- **D7** The rolling summary is built deterministically (no extra LLM call, no quota spent, no unverified
  numbers produced): question and outcome per older turn, sizes in section 3.
- **D8** Pinned chats are shown in Pinned only (not again in the date groups); an archived chat leaves Pinned
  and the date groups and appears only under Archived (search still finds it, labelled).
- **D9** Body limit 16 KiB on every research route (413), question 3-500 code points (unchanged), search query
  1-200, section name 1-40, title 1-60.
- **D10** Search uses the `english` text configuration (stemming), one row per chat with the best snippet,
  ordered like the list (`updated_at DESC, id DESC`), snippet plain text (`ts_headline` without markup).
- **D11** Deleting a chat while an answer runs in it is refused (409, "Stop the answer first").
- **D12** Sections and chat titles count Unicode code points (as the replay titles and the question limit).
- **D14** Sync psycopg, not async: psycopg's async mode can't run on Windows' Proactor event loop, which the MCP
  stdio client needs for its child process. The chat store is sync (FastAPI runs its routes in its thread pool,
  the stream calls it through `asyncio.to_thread`), and the checkpointer is LangGraph's own sync `PostgresSaver`
  with its async methods running the sync ones in a thread (`checkpointer.py`; `drain()` waits for a write a
  cancelled answer left running). Same behaviour on Linux. Where the sync calls run (checked after review): the
  REST routes are plain `def` (FastAPI's thread pool), the stream calls the store through `asyncio.to_thread`,
  the checkpointer's async methods run its sync ones in a thread, the startup sweep and pool close use
  `asyncio.to_thread`, and `pool.open(wait=False)` only starts the pool's worker threads; readiness runs in the
  health checker's threads. `test_the_event_loop_stays_free_while_an_answer_streams` makes every checkpoint write
  take 2 s while an answer streams and requires every list request to answer within 1 s.
- **D15** The old single-question Research page (`ResearchClient`) is replaced by the chat page; `POST /ask`, its
  RTK endpoint and the eval stay (the eval measures the same agent graph a chat's first question runs).
- **D16** Search and the chat API answer in camelCase (as the other ForexEdge REST APIs); the nested `report`
  keeps the `/ask` shape (snake_case).
- **D13** Deploying needs `RESEARCH_CHAT_DB_USER`/`RESEARCH_CHAT_DB_PASS` in the host's `.env.prod` before
  this merges (deploy.yml runs on every push to main); see the PR's deploy note.

## 8. As built

- Groups 1-7 committed as planned; the frontend's component tests use real chat bodies recorded by
  `apps/research-agent/scripts/record_chat_fixtures.py` (the real app in-process against the dev DB, the real MCP
  tools, recorded LLM transcripts replayed: no quota).
- Caddy: `npm run sse:caddy-check` runs the pinned `caddy:2.10.2-alpine` with the production Caddyfile and an SSE
  upstream sending one event a second. Result: every event arrives as it is sent (0.0 s, 1.0 s, ... 4.0 s), with and
  without `Accept-Encoding`, for 30-byte and 2 KB events, and with or without `no-transform`: `reverse_proxy` flushes
  `text/event-stream` at once and the site-wide `encode` leaves it uncompressed. No Caddyfile change (a comment only).
- Live check through real uvicorn and the real model: progress events arrived over ~9 s, the verified answer then
  streamed and was saved `complete`; a client that disconnected after the first progress event left the row
  `stopped`; both chats deleted (204).

- Eval (once, at the end): Run 4 **10/10** (types 10/10, 39,227 tokens, 0 HTTP 429s) vs 8/10, 9/10, 9/10 before
  (`docs/validation/research-agent-eval.md`). It runs `ResearchAgent.ask`, the same graph a chat's first question runs.

### Planted faults (each failed with the fault, passed after the revert)

| Fault | Test | Planted | Reverted |
|---|---|---|---|
| another user's chat readable (get) | `test_chat_db::test_other_users_chat_is_404` | 1 failed | pass |
| ... (list) | `test_chat_db::test_list_is_owner_scoped` | 1 failed | pass |
| ... (search) / search returns another user's messages | `test_chat_db::test_search_is_owner_scoped` | 1 failed | pass |
| ... (stream-continue) | `test_chat_stream_db::test_continue_other_users_chat_is_404` | 1 failed | pass |
| delete leaves checkpoints | `test_chat_stream_db::test_delete_removes_messages_and_checkpoints` | 1 failed | pass |
| delete leaves messages | same | 1 failed | pass |
| 61-char title accepted | `test_chat_text` (4) + `test_chat_db::test_rename_validates_on_the_server` | 5 failed | pass |
| deleting a section deletes its chats | `test_chat_db::test_deleting_a_section_keeps_its_chats` | 1 failed | pass |
| Stop doesn't cancel the server-side LLM call | `test_chat_stream_db::test_disconnect_cancels_the_llm_call` | 1 failed (60 s timeout) | pass |
| quota counted twice | `test_chat_stream_db::test_quota_counted_once_per_question` | 1 failed (a first plant referenced an undefined name, was swallowed by the error handler and passed; replaced by a real double count) | pass |
| a DB call on the event loop (the checkpointer's `aput` calling `put` directly) | `test_chat_stream_db::test_the_event_loop_stays_free_while_an_answer_streams` | 1 failed ("a list request waited 2.02 s") | pass |
| another chat's messages sent to the LLM (thread_id = user id) | `test_chat_stream_db::test_llm_sees_only_this_chats_history` | 1 failed | pass |
