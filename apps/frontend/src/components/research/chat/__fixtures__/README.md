# Research chat fixtures

Real research-agent response bodies for the chat page's tests, saved byte for byte by
`apps/research-agent/scripts/record_chat_fixtures.py`. Nothing here is written or edited by hand.

The recorder runs the real app in-process (its lifespan, the chat store as the chat login, LangGraph's Postgres
checkpointer, the MCP tools as the read-only research login) against the development database, as research_demo.
The model is a recorded real LLM transcript replayed (`apps/research-agent/tests/fixtures/transcripts`:
eurusd-2022, buy-sell, out-of-range), so the answers are ones the verifier passed when they were recorded and no
LLM quota is spent. `stream-stopped.sse` is a request whose client disconnected after the first progress event
(what Stop does); `chat-stopped.json` is that chat read back afterwards. The chats are deleted at the end.

`manifest.json` lists each file's request, HTTP status, sha256, time and commit (`fixtures.spec.ts` checks the
sha256). No headers and no token are saved.
