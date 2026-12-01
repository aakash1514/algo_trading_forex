"""Bodies over 16 KiB are refused with 413 before any parsing or quota, announced or chunked."""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi.testclient import TestClient

from research_agent.agent import ResearchAgent
from research_agent.body_limit import MAX_BODY_BYTES, BodyLimitMiddleware
from research_agent.main import create_app
from research_agent.quota import DailyQuota
from tests.memory_quota import MemoryQuotaStore
from tests.replay import replay
from tests.tokens import auth


def test_limit_is_16_kib() -> None:
    assert MAX_BODY_BYTES == 16 * 1024


def test_an_announced_oversized_body_is_413_and_costs_nothing() -> None:
    store = MemoryQuotaStore()
    app = create_app(ResearchAgent(llm=replay("buy-sell")), DailyQuota(store, 20))
    body = b'{"question": "' + b"x" * MAX_BODY_BYTES + b'"}'
    r = TestClient(app).post("/api/research/ask", content=body, headers={**auth(), "Content-Type": "application/json"})
    assert r.status_code == 413
    assert r.json()["detail"]["code"] == "body_too_large"
    assert store.counts == {}


def test_at_the_limit_the_body_reaches_the_app() -> None:
    app = create_app(ResearchAgent(llm=replay("buy-sell")), DailyQuota(MemoryQuotaStore(), 20))
    body = b'{"question": "' + b"x" * (MAX_BODY_BYTES - 20) + b'"}'
    assert len(body) <= MAX_BODY_BYTES
    r = TestClient(app).post("/api/research/ask", content=body, headers={**auth(), "Content-Type": "application/json"})
    assert r.status_code == 422  # parsed: the question is too long, not the body


def _run(messages: list[dict[str, Any]], headers: list[tuple[bytes, bytes]]) -> tuple[list[dict[str, Any]], bool]:
    """Drives the middleware with a chunked body; returns what it sent and whether the app was reached."""
    reached = False

    async def app(scope: Any, receive: Any, send: Any) -> None:
        nonlocal reached
        reached = True
        msg = await receive()
        assert msg["type"] == "http.request" and msg["more_body"] is False
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": str(len(msg["body"])).encode()})

    sent: list[dict[str, Any]] = []
    queue = list(messages)

    async def receive() -> dict[str, Any]:
        return queue.pop(0) if queue else {"type": "http.disconnect"}

    async def send(message: Any) -> None:
        sent.append(message)

    scope = {"type": "http", "method": "POST", "path": "/x", "headers": headers}
    asyncio.run(BodyLimitMiddleware(app)(scope, receive, send))
    return sent, reached


def test_a_chunked_body_without_length_is_cut_at_the_limit() -> None:
    chunk = b"y" * 4096
    over = [{"type": "http.request", "body": chunk, "more_body": True} for _ in range(5)]
    sent, reached = _run(over, [])
    assert not reached
    assert sent[0]["status"] == 413


def test_a_small_chunked_body_is_joined_and_passed_on() -> None:
    parts = [
        {"type": "http.request", "body": b"ab", "more_body": True},
        {"type": "http.request", "body": b"cd", "more_body": False},
    ]
    sent, reached = _run(parts, [])
    assert reached
    assert sent[1]["body"] == b"4"


def test_after_the_body_receive_is_the_servers_again() -> None:
    """The streaming routes need the client's http.disconnect after the body (Stop)."""
    seen: list[str] = []

    async def app(scope: Any, receive: Any, send: Any) -> None:
        seen.append((await receive())["type"])
        seen.append((await receive())["type"])

    queue: list[dict[str, Any]] = [{"type": "http.request", "body": b"{}", "more_body": False}]

    async def receive() -> dict[str, Any]:
        return queue.pop(0) if queue else {"type": "http.disconnect"}

    async def send(message: Any) -> None:
        pass

    asyncio.run(BodyLimitMiddleware(app)({"type": "http", "headers": []}, receive, send))
    assert seen == ["http.request", "http.disconnect"]
