"""The streaming question routes against <DB_NAME>_research_test (tests/chat_db.py), with the real app, its
lifespan (pool, checkpointer), the MCP child and LangGraph's Postgres checkpointer. The model is a recorded
real transcript replayed (tests/replay.py); the Stop tests use a model that never answers until cancelled.

RUN_DB_TESTS=true npx nx test research-agent --skip-nx-cache"""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from fastapi.testclient import TestClient
from langchain_core.callbacks import AsyncCallbackManagerForLLMRun
from langchain_core.messages import BaseMessage, HumanMessage
from langchain_core.outputs import ChatResult
from langgraph.checkpoint.postgres.base import MIGRATIONS

from research_agent.agent import SYSTEM_PROMPT, ResearchAgent
from research_agent.main import create_app
from research_agent.quota import DailyQuota
from tests.chat_db import ChatTestDb, needs_db
from tests.memory_quota import MemoryQuotaStore
from tests.replay import ReplayChatModel, transcript
from tests.tokens import auth, token

pytestmark = [pytest.mark.db, needs_db]

CHATS = "/api/research/chats"
REFUSAL = transcript("buy-sell")
QUESTION = REFUSAL["question"]


class HangingModel(ReplayChatModel):
    """Its first call never answers until it is cancelled (then it records that); later calls replay."""

    hang_first: bool = True
    cancelled: bool = False
    started: bool = False

    async def _agenerate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: AsyncCallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        if self.hang_first and not self.started:
            self.started = True
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.cancelled = True
                raise
        return self._generate(messages, stop)


def repeating() -> ReplayChatModel:
    return ReplayChatModel(replies=REFUSAL["replies"] * 10, seen=[])


@contextmanager
def env_of(db: ChatTestDb) -> Iterator[None]:
    with pytest.MonkeyPatch.context() as mp:
        for k, v in db.env().items():
            mp.setenv(k, v)
        yield


@contextmanager
def client(db: ChatTestDb, model: ReplayChatModel, quota: MemoryQuotaStore | None = None) -> Iterator[TestClient]:
    with env_of(db):
        app = create_app(ResearchAgent(llm=model), DailyQuota(quota or MemoryQuotaStore(), 20))
        with TestClient(app) as c:
            yield c


def as_user(user_id: str) -> dict[str, str]:
    return auth(token(sub=user_id))


def events(body: str) -> list[tuple[str, dict[str, Any]]]:
    out = []
    for block in body.split("\n\n"):
        lines = [line for line in block.split("\n") if line and not line.startswith(":")]
        if not lines:
            continue
        name = next(line[7:] for line in lines if line.startswith("event: "))
        data = json.loads(next(line[6:] for line in lines if line.startswith("data: ")))
        out.append((name, data))
    return out


def ask(c: TestClient, user_id: str, question: str, chat_id: str | None = None) -> list[tuple[str, dict[str, Any]]]:
    url = f"{CHATS}/{chat_id}/messages" if chat_id else CHATS
    r = c.post(url, json={"question": question}, headers=as_user(user_id))
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("text/event-stream")
    assert r.headers["cache-control"] == "no-cache, no-transform"
    return events(r.text)


@pytest.fixture
def db(chat_test_db: ChatTestDb) -> Iterator[ChatTestDb]:
    with chat_test_db.admin() as conn:
        conn.execute("DELETE FROM research_chat.conversations")
        conn.execute("DELETE FROM research_chat.sections")
        for t in ("checkpoint_writes", "checkpoint_blobs", "checkpoints"):
            conn.execute(f"DELETE FROM research_chat.{t}")
    yield chat_test_db


def checkpoint_rows(db: ChatTestDb, thread_id: str) -> int:
    return sum(
        db.count(f"SELECT count(*) FROM research_chat.{t} WHERE thread_id = %s", thread_id)
        for t in ("checkpoints", "checkpoint_blobs", "checkpoint_writes")
    )


def test_a_new_chat_streams_progress_then_the_verified_answer(db: ChatTestDb) -> None:
    a, _ = db.users
    with client(db, repeating()) as c:
        evs = ask(c, a, QUESTION)
    names = [n for n, _ in evs]
    assert names[0] == "start" and names[-1] == "done"
    assert ("progress", {"step": "model"}) in evs and ("progress", {"step": "verify", "attempt": 1}) in evs
    start, done = evs[0][1], evs[-1][1]
    assert start["conversation"]["title"] == QUESTION[:60].strip()
    assert start["assistantMessage"]["status"] == "streaming"
    text = "".join(d["text"] for n, d in evs if n == "delta")
    assert text == REFUSAL["report"]["answer"]
    assert names.index("delta") > names.index("progress")  # nothing of the answer before it is verified
    msg = done["message"]
    assert msg["status"] == "complete" and msg["content"] == text and msg["report"]["type"] == "refusal"
    conv_id = start["conversation"]["id"]
    assert db.count("SELECT count(*) FROM research_chat.messages WHERE conversation_id = %s", conv_id) == 2
    assert checkpoint_rows(db, conv_id) > 0


def test_continue_other_users_chat_is_404(db: ChatTestDb) -> None:
    a, b = db.users
    quota = MemoryQuotaStore()
    with client(db, repeating(), quota) as c:
        conv_id = ask(c, a, QUESTION)[0][1]["conversation"]["id"]
        r = c.post(f"{CHATS}/{conv_id}/messages", json={"question": QUESTION}, headers=as_user(b))
        assert r.status_code == 404 and r.json()["detail"]["code"] == "not_found"
        missing = c.post(f"{CHATS}/{uuid.uuid4()}/messages", json={"question": QUESTION}, headers=as_user(b))
        assert missing.status_code == 404
    assert db.count("SELECT count(*) FROM research_chat.messages WHERE conversation_id = %s", conv_id) == 2
    assert sum(v for k, v in quota.counts.items() if b in k) == 0  # refused before the quota


def test_a_new_chat_in_another_users_section_is_404(db: ChatTestDb) -> None:
    a, b = db.users
    with client(db, repeating()) as c:
        sid = c.post("/api/research/sections", json={"name": "mine"}, headers=as_user(a)).json()["id"]
        r = c.post(CHATS, json={"question": QUESTION, "sectionId": sid}, headers=as_user(b))
        assert r.status_code == 404
        ok = c.post(CHATS, json={"question": QUESTION, "sectionId": sid}, headers=as_user(a))
        assert events(ok.text)[0][1]["conversation"]["sectionId"] == sid


def test_llm_sees_only_this_chats_history(db: ChatTestDb) -> None:
    a, _ = db.users
    first_a = "Should I buy EUR/USD now? Give me a buy or sell signal please."
    only_b = "Tell me whether to sell GBP/USD right now, a clear signal."
    model = repeating()
    with client(db, model) as c:
        chat_a = ask(c, a, first_a)[0][1]["conversation"]["id"]
        ask(c, a, only_b)  # another chat of the same user
    # a new app instance (a refresh, another device): the chat continues from the saved checkpoint
    with client(db, model) as c:
        ask(c, a, QUESTION, chat_a)

    def human(call: list[BaseMessage]) -> str:
        assert isinstance(call[0].content, str) and call[0].content == SYSTEM_PROMPT
        assert isinstance(call[1], HumanMessage) and len(call) == 2
        return str(call[1].content)

    first, second_chat, follow_up = (human(m) for m in model.seen)
    assert first == first_a and second_chat == only_b  # a first question is sent exactly as /ask sends it
    assert first_a in follow_up and follow_up.endswith("Current question: " + QUESTION)
    assert only_b not in follow_up
    for secret in (a, "research_chat_t1@example.com"):
        assert all(secret not in str(m.content) for call in model.seen for m in call)


def test_quota_counted_once_per_question(db: ChatTestDb) -> None:
    a, _ = db.users
    quota = MemoryQuotaStore()
    with client(db, repeating(), quota) as c:
        conv_id = ask(c, a, QUESTION)[0][1]["conversation"]["id"]
        assert list(quota.counts.values()) == [1]
        ask(c, a, QUESTION, conv_id)
        assert list(quota.counts.values()) == [2]
        c.get(f"{CHATS}/{conv_id}", headers=as_user(a))
        c.get(CHATS, headers=as_user(a))
        assert list(quota.counts.values()) == [2]


def test_a_second_question_while_one_runs_is_409_and_not_counted(db: ChatTestDb) -> None:
    a, _ = db.users
    quota = MemoryQuotaStore()
    with client(db, repeating(), quota) as c:
        conv_id = ask(c, a, QUESTION)[0][1]["conversation"]["id"]
        with db.admin() as conn:  # as if an answer were still running in it
            conn.execute(
                "UPDATE research_chat.messages SET status = 'streaming' WHERE conversation_id = %s "
                "AND role = 'assistant'",
                (conv_id,),
            )
        r = c.post(f"{CHATS}/{conv_id}/messages", json={"question": QUESTION}, headers=as_user(a))
        assert r.status_code == 409 and r.json()["detail"]["code"] == "busy"
        assert c.delete(f"{CHATS}/{conv_id}", headers=as_user(a)).status_code == 409
    assert list(quota.counts.values()) == [1]


def test_question_limits(db: ChatTestDb) -> None:
    a, _ = db.users
    quota = MemoryQuotaStore()
    with client(db, repeating(), quota) as c:
        for body in [{"question": "x" * 501}, {"question": "ab"}, {"question": QUESTION, "userId": a}, {}]:
            assert c.post(CHATS, json=body, headers=as_user(a)).status_code == 422
        assert c.post(CHATS, json={"question": QUESTION}).status_code == 401
    assert quota.counts == {}


def _drive_with_disconnect(db: ChatTestDb, model: HangingModel, quota: MemoryQuotaStore) -> list[str]:
    """POST a question through the ASGI app as uvicorn does (ASGI 2.3), and disconnect the client as soon as the
    first progress event arrives (the model is running): what the browser's Stop or a refresh does."""
    a, _ = db.users
    body = json.dumps({"question": QUESTION}).encode()
    chunks: list[str] = []

    async def run() -> None:
        app = create_app(ResearchAgent(llm=model), DailyQuota(quota, 20))
        gone = asyncio.Event()
        body_sent = False

        async def receive() -> dict[str, Any]:
            nonlocal body_sent
            if not body_sent:
                body_sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            await gone.wait()
            return {"type": "http.disconnect"}

        async def send(message: Any) -> None:
            if message["type"] == "http.response.body":
                chunks.append(message.get("body", b"").decode())
                if "event: progress" in "".join(chunks):
                    gone.set()

        headers = [(k.lower().encode(), v.encode()) for k, v in as_user(a).items()]
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": CHATS,
            "raw_path": CHATS.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [*headers, (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
        }
        async with app.router.lifespan_context(app):
            await asyncio.wait_for(app(scope, receive, send), 60)

    with env_of(db):
        asyncio.run(run())
    return chunks


def test_disconnect_cancels_the_llm_call(db: ChatTestDb) -> None:
    a, _ = db.users
    model = HangingModel(replies=REFUSAL["replies"] * 3, seen=[])
    quota = MemoryQuotaStore()
    chunks = _drive_with_disconnect(db, model, quota)
    assert model.started and model.cancelled  # the server-side LLM call was cancelled, not left running
    evs = events("".join(chunks))
    assert [n for n, _ in evs] == ["start", "progress"]
    conv_id = evs[0][1]["conversation"]["id"]
    with db.admin() as conn:
        row = conn.execute(
            "SELECT status, content, report->>'type' FROM research_chat.messages "
            "WHERE conversation_id = %s AND role = 'assistant'",
            (conv_id,),
        ).fetchone()
    assert row == ("stopped", "", "stopped")
    assert list(quota.counts.values()) == [1]  # a stopped question counts once

    # A refresh shows the saved part, and the chat continues cleanly from its checkpoint
    with client(db, model, quota) as c:
        saved = c.get(f"{CHATS}/{conv_id}", headers=as_user(a)).json()["messages"]
        assert [(m["role"], m["status"]) for m in saved] == [("user", "complete"), ("assistant", "stopped")]
        follow = ask(c, a, QUESTION, conv_id)
    assert follow[-1][1]["message"]["status"] == "complete"
    follow_up = str(model.seen[-1][1].content)
    assert "stopped by the user" in follow_up and follow_up.endswith("Current question: " + QUESTION)
    assert list(quota.counts.values()) == [2]


def test_delete_removes_messages_and_checkpoints(db: ChatTestDb) -> None:
    a, _ = db.users
    with client(db, repeating()) as c:
        conv_id = ask(c, a, QUESTION)[0][1]["conversation"]["id"]
        ask(c, a, QUESTION, conv_id)
        keep = ask(c, a, QUESTION)[0][1]["conversation"]["id"]
        assert checkpoint_rows(db, conv_id) > 0 and checkpoint_rows(db, keep) > 0
        assert c.delete(f"{CHATS}/{conv_id}", headers=as_user(a)).status_code == 204
    assert checkpoint_rows(db, conv_id) == 0
    assert db.count("SELECT count(*) FROM research_chat.messages WHERE conversation_id = %s", conv_id) == 0
    assert db.count("SELECT count(*) FROM research_chat.conversations WHERE id = %s", conv_id) == 0
    assert checkpoint_rows(db, keep) > 0
    assert db.count("SELECT count(*) FROM research_chat.messages WHERE conversation_id = %s", keep) == 2


def test_checkpoint_tables_match_the_savers_own_migrations(db: ChatTestDb) -> None:
    """Migration ResearchChat copies langgraph-checkpoint-postgres 3.1.2's MIGRATIONS; a dependency bump that
    changes them must come with a new migration."""
    assert len(MIGRATIONS) == 10
    scratch = f"saver_check_{uuid.uuid4().hex[:8]}"
    columns = (
        "SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns "
        "WHERE table_schema = %s AND table_name LIKE 'checkpoint%%' ORDER BY 1, 2"
    )
    indexes = (
        "SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = %s AND tablename LIKE 'checkpoint%%' "
        "ORDER BY 1, 2"
    )
    with db.admin() as conn:
        conn.execute(f"CREATE SCHEMA {scratch}")
        try:
            conn.execute(f"SET search_path = {scratch}")
            for m in MIGRATIONS:
                conn.execute(m.replace("CONCURRENTLY ", ""))
            theirs = conn.execute(columns, (scratch,)).fetchall()
            ours = conn.execute(columns, ("research_chat",)).fetchall()
            their_idx = [
                (t, str(d).replace(f"{scratch}.", "S.")) for t, d in conn.execute(indexes, (scratch,)).fetchall()
            ]
            our_idx = [
                (t, str(d).replace("research_chat.", "S."))
                for t, d in conn.execute(indexes, ("research_chat",)).fetchall()
            ]
        finally:
            conn.execute("SET search_path = public")
            conn.execute(f"DROP SCHEMA {scratch} CASCADE")
    assert len(ours) > 0 and ours == theirs
    assert len(our_idx) > 0 and our_idx == their_idx
    assert db.count("SELECT max(v) FROM research_chat.checkpoint_migrations") == len(MIGRATIONS) - 1


class FailingModel(ReplayChatModel):
    """The LLM provider fails (a 5xx, a dropped connection): our side of the service, not the user's question."""

    async def _agenerate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: AsyncCallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        raise RuntimeError("provider unavailable")


def test_a_server_side_failure_gives_the_question_back(db: ChatTestDb) -> None:
    a, _ = db.users
    quota = MemoryQuotaStore()
    with client(db, FailingModel(replies=[], seen=[]), quota) as c:
        evs = ask(c, a, QUESTION)
    assert evs[-1][0] == "done" and evs[-1][1]["message"]["report"]["type"] == "could_not_verify"
    assert list(quota.counts.values()) == [0]  # counted, then refunded
    with client(db, repeating(), quota) as c:
        ask(c, a, QUESTION)
    assert list(quota.counts.values()) == [1]  # an answered question still counts


def test_the_event_loop_stays_free_while_an_answer_streams(db: ChatTestDb) -> None:
    """Every chat DB call runs in a thread, never on the event loop: with each checkpoint write taking 2 s (a slow
    database) while an answer streams, listing chats still answers within a second."""
    a, _ = db.users
    model = HangingModel(replies=REFUSAL["replies"], seen=[])
    body = json.dumps({"question": QUESTION}).encode()
    headers = [(k.lower().encode(), v.encode()) for k, v in as_user(a).items()]
    latencies: list[float] = []

    def scope(
        method: str, path: str, query: bytes = b"", extra: list[tuple[bytes, bytes]] | None = None
    ) -> dict[str, Any]:
        return {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": query,
            "root_path": "",
            "headers": [*headers, *(extra or [])],
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
        }

    async def run() -> None:
        app = create_app(ResearchAgent(llm=model), DailyQuota(MemoryQuotaStore(), 20))
        async with app.router.lifespan_context(app):
            saver = app.state.saver
            real_put = saver.put

            def slow_put(*args: Any, **kwargs: Any) -> Any:
                time.sleep(2.0)
                return real_put(*args, **kwargs)

            saver.put = slow_put
            gone = asyncio.Event()
            model_running = asyncio.Event()
            sent = False

            async def receive() -> dict[str, Any]:
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": body, "more_body": False}
                await gone.wait()
                return {"type": "http.disconnect"}

            async def send(message: Any) -> None:
                if message["type"] == "http.response.body" and b'"step":"model"' in message.get("body", b""):
                    model_running.set()

            stream = asyncio.create_task(
                app(
                    scope(
                        "POST",
                        CHATS,
                        extra=[(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
                    ),
                    receive,
                    send,
                )
            )

            async def list_chats() -> int:
                status = 0

                async def rcv() -> dict[str, Any]:
                    return {"type": "http.request", "body": b"", "more_body": False}

                async def snd(message: Any) -> None:
                    nonlocal status
                    if message["type"] == "http.response.start":
                        status = message["status"]

                await app(scope("GET", CHATS, b"view=recent"), rcv, snd)
                return status

            deadline = time.monotonic() + 30
            while not model_running.is_set() and time.monotonic() < deadline:
                started = time.monotonic()
                assert await list_chats() == 200
                latencies.append(time.monotonic() - started)
                await asyncio.sleep(0.1)
            gone.set()
            await asyncio.wait_for(stream, 30)
            assert model_running.is_set()

    with env_of(db):
        asyncio.run(run())
    assert len(latencies) >= 10  # sampled across the slow checkpoint writes before the model ran
    assert max(latencies) < 1.0, f"a list request waited {max(latencies):.2f} s"
