"""The chat history's database access, as its own login (RESEARCH_CHAT_DB_USER, member of
forexedge_research_chat_writer only; tools/ops/create-research-chat-db-user.ts).

That login can read and write the research_chat schema (sections, conversations, messages, LangGraph's
checkpoint tables) and nothing else: not the history, not users, and it can't create anything, so the
checkpointer's setup() is never called (migration ResearchChat creates its tables). The MCP tools keep the
read-only research login (db.py); this login's settings are never passed to the MCP child process.

Every connection sets search_path to research_chat only (the checkpointer names its tables without a schema)
and a statement timeout. Connections are autocommit, as LangGraph's PostgresSaver requires; the chat
store opens explicit transactions where it needs one."""

from __future__ import annotations

import os

import psycopg
from psycopg import Connection
from psycopg.conninfo import make_conninfo
from psycopg.rows import DictRow, dict_row
from psycopg_pool import ConnectionPool

from research_agent.config import REPO_ROOT, load_env_file
from research_agent.db import DbSettings

CHAT_SCHEMA = "research_chat"
STATEMENT_TIMEOUT_MS = 10_000
POOL_MAX = 5
OTHER_LOGINS = ("DB_USER", "ML_DB_USER", "RESEARCH_DB_USER", "REPLAY_DB_USER")


def chat_db_settings() -> DbSettings:
    load_env_file(REPO_ROOT / ".env")
    user = os.environ.get("RESEARCH_CHAT_DB_USER")
    password = os.environ.get("RESEARCH_CHAT_DB_PASS")
    if not user or not password:
        raise RuntimeError(
            "RESEARCH_CHAT_DB_USER and RESEARCH_CHAT_DB_PASS must be set (tools/ops/create-research-chat-db-user.ts)"
        )
    if user in {os.environ.get(k) for k in OTHER_LOGINS}:
        raise RuntimeError("RESEARCH_CHAT_DB_USER must be the chat login, not " + ", ".join(OTHER_LOGINS))
    return DbSettings(
        host=os.environ.get("DB_HOST") or "localhost",
        port=int(os.environ["DB_PORT"]),
        dbname=os.environ["DB_NAME"],
        user=user,
        password=password,
    )


def conninfo(s: DbSettings) -> str:
    return make_conninfo(
        host=s.host,
        port=s.port,
        dbname=s.dbname,
        user=s.user,
        password=s.password,
        application_name="research-agent-chat",
        options=f"-c search_path={CHAT_SCHEMA} -c statement_timeout={STATEMENT_TIMEOUT_MS}",
    )


def make_pool(s: DbSettings | None = None, max_size: int = POOL_MAX) -> ConnectionPool[Connection[DictRow]]:
    """Not opened yet: the app opens it at startup without waiting, so a database that is down makes
    /health/ready fail instead of the process. Synchronous on purpose (chat_store.py says why)."""
    return ConnectionPool(
        conninfo(s or chat_db_settings()),
        connection_class=Connection[DictRow],
        min_size=1,
        max_size=max_size,
        kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row},
        open=False,
        name="research-chat",
    )


def check_chat_db() -> None:
    """Readiness: the chat login connects and reads its own schema (/health/ready)."""
    with psycopg.connect(conninfo(chat_db_settings()), connect_timeout=2) as conn:
        conn.execute("SELECT 1 FROM conversations LIMIT 1")
