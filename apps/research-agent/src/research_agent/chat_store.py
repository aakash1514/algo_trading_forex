"""Every SQL statement of the chat history (schema research_chat, plan docs/plans/research-chat.md).

Ownership: every function takes the verified user id (the token's subject, never a request field) and
scopes the statement by it in SQL. A chat or section that isn't the caller's is simply not found (404,
never 403), whether it exists or not. thread_id in the checkpoint tables is the conversation id; those rows
are only ever touched for a conversation whose ownership was checked in the same transaction.

Synchronous psycopg (a thread pool runs it): psycopg's async mode can't run on Windows' Proactor event loop,
which the MCP stdio client needs for its child process. The routes are plain `def` (FastAPI runs them in its
thread pool) and the streaming code calls the store through asyncio.to_thread.

Paging is keyset on (updated_at DESC, id DESC) for chats and search, (created_at, id) for messages, with an
opaque cursor; Postgres timestamps keep their microseconds through Python's datetime."""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from research_agent.chat_text import auto_title, clean_section_name, clean_title

PAGE_SIZE = 20
MESSAGE_PAGE_SIZE = 50
MAX_SECTIONS = 50
SEARCH_MAX_CHARS = 200
CHECKPOINT_TABLES = ("checkpoint_writes", "checkpoint_blobs", "checkpoints")

ListView = Literal["recent", "pinned", "archived", "section"]
MessageStatus = Literal["streaming", "complete", "stopped", "error"]


class NotFound(Exception):  # noqa: N818 - the HTTP meaning, as in the API
    def __init__(self, what: str) -> None:
        super().__init__(f"No such {what}")
        self.what = what


class Busy(Exception):  # noqa: N818
    """An answer is still running in this chat."""


class SectionLimit(Exception):  # noqa: N818
    pass


class BadCursor(ValueError):  # noqa: N818
    pass


@dataclass(frozen=True)
class Turn:
    conversation: dict[str, Any]
    user_message: dict[str, Any]
    assistant_message: dict[str, Any]
    created: bool


# ── rows -> API shapes (camelCase, as the other ForexEdge REST APIs) ────────────────────────────


def _iso(value: datetime) -> str:
    return value.isoformat()


def conversation_out(r: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "title": r["title"],
        "sectionId": str(r["section_id"]) if r["section_id"] else None,
        "pinned": r["pinned"],
        "archived": r["archived"],
        "createdAt": _iso(r["created_at"]),
        "updatedAt": _iso(r["updated_at"]),
    }


def message_out(r: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "conversationId": str(r["conversation_id"]),
        "role": r["role"],
        "content": r["content"],
        "status": r["status"],
        "report": r["report"],
        "createdAt": _iso(r["created_at"]),
    }


def section_out(r: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(r["id"]), "name": r["name"], "createdAt": _iso(r["created_at"])}


def encode_cursor(at: datetime, row_id: UUID | str) -> str:
    raw = json.dumps({"t": at.isoformat(), "i": str(row_id)}, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        doc = json.loads(raw)
        at = datetime.fromisoformat(doc["t"])
        if at.tzinfo is None:
            raise ValueError("naive time")
        return at, UUID(doc["i"])
    except (ValueError, KeyError, TypeError) as err:
        raise BadCursor("Invalid cursor") from err


def _page(rows: list[dict[str, Any]], size: int, key: str) -> tuple[list[dict[str, Any]], str | None]:
    if len(rows) <= size:
        return rows, None
    last = rows[size - 1]
    return rows[:size], encode_cursor(last[key], last["id"])


CONVERSATION_COLUMNS = "c.id, c.title, c.section_id, c.pinned, c.archived, c.created_at, c.updated_at"


ChatPool = ConnectionPool[Connection[DictRow]]


class ChatStore:
    def __init__(self, pool: ChatPool) -> None:
        self.pool = pool

    # ── conversations ────────────────────────────────────────────────────────────────────────────

    def _owned_conversation(self, conn: Connection[DictRow], user_id: str, conv_id: UUID, lock: bool) -> dict[str, Any]:
        cur = conn.execute(
            f"SELECT {CONVERSATION_COLUMNS} FROM conversations c WHERE c.id = %s AND c.user_id = %s"
            + (" FOR UPDATE" if lock else ""),
            (conv_id, user_id),
        )
        row = cur.fetchone()
        if row is None:
            raise NotFound("chat")
        return dict(row)

    def _owned_section(self, conn: Connection[DictRow], user_id: str, section_id: UUID) -> None:
        cur = conn.execute("SELECT 1 FROM sections WHERE id = %s AND user_id = %s", (section_id, user_id))
        if cur.fetchone() is None:
            raise NotFound("section")

    def list_conversations(
        self, user_id: str, view: ListView, section: UUID | Literal["none"] | None, cursor: str | None
    ) -> tuple[list[dict[str, Any]], str | None]:
        where = ["c.user_id = %s"]
        params: list[Any] = [user_id]
        with self.pool.connection() as conn:
            if view == "recent":
                where.append("NOT c.archived AND NOT c.pinned")
            elif view == "pinned":
                where.append("NOT c.archived AND c.pinned")
            elif view == "archived":
                where.append("c.archived")
            else:  # a section's chats (archived ones are under Archived only)
                where.append("NOT c.archived")
                if section == "none":
                    where.append("c.section_id IS NULL")
                elif isinstance(section, UUID):
                    self._owned_section(conn, user_id, section)
                    where.append("c.section_id = %s")
                    params.append(section)
                else:
                    raise NotFound("section")
            if cursor:
                at, last_id = decode_cursor(cursor)
                where.append("(c.updated_at, c.id) < (%s, %s)")
                params += [at, last_id]
            cur = conn.execute(
                f"SELECT {CONVERSATION_COLUMNS} FROM conversations c WHERE {' AND '.join(where)} "
                f"ORDER BY c.updated_at DESC, c.id DESC LIMIT {PAGE_SIZE + 1}",
                params,
            )
            rows = [dict(r) for r in cur.fetchall()]
        items, next_cursor = _page(rows, PAGE_SIZE, "updated_at")
        return [conversation_out(r) for r in items], next_cursor

    def get_conversation(self, user_id: str, conv_id: UUID) -> dict[str, Any]:
        with self.pool.connection() as conn:
            return conversation_out(self._owned_conversation(conn, user_id, conv_id, lock=False))

    def list_messages(
        self, user_id: str, conv_id: UUID, before: str | None, size: int = MESSAGE_PAGE_SIZE
    ) -> tuple[list[dict[str, Any]], str | None]:
        """The newest `size` messages before the cursor, returned oldest first; the cursor points further back."""
        with self.pool.connection() as conn:
            self._owned_conversation(conn, user_id, conv_id, lock=False)
            params: list[Any] = [conv_id]
            older = ""
            if before:
                at, last_id = decode_cursor(before)
                older = " AND (m.created_at, m.id) < (%s, %s)"
                params += [at, last_id]
            cur = conn.execute(
                "SELECT m.* FROM messages m WHERE m.conversation_id = %s"
                + older
                + f" ORDER BY m.created_at DESC, m.id DESC LIMIT {size + 1}",
                params,
            )
            rows = [dict(r) for r in cur.fetchall()]
        page, next_cursor = _page(rows, size, "created_at")
        return [message_out(r) for r in reversed(page)], next_cursor

    def update_conversation(self, user_id: str, conv_id: UUID, changes: dict[str, Any]) -> dict[str, Any]:
        """changes: any of title, pinned, archived, section_id (None = No section). updated_at doesn't move:
        it orders the list by the last question."""
        sets: list[str] = []
        params: list[Any] = []
        if "title" in changes:
            sets.append("title = %s")
            params.append(clean_title(changes["title"]))
        for flag in ("pinned", "archived"):
            if flag in changes:
                sets.append(f"{flag} = %s")
                params.append(bool(changes[flag]))
        with self.pool.connection() as conn, conn.transaction():
            self._owned_conversation(conn, user_id, conv_id, lock=True)
            if "section_id" in changes:
                section_id = changes["section_id"]
                if section_id is not None:
                    self._owned_section(conn, user_id, section_id)
                sets.append("section_id = %s")
                params.append(section_id)
            if not sets:
                raise ValueError("nothing to change")
            cur = conn.execute(
                f"UPDATE conversations c SET {', '.join(sets)} WHERE c.id = %s AND c.user_id = %s "
                f"RETURNING {CONVERSATION_COLUMNS}",
                [*params, conv_id, user_id],
            )
            row = cur.fetchone()
            if row is None:
                raise NotFound("chat")
            return conversation_out(dict(row))

    def delete_conversation(self, user_id: str, conv_id: UUID) -> None:
        """The chat, its messages and its LangGraph checkpoints, in one transaction."""
        with self.pool.connection() as conn, conn.transaction():
            self._owned_conversation(conn, user_id, conv_id, lock=True)
            cur = conn.execute(
                "SELECT 1 FROM messages WHERE conversation_id = %s AND status = 'streaming' LIMIT 1", (conv_id,)
            )
            if cur.fetchone() is not None:
                raise Busy
            thread_id = str(conv_id)
            for table in CHECKPOINT_TABLES:
                conn.execute(f"DELETE FROM {table} WHERE thread_id = %s", (thread_id,))
            conn.execute("DELETE FROM messages WHERE conversation_id = %s", (conv_id,))
            conn.execute("DELETE FROM conversations WHERE id = %s AND user_id = %s", (conv_id, user_id))

    # ── sections ─────────────────────────────────────────────────────────────────────────────────

    def list_sections(self, user_id: str) -> list[dict[str, Any]]:
        with self.pool.connection() as conn:
            cur = conn.execute(
                "SELECT id, name, created_at FROM sections WHERE user_id = %s ORDER BY created_at, id", (user_id,)
            )
            return [section_out(dict(r)) for r in cur.fetchall()]

    def create_section(self, user_id: str, name: str) -> dict[str, Any]:
        clean = clean_section_name(name)
        with self.pool.connection() as conn, conn.transaction():
            # one creator at a time per user, so two concurrent requests can't pass the limit together
            conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended('research_chat.sections:' || %s, 0))", (user_id,)
            )
            cur = conn.execute("SELECT count(*)::int AS n FROM sections WHERE user_id = %s", (user_id,))
            row = cur.fetchone()
            if row is not None and row["n"] >= MAX_SECTIONS:
                raise SectionLimit
            cur = conn.execute(
                "INSERT INTO sections (user_id, name) VALUES (%s, %s) RETURNING id, name, created_at", (user_id, clean)
            )
            created = cur.fetchone()
            assert created is not None
            return section_out(dict(created))

    def rename_section(self, user_id: str, section_id: UUID, name: str) -> dict[str, Any]:
        clean = clean_section_name(name)
        with self.pool.connection() as conn:
            cur = conn.execute(
                "UPDATE sections SET name = %s, updated_at = now() WHERE id = %s AND user_id = %s "
                "RETURNING id, name, created_at",
                (clean, section_id, user_id),
            )
            row = cur.fetchone()
            if row is None:
                raise NotFound("section")
            return section_out(dict(row))

    def delete_section(self, user_id: str, section_id: UUID) -> None:
        """Its chats move to No section (the FK's ON DELETE SET NULL (section_id)); no chat is deleted."""
        with self.pool.connection() as conn:
            cur = conn.execute("DELETE FROM sections WHERE id = %s AND user_id = %s", (section_id, user_id))
            if cur.rowcount != 1:
                raise NotFound("section")

    # ── search ───────────────────────────────────────────────────────────────────────────────────

    def search(self, user_id: str, query: str, cursor: str | None) -> tuple[list[dict[str, Any]], str | None]:
        """Full text over titles and message text, the caller's chats only (archived included, labelled by
        their `archived` flag), one row per chat with a short plain-text snippet, ordered like the list."""
        params: dict[str, Any] = {"q": query, "user": user_id}
        after = ""
        if cursor:
            at, last_id = decode_cursor(cursor)
            after = "AND (c.updated_at, c.id) < (%(at)s, %(id)s)"
            params |= {"at": at, "id": last_id}
        sql = f"""
            WITH q AS (SELECT websearch_to_tsquery('english', %(q)s) AS q)
            SELECT {CONVERSATION_COLUMNS},
                   hit.id AS message_id,
                   COALESCE(hit.snippet, c.title) AS snippet
            FROM q, conversations c
            LEFT JOIN LATERAL (
                SELECT m.id,
                       ts_headline('english', m.content, q.q,
                                   'MaxWords=18, MinWords=6, MaxFragments=1, StartSel="", StopSel=""') AS snippet
                FROM messages m
                WHERE m.conversation_id = c.id AND to_tsvector('english', m.content) @@ q.q
                ORDER BY m.created_at DESC, m.id DESC
                LIMIT 1
            ) hit ON true
            WHERE c.user_id = %(user)s
              AND (to_tsvector('english', c.title) @@ q.q OR hit.id IS NOT NULL)
              {after}
            ORDER BY c.updated_at DESC, c.id DESC
            LIMIT {PAGE_SIZE + 1}
        """
        with self.pool.connection() as conn:
            cur = conn.execute(sql, params)
            rows = [dict(r) for r in cur.fetchall()]
        items, next_cursor = _page(rows, PAGE_SIZE, "updated_at")
        return [
            {
                "conversation": conversation_out(r),
                "snippet": r["snippet"],
                "matchedIn": "message" if r["message_id"] else "title",
                "messageId": str(r["message_id"]) if r["message_id"] else None,
            }
            for r in items
        ], next_cursor

    # ── turns (the streaming question) ───────────────────────────────────────────────────────────

    def check_can_ask(self, user_id: str, conv_id: UUID | None, section_id: UUID | None) -> None:
        """Before the quota is spent: the chat (or the new chat's section) is the caller's, and no answer is
        still running in it. start_turn checks the same again under the row lock."""
        with self.pool.connection() as conn:
            if conv_id is not None:
                self._owned_conversation(conn, user_id, conv_id, lock=False)
                cur = conn.execute(
                    "SELECT 1 FROM messages WHERE conversation_id = %s AND status = 'streaming' LIMIT 1", (conv_id,)
                )
                if cur.fetchone() is not None:
                    raise Busy
            elif section_id is not None:
                self._owned_section(conn, user_id, section_id)

    def start_turn(self, user_id: str, conv_id: UUID | None, question: str, section_id: UUID | None = None) -> Turn:
        """One transaction: the chat (created from the first question, or locked and checked for an answer
        still running), the question row and the answer's row (status streaming); the chat moves to the top."""
        with self.pool.connection() as conn, conn.transaction():
            if conv_id is None:
                if section_id is not None:
                    self._owned_section(conn, user_id, section_id)
                cur = conn.execute(
                    "INSERT INTO conversations AS c (user_id, title, section_id) VALUES (%s, %s, %s) "
                    f"RETURNING {CONVERSATION_COLUMNS}",
                    (user_id, auto_title(question), section_id),
                )
                row = cur.fetchone()
                assert row is not None
                conversation, created = dict(row), True
            else:
                self._owned_conversation(conn, user_id, conv_id, lock=True)
                cur = conn.execute(
                    "SELECT 1 FROM messages WHERE conversation_id = %s AND status = 'streaming' LIMIT 1", (conv_id,)
                )
                if cur.fetchone() is not None:
                    raise Busy
                cur = conn.execute(
                    f"UPDATE conversations c SET updated_at = now() WHERE c.id = %s AND c.user_id = %s "
                    f"RETURNING {CONVERSATION_COLUMNS}",
                    (conv_id, user_id),
                )
                row = cur.fetchone()
                assert row is not None
                conversation, created = dict(row), False
            # clock_timestamp(), not now(): both rows are in one transaction and must sort question first
            cur = conn.execute(
                "INSERT INTO messages (conversation_id, role, content, status, created_at, updated_at) "
                "VALUES (%s, 'user', %s, 'complete', clock_timestamp(), clock_timestamp()) RETURNING *",
                (conversation["id"], question),
            )
            user_row = cur.fetchone()
            cur = conn.execute(
                "INSERT INTO messages (conversation_id, role, content, status, created_at, updated_at) "
                "VALUES (%s, 'assistant', '', 'streaming', clock_timestamp(), clock_timestamp()) RETURNING *",
                (conversation["id"],),
            )
            assistant_row = cur.fetchone()
            assert user_row is not None and assistant_row is not None
            return Turn(
                conversation_out(conversation), message_out(dict(user_row)), message_out(dict(assistant_row)), created
            )

    def finish_turn(
        self, message_id: UUID | str, status: MessageStatus, content: str, report: dict[str, Any] | None
    ) -> dict[str, Any]:
        """The answer's final row. Only a row still streaming changes (a finished answer is never rewritten)."""
        with self.pool.connection() as conn:
            cur = conn.execute(
                "UPDATE messages SET status = %s, content = %s, report = %s, updated_at = clock_timestamp() "
                "WHERE id = %s AND role = 'assistant' AND status = 'streaming' RETURNING *",
                (status, content, Jsonb(report) if report is not None else None, message_id),
            )
            row = cur.fetchone()
            if row is None:
                raise NotFound("message")
            return message_out(dict(row))

    def sweep_streaming(self) -> int:
        """At startup: an answer left streaming by a crash or restart can't finish any more (one instance)."""
        with self.pool.connection() as conn:
            cur = conn.execute(
                "UPDATE messages SET status = 'error', updated_at = clock_timestamp() WHERE status = 'streaming'"
            )
            return cur.rowcount
