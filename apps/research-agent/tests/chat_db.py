"""The chat history's test database: <DB_NAME>_research_test, dropped, created and migrated with the repo's
real migrations (npm's typeorm CLI, as `npm run migration:run`) once per test session, never the development
database (the name must end in _test). The app under test connects as a temporary login in
forexedge_research_chat_writer, so the tests run with the production grants; checks that need to see
everything connect as the migration user. Two users are inserted (no password works for them).

RUN_DB_TESTS=true npx nx test research-agent --skip-nx-cache"""

from __future__ import annotations

import os
import secrets
import subprocess
import sys
from collections.abc import Iterator
from dataclasses import dataclass, field

import psycopg
import pytest
from psycopg import sql

from research_agent.config import REPO_ROOT, load_env_file

WRITER_ROLE = "forexedge_research_chat_writer"


@dataclass
class ChatTestDb:
    name: str
    host: str
    port: int
    admin_user: str
    admin_password: str = field(repr=False)
    login: str
    password: str = field(repr=False)
    users: tuple[str, str]

    def env(self) -> dict[str, str]:
        """What the app reads (chat_db.chat_db_settings) to connect as the temporary login."""
        return {
            "DB_NAME": self.name,
            "RESEARCH_CHAT_DB_USER": self.login,
            "RESEARCH_CHAT_DB_PASS": self.password,
        }

    def admin(self) -> psycopg.Connection[tuple[object, ...]]:
        return psycopg.connect(
            host=self.host,
            port=self.port,
            dbname=self.name,
            user=self.admin_user,
            password=self.admin_password,
            autocommit=True,
        )

    def count(self, query: str, *params: object) -> int:
        with self.admin() as conn:
            row = conn.execute(query, params).fetchone()
        assert row is not None
        return int(str(row[0]))


def assert_test_database_name(name: str) -> None:
    if not name.endswith("_test"):
        raise RuntimeError(f'Refusing to use database "{name}" for tests: its name must end in "_test"')


def _server(dbname: str) -> psycopg.Connection[tuple[object, ...]]:
    return psycopg.connect(
        host=os.environ.get("DB_HOST") or "localhost",
        port=int(os.environ["DB_PORT"]),
        dbname=dbname,
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASS"],
        autocommit=True,
    )


def _drop(name: str) -> None:
    with _server("postgres") as conn:
        conn.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))


def create_chat_test_db() -> Iterator[ChatTestDb]:
    load_env_file(REPO_ROOT / ".env")
    name = f"{os.environ['DB_NAME']}_research_test"
    assert_test_database_name(name)
    _drop(name)
    with _server("postgres") as conn:
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    npx = "npx.cmd" if sys.platform == "win32" else "npx"
    migrated = subprocess.run(
        [npx, "typeorm-ts-node-commonjs", "-d", "data-source.ts", "migration:run"],
        cwd=REPO_ROOT,
        env={**os.environ, "DB_NAME": name},
        capture_output=True,
        text=True,
        shell=sys.platform == "win32",
        check=False,
    )
    if migrated.returncode != 0:
        _drop(name)
        raise RuntimeError(f"migrations failed on {name}:\n{migrated.stdout[-2000:]}\n{migrated.stderr[-2000:]}")

    login = f"forexedge_research_chat_t{secrets.token_hex(4)}"
    password = secrets.token_urlsafe(18)
    users: list[str] = []
    with _server(name) as conn:
        conn.execute(
            sql.SQL("CREATE ROLE {} LOGIN PASSWORD {} IN ROLE {}").format(
                sql.Identifier(login), sql.Literal(password), sql.Identifier(WRITER_ROLE)
            )
        )
        for i in (1, 2):
            row = conn.execute(
                "INSERT INTO users (email, username, password_hash) VALUES (%s, %s, 'not-a-hash') RETURNING id",
                (f"research_chat_t{i}@example.com", f"research_chat_t{i}"),
            ).fetchone()
            assert row is not None
            users.append(str(row[0]))
    try:
        yield ChatTestDb(
            name=name,
            host=os.environ.get("DB_HOST") or "localhost",
            port=int(os.environ["DB_PORT"]),
            admin_user=os.environ["DB_USER"],
            admin_password=os.environ["DB_PASS"],
            login=login,
            password=password,
            users=(users[0], users[1]),
        )
    finally:
        _drop(name)
        with _server("postgres") as conn:
            conn.execute(sql.SQL("DROP ROLE IF EXISTS {}").format(sql.Identifier(login)))


needs_db = pytest.mark.skipif(
    os.environ.get("RUN_DB_TESTS") != "true", reason="needs RUN_DB_TESTS=true and the dev database server"
)
