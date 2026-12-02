"""Suite-wide guards: no test may build the real chat model (the default suite never calls an LLM;
agent tests replay recorded transcripts), and an app built without an explicit quota counts questions
in memory, never in the dev Redis.

Tokens are minted and verified with a fixed, test-only JWT secret, set before collection (some tests mint
tokens while being collected), so the suite runs the same on a laptop with a .env and in CI with no .env:
load_env_file only fills variables that are unset, so .env's JWT_ACCESS_SECRET is never read. The one
exception is RUN_LIVE_ML=true: those tests call a running ml-service, which checks tokens with the real shared
secret, so they keep it (opt-in, local only). The service itself is unchanged: without JWT_ACCESS_SECRET it
still refuses every token (auth.access_secret)."""

from __future__ import annotations

import os
from collections.abc import Iterator
from typing import Any

import pytest

from research_agent import agent, quota
from tests.chat_db import ChatTestDb, create_chat_test_db
from tests.memory_quota import MemoryQuotaStore

TEST_JWT_ACCESS_SECRET = "test-only-research-agent-jwt-secret-not-used-anywhere-else-0123456789"

_saved: dict[str, str | None] = {}


def pytest_configure(config: pytest.Config) -> None:
    if os.environ.get("RUN_LIVE_ML") == "true":
        return  # a running ml-service checks the real secret
    _saved["JWT_ACCESS_SECRET"] = os.environ.get("JWT_ACCESS_SECRET")
    os.environ["JWT_ACCESS_SECRET"] = TEST_JWT_ACCESS_SECRET


def pytest_unconfigure(config: pytest.Config) -> None:
    if "JWT_ACCESS_SECRET" not in _saved:
        return
    previous = _saved["JWT_ACCESS_SECRET"]
    if previous is None:
        os.environ.pop("JWT_ACCESS_SECRET", None)
    else:
        os.environ["JWT_ACCESS_SECRET"] = previous


@pytest.fixture(autouse=True)
def _no_real_llm(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    def refuse(*_: Any, **__: Any) -> Any:
        raise AssertionError("the test suite must not build the real LLM (replay a recorded transcript instead)")

    monkeypatch.setattr(agent, "llm_from_env", refuse)
    yield


@pytest.fixture(autouse=True)
def _no_real_redis(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    def in_memory(cls: type[quota.DailyQuota]) -> quota.DailyQuota:
        return cls(MemoryQuotaStore(), quota.DEFAULT_DAILY_LIMIT)

    monkeypatch.setattr(quota.DailyQuota, "from_env", classmethod(in_memory))
    yield


@pytest.fixture(scope="session")
def chat_test_db() -> Iterator[ChatTestDb]:
    """<DB_NAME>_research_test with the real migrations and a temporary chat login (tests/chat_db.py)."""
    yield from create_chat_test_db()
