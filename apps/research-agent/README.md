# research-agent

Python FastAPI service (port 3007, prefix `/api/research`) that answers English questions
about ForexEdge's own data (roadmap step 5): the 2010-2022 Dukascopy history for EUR/USD,
GBP/USD, USD/JPY and XAU/USD, the caller's completed backtest runs, and the step-4
walk-forward model evaluation. Every number in an answer must come from a read-only tool
result.

```sh
npx nx setup research-agent        # venv (Python 3.12) + hash-checked install of both lock files
npx nx lint research-agent         # ruff check + ruff format --check
npx nx typecheck research-agent    # mypy --strict
npx nx test research-agent         # pytest (RUN_DB_TESTS=true adds the database tests)
npx nx serve research-agent        # uvicorn on :3007
```

## Chat history

Chats like ChatGPT/Claude (plan and decisions: `docs/plans/research-chat.md`): conversations, messages and sections per
user in schema `research_chat`, LangGraph's Postgres checkpointer with thread_id = the conversation id, and answers
streamed as Server-Sent Events with Stop. Routes (all JWT, owner-scoped, another user's chat or section is a 404):

| Route | What |
|---|---|
| `GET /chats?view=recent\|pinned\|archived\|section&section=<id>\|none&cursor=` | 20 a page, keyset on (updated_at, id) |
| `POST /chats` `{question, sectionId?}` | SSE: a new chat from its first question (auto title, no LLM call) |
| `POST /chats/{id}/messages` `{question}` | SSE: the next question |
| `GET /chats/{id}`, `GET /chats/{id}/messages?before=` | the chat and its latest 50 messages, older ones |
| `PATCH /chats/{id}` `{title?, pinned?, archived?, sectionId?}` | title 1-60 code points, checked on the server |
| `DELETE /chats/{id}` | messages and checkpoints in one transaction |
| `GET/POST /sections`, `PATCH/DELETE /sections/{id}` | names 1-40, at most 50; deleting one keeps its chats |
| `GET /search?q=&cursor=` | full text over titles and messages, archived chats included and labelled |

SSE events: `start`, `progress`, `delta` (the verified answer only), `done`. Stop (the client aborting, or going
away) cancels the LLM call; the answer is saved `stopped`. One quota count per question (a Stop counts; a failure of the
service itself is given back). Bodies
are capped at 16 KiB, questions at 500 code points.

```sh
npx ts-node --transpile-only tools/ops/create-research-chat-db-user.ts   # RESEARCH_CHAT_DB_USER/_PASS (bootstrap step)
RUN_DB_TESTS=true npx nx test research-agent --skip-nx-cache   # chat suites in <DB_NAME>_research_test
.venv/Scripts/python.exe scripts/record_chat_fixtures.py       # the chat page's fixtures (no LLM quota)
npm run sse:caddy-check                                        # SSE through the production Caddy (from the repo root)
```

## Recreate research demo data

Two permanent dev users (`research_demo`, `research_demo_2`, role TRADER) own real backtest runs made
through the real API, each checked against the SQL reproduction (reports in
`docs/validation/research-demo-backtests.md` and `research-demo-2-backtests.md`). Passwords:
`RESEARCH_DEMO_PASS` and `RESEARCH_DEMO_2_PASS` in `.env`. Re-running skips a user that already has runs.

```sh
npx nx run-many -t build -p auth-service ws-gateway
node dist/apps/auth-service/main.js &       # MinIO, Redis, Kafka and TimescaleDB up (infra/docker-compose.yml)
node dist/apps/ws-gateway/main.js &
npx ts-node --transpile-only tools/ops/research-demo-data.ts
```

## Dependencies

Exact pins in `requirements.in` / `requirements-dev.in`, locked with the sha256 of every file.
The policy is ml-service's: no release younger than 14 days, and every package's ownership
must be provable. To change a pin:

```sh
.venv/Scripts/python.exe -m piptools compile --strip-extras --no-emit-index-url -o requirements.lock requirements.in
.venv/Scripts/python.exe scripts/add_hashes.py requirements.lock          # sha256 of every file from PyPI
.venv/Scripts/python.exe -m piptools compile --strip-extras --no-emit-index-url -o requirements-dev.lock requirements-dev.in
.venv/Scripts/python.exe scripts/add_hashes.py requirements-dev.lock
```

Held back on purpose (see the comments in `requirements.in`):

- **mcp 1.30.0, not 2.x:** mcp 2.x requires httpx2, whose PyPI files carry no provenance, so
  its ownership can't be proven (rejected in step 4 too); langchain-mcp-adapters 0.3.2 also
  requires mcp<2.
- **langsmith 0.11.2:** langchain-core requires langsmith, and langsmith requires httpx2 from
  0.12.0. Tracing is never enabled (no LangSmith in this project).
- **groq 0.37.1:** langchain-groq 1.1.3 requires groq<1.0.0.

Ownership:

| Package(s) | Evidence |
|---|---|
| mcp, langsmith, pydantic, anyio, starlette, uvicorn, ... | PyPI provenance attestation from the project's own GitHub repository |
| langchain, langchain-core, langchain-protocol, langgraph, langgraph-prebuilt, langgraph-checkpoint, langgraph-sdk, langchain-groq | PyPI owner account `langchain`, project URLs pointing at the langchain-ai repositories (no attestations) |
| groq | PyPI owner account `groq`, project URL github.com/groq/groq-python |
| langchain-mcp-adapters 0.3.2 | No attestation and no source URL on PyPI, so the wheel was compared with the source (below) |
| redis 8.1.0 | No attestation on PyPI for any redis release (checked 8.1.0 back to 5.2.1), so the wheel was compared with the source (below) |
| langgraph-checkpoint-postgres 3.1.2, psycopg-pool 3.3.3 | No attestation on PyPI, so each wheel was compared with its source tag (below) |

**langchain-mcp-adapters 0.3.2, wheel vs source (2026-10-12):** the wheel
`langchain_mcp_adapters-0.3.2-py3-none-any.whl` (sha256 `094e6b3096dbcc408417d5722f6915f164772e50c502ae3d8989405bf12c3c84`,
the hash in `requirements.lock`) was unpacked and compared byte for byte (`diff -r`, checkout with
`core.autocrlf=false`) with tag `langchain-mcp-adapters==0.3.2` of github.com/langchain-ai/langchain-mcp-adapters
(commit `cc0f2843fd5becf2cdb641c910533c3747c3b1ef`): all 10 files of the `langchain_mcp_adapters/` package
are identical, and so is `LICENSE`. The wheel's `RECORD` hashes match its 14 files. The rest is packaging
metadata (`METADATA`, `WHEEL`, `RECORD`, empty `entry_points.txt`; name, version and requirements as in the
tag's `pyproject.toml`).

**redis 8.1.0, wheel vs source (2026-11-10, step 7, the research quota):** the wheel
`redis-8.1.0-py3-none-any.whl` (sha256 `a4fe1aac3d3b3cc791d4b3d5931c5a956045dc951ee74d1c913ee3ac4d2ee9fb`, equal to
PyPI's digest and to the hash in `requirements.lock`) was compared byte for byte with tag `v8.1.0` of
github.com/redis/redis-py (lightweight tag, commit `e013126df18e476fbb8b8215f040f39bd3242683`, the archive GitHub
serves for the tag): all 121 files of the `redis/` package are identical, none is missing on either side. The wheel's
`RECORD` hashes match its other 124 files. The rest is packaging metadata (`METADATA`, `WHEEL`, `LICENSE`, `RECORD`;
no entry points). On Python 3.12 it has no required dependencies (async-timeout only below 3.11.3).

**langgraph-checkpoint-postgres 3.1.2 and psycopg-pool 3.3.3, wheels vs source (2026-12-02, the chat history):**
the wheels `langgraph_checkpoint_postgres-3.1.2-py3-none-any.whl` (sha256
`6a7e38ef16985b54e356cba7bdaf447943aae33d5aaf290026c593bb6b4a6264`) and `psycopg_pool-3.3.3-py3-none-any.whl`
(sha256 `9b9cd6a4fcec47a410f7e82d408540e7f77b478509e91b44c1a5457a13e5ff37`), both equal to PyPI's digests and to
the hashes in `requirements.lock`, were unpacked and compared byte for byte (`diff -r`) with the archives GitHub
serves for tag `checkpointpostgres==3.1.2` of github.com/langchain-ai/langgraph (commit
`fde3068970679184b68d3d068a92c83c966a4888`, `libs/checkpoint-postgres/langgraph`: all 11 files identical) and tag
`pool-3.3.3` of github.com/psycopg/psycopg (commit `ab5646af17be1e90fb9b8a6a86ae17cfd2d10a22`,
`psycopg_pool/psycopg_pool`: all 16 files identical). The rest is packaging metadata. 3.1.2 is the newest
checkpoint-postgres that accepts the locked langgraph-checkpoint 4.2.0 (3.1.3+ need 4.3), so nothing else moved.

The lock is Windows-specific for now: mcp pulls in `pywin32` (Windows only), and the Nx targets call
`.venv\Scripts\python.exe`. A Linux image comes with deployment (roadmap step 7).
