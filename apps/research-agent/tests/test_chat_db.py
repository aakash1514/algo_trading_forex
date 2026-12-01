"""The chat history's REST routes against <DB_NAME>_research_test (tests/chat_db.py), as the temporary chat login
with the production grants: owner scoping on every route, the text rules on the server, sections, paging and
search. Questions and answers are written through the store's own turn functions (chat_stream.py's path);
the streaming itself is tested in test_chat_stream*.py.

RUN_DB_TESTS=true npx nx test research-agent --skip-nx-cache"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from fastapi.testclient import TestClient

from research_agent.agent import ResearchAgent
from research_agent.chat_db import chat_db_settings, make_pool
from research_agent.chat_store import MAX_SECTIONS, ChatStore
from research_agent.main import create_app
from research_agent.quota import DailyQuota
from tests.chat_db import ChatTestDb, needs_db
from tests.memory_quota import MemoryQuotaStore
from tests.replay import replay
from tests.tokens import auth, token

pytestmark = [pytest.mark.db, needs_db]

CHATS = "/api/research/chats"
SECTIONS = "/api/research/sections"
SEARCH = "/api/research/search"


@contextmanager
def env_of(db: ChatTestDb) -> Iterator[None]:
    with pytest.MonkeyPatch.context() as mp:
        for k, v in db.env().items():
            mp.setenv(k, v)
        yield


@contextmanager
def client(db: ChatTestDb) -> Iterator[TestClient]:
    with env_of(db):
        app = create_app(ResearchAgent(llm=replay("buy-sell")), DailyQuota(MemoryQuotaStore(), 20))
        with TestClient(app) as c:
            yield c


def as_user(user_id: str) -> dict[str, str]:
    return auth(token(sub=user_id))


def seed(
    db: ChatTestDb, user_id: str, question: str, answer: str, conv_id: str | None = None, section: str | None = None
) -> dict[str, Any]:
    """A question and its finished answer, through ChatStore.start_turn / finish_turn."""
    with env_of(db):
        pool = make_pool(chat_db_settings(), max_size=1)
    pool.open(wait=True)
    try:
        store = ChatStore(pool)
        turn = store.start_turn(
            user_id, uuid.UUID(conv_id) if conv_id else None, question, uuid.UUID(section) if section else None
        )
        store.finish_turn(turn.assistant_message["id"], "complete", answer, {"type": "refusal"})
        return turn.conversation
    finally:
        pool.close()


@pytest.fixture
def db(chat_test_db: ChatTestDb) -> Iterator[ChatTestDb]:
    with chat_test_db.admin() as conn:
        conn.execute("DELETE FROM research_chat.conversations")
        conn.execute("DELETE FROM research_chat.sections")
    yield chat_test_db


def test_the_app_connects_as_the_chat_login_with_only_its_schema(db: ChatTestDb) -> None:
    with client(db) as c:
        assert c.get("/health/live").status_code == 200
    with env_of(db):
        s = chat_db_settings()
    assert s.user == db.login and s.dbname.endswith("_test")


def test_other_users_chat_is_404(db: ChatTestDb) -> None:
    a, b = db.users
    conv = seed(db, a, "Should I buy EUR/USD now?", "I can't give trading advice.")
    with client(db) as c:
        assert c.get(f"{CHATS}/{conv['id']}", headers=as_user(a)).status_code == 200
        for method, path, body in [
            ("GET", f"{CHATS}/{conv['id']}", None),
            ("GET", f"{CHATS}/{conv['id']}/messages", None),
            ("PATCH", f"{CHATS}/{conv['id']}", {"title": "mine now"}),
            ("PATCH", f"{CHATS}/{conv['id']}", {"pinned": True}),
            ("DELETE", f"{CHATS}/{conv['id']}", None),
        ]:
            r = c.request(method, path, json=body, headers=as_user(b))
            assert r.status_code == 404, (method, path)
            assert r.json()["detail"]["code"] == "not_found"
        missing = c.get(f"{CHATS}/{uuid.uuid4()}", headers=as_user(b))
        assert (
            missing.status_code == 404 and missing.json() == c.get(f"{CHATS}/{conv['id']}", headers=as_user(b)).json()
        )
    assert db.count("SELECT count(*) FROM research_chat.conversations WHERE title = 'mine now'") == 0
    assert db.count("SELECT count(*) FROM research_chat.messages") == 2


def test_list_is_owner_scoped(db: ChatTestDb) -> None:
    a, b = db.users
    seed(db, a, "EUR/USD return 2022?", "answer a")
    seed(db, b, "GBP/USD return 2022?", "answer b")
    with client(db) as c:
        mine = c.get(CHATS, headers=as_user(a)).json()["items"]
        theirs = c.get(CHATS, headers=as_user(b)).json()["items"]
    assert [x["title"] for x in mine] == ["EUR/USD return 2022?"]
    assert [x["title"] for x in theirs] == ["GBP/USD return 2022?"]


def test_requests_without_a_valid_token_are_401(db: ChatTestDb) -> None:
    with client(db) as c:
        for path in [CHATS, SECTIONS, f"{SEARCH}?q=eur"]:
            assert c.get(path).status_code == 401
            assert c.get(path, headers={"Authorization": "Bearer not-a-jwt"}).status_code == 401


def test_rename_validates_on_the_server(db: ChatTestDb) -> None:
    a, _ = db.users
    conv = seed(db, a, "Gold high 2020?", "x")
    with client(db) as c:
        url, h = f"{CHATS}/{conv['id']}", as_user(a)
        assert c.patch(url, json={"title": "  " + "t" * 60 + " "}, headers=h).json()["title"] == "t" * 60
        for bad in ["t" * 61, "", "   ", "a\u202eb", "a\nb", "a\u200bb"]:
            r = c.patch(url, json={"title": bad}, headers=h)
            assert r.status_code == 422, bad
        assert c.patch(url, json={"title": None}, headers=h).status_code == 422
        assert c.patch(url, json={"pinned": "yes"}, headers=h).status_code == 422
        assert c.patch(url, json={"owner": "x"}, headers=h).status_code == 422
        assert c.patch(url, json={}, headers=h).status_code == 422
    assert db.count("SELECT count(*) FROM research_chat.conversations WHERE title = %s", "t" * 60) == 1


def test_rename_pin_archive_keep_the_list_order(db: ChatTestDb) -> None:
    a, _ = db.users
    first = seed(db, a, "first question", "x")
    second = seed(db, a, "second question", "x")
    with client(db) as c:
        h = as_user(a)
        c.patch(f"{CHATS}/{first['id']}", json={"title": "renamed"}, headers=h)
        assert [x["id"] for x in c.get(CHATS, headers=h).json()["items"]] == [second["id"], first["id"]]
        c.patch(f"{CHATS}/{second['id']}", json={"pinned": True}, headers=h)
        assert [x["id"] for x in c.get(CHATS, headers=h).json()["items"]] == [first["id"]]
        assert [x["id"] for x in c.get(f"{CHATS}?view=pinned", headers=h).json()["items"]] == [second["id"]]
        c.patch(f"{CHATS}/{second['id']}", json={"archived": True}, headers=h)
        assert c.get(f"{CHATS}?view=pinned", headers=h).json()["items"] == []
        archived = c.get(f"{CHATS}?view=archived", headers=h).json()["items"]
        assert [(x["id"], x["archived"], x["pinned"]) for x in archived] == [(second["id"], True, True)]
        c.patch(f"{CHATS}/{second['id']}", json={"archived": False, "pinned": False}, headers=h)
        assert [x["id"] for x in c.get(CHATS, headers=h).json()["items"]] == [second["id"], first["id"]]


def test_paging_is_keyset_20_a_page(db: ChatTestDb) -> None:
    a, _ = db.users
    made = [seed(db, a, f"question number {i}", "x")["id"] for i in range(23)]
    with client(db) as c:
        h = as_user(a)
        page1 = c.get(CHATS, headers=h).json()
        assert len(page1["items"]) == 20 and page1["nextCursor"]
        page2 = c.get(f"{CHATS}?cursor={page1['nextCursor']}", headers=h).json()
        assert len(page2["items"]) == 3 and page2["nextCursor"] is None
        assert [x["id"] for x in page1["items"] + page2["items"]] == list(reversed(made))
        assert c.get(f"{CHATS}?cursor=garbage", headers=h).status_code == 400


def test_messages_come_back_in_order_with_the_question_first(db: ChatTestDb) -> None:
    a, _ = db.users
    conv = seed(db, a, "q1", "a1")
    seed(db, a, "q2", "a2", conv_id=conv["id"])
    with client(db) as c:
        body = c.get(f"{CHATS}/{conv['id']}", headers=as_user(a)).json()
    assert [(m["role"], m["content"], m["status"]) for m in body["messages"]] == [
        ("user", "q1", "complete"),
        ("assistant", "a1", "complete"),
        ("user", "q2", "complete"),
        ("assistant", "a2", "complete"),
    ]
    assert body["nextBefore"] is None


def test_sections_create_rename_move_and_scope(db: ChatTestDb) -> None:
    a, b = db.users
    conv = seed(db, a, "EUR/USD 2015", "x")
    with client(db) as c:
        ha, hb = as_user(a), as_user(b)
        sec = c.post(SECTIONS, json={"name": "  Majors  "}, headers=ha)
        assert sec.status_code == 201 and sec.json()["name"] == "Majors"
        sid = sec.json()["id"]
        assert c.patch(f"{SECTIONS}/{sid}", json={"name": "Major pairs"}, headers=ha).json()["name"] == "Major pairs"
        assert c.patch(f"{SECTIONS}/{sid}", json={"name": "n" * 41}, headers=ha).status_code == 422
        assert c.patch(f"{SECTIONS}/{sid}", json={"name": "a\u2066b"}, headers=ha).status_code == 422
        # another user can't see, rename, delete, list or use it
        assert c.get(SECTIONS, headers=hb).json()["items"] == []
        assert c.patch(f"{SECTIONS}/{sid}", json={"name": "theirs"}, headers=hb).status_code == 404
        assert c.delete(f"{SECTIONS}/{sid}", headers=hb).status_code == 404
        assert c.get(f"{CHATS}?view=section&section={sid}", headers=hb).status_code == 404
        theirs = seed(db, b, "their chat", "x")
        assert c.patch(f"{CHATS}/{theirs['id']}", json={"sectionId": sid}, headers=hb).status_code == 404
        # move in, list the section, move to No section
        moved = c.patch(f"{CHATS}/{conv['id']}", json={"sectionId": sid}, headers=ha).json()
        assert moved["sectionId"] == sid
        in_section = c.get(f"{CHATS}?view=section&section={sid}", headers=ha).json()["items"]
        assert [x["id"] for x in in_section] == [conv["id"]]
        assert c.get(f"{CHATS}?view=section&section=none", headers=ha).json()["items"] == []
        assert c.patch(f"{CHATS}/{conv['id']}", json={"sectionId": None}, headers=ha).json()["sectionId"] is None
        none = c.get(f"{CHATS}?view=section&section=none", headers=ha).json()["items"]
        assert [x["id"] for x in none] == [conv["id"]]


def test_deleting_a_section_keeps_its_chats(db: ChatTestDb) -> None:
    a, _ = db.users
    with client(db) as c:
        h = as_user(a)
        sid = c.post(SECTIONS, json={"name": "Gold"}, headers=h).json()["id"]
        conv = seed(db, a, "XAU/USD high 2020?", "x", section=sid)
        assert conv["sectionId"] == sid
        assert c.delete(f"{SECTIONS}/{sid}", headers=h).status_code == 204
        after = c.get(f"{CHATS}/{conv['id']}", headers=h)
        assert after.status_code == 200 and after.json()["conversation"]["sectionId"] is None
        assert len(after.json()["messages"]) == 2
    assert db.count("SELECT count(*) FROM research_chat.conversations WHERE id = %s", conv["id"]) == 1
    assert db.count("SELECT count(*) FROM research_chat.sections") == 0


def test_at_most_50_sections_per_user(db: ChatTestDb) -> None:
    a, b = db.users
    with client(db) as c:
        h = as_user(a)
        for i in range(MAX_SECTIONS):
            assert c.post(SECTIONS, json={"name": f"s{i}"}, headers=h).status_code == 201
        over = c.post(SECTIONS, json={"name": "one more"}, headers=h)
        assert over.status_code == 409 and over.json()["detail"]["code"] == "section_limit"
        assert c.post(SECTIONS, json={"name": "other user"}, headers=as_user(b)).status_code == 201
    assert db.count("SELECT count(*) FROM research_chat.sections WHERE user_id = %s", a) == MAX_SECTIONS


def test_search_finds_titles_and_messages_with_a_snippet(db: ChatTestDb) -> None:
    a, _ = db.users
    gold = seed(db, a, "Gold in 2020", "XAU/USD reached its yearly high in August according to the daily bars.")
    euro = seed(db, a, "Euro question", "EUR/USD fell in 2022.")
    with client(db) as c:
        h = as_user(a)
        c.patch(f"{CHATS}/{gold['id']}", json={"archived": True}, headers=h)
        hits = c.get(f"{SEARCH}?q=yearly high", headers=h).json()
        assert [(x["conversation"]["id"], x["matchedIn"], x["conversation"]["archived"]) for x in hits["items"]] == [
            (gold["id"], "message", True)
        ]
        assert "yearly high" in hits["items"][0]["snippet"]
        by_title = c.get(f"{SEARCH}?q=euro", headers=h).json()["items"]
        assert [x["conversation"]["id"] for x in by_title] == [euro["id"]]
        assert c.get(f"{SEARCH}?q=   ", headers=h).status_code == 422
        assert c.get(f"{SEARCH}?q=" + "x" * 201, headers=h).status_code == 422


def test_search_is_owner_scoped(db: ChatTestDb) -> None:
    a, b = db.users
    seed(db, a, "My private note", "Sterling volatility notes for alpha.")
    with client(db) as c:
        assert c.get(f"{SEARCH}?q=sterling", headers=as_user(b)).json()["items"] == []
        assert c.get(f"{SEARCH}?q=private", headers=as_user(b)).json()["items"] == []
        assert len(c.get(f"{SEARCH}?q=sterling", headers=as_user(a)).json()["items"]) == 1


def test_delete_removes_the_chat_and_its_messages(db: ChatTestDb) -> None:
    a, _ = db.users
    conv = seed(db, a, "to delete", "x")
    keep = seed(db, a, "to keep", "y")
    with client(db) as c:
        assert c.delete(f"{CHATS}/{conv['id']}", headers=as_user(a)).status_code == 204
        assert c.get(f"{CHATS}/{conv['id']}", headers=as_user(a)).status_code == 404
    assert db.count("SELECT count(*) FROM research_chat.messages WHERE conversation_id = %s", conv["id"]) == 0
    assert db.count("SELECT count(*) FROM research_chat.messages WHERE conversation_id = %s", keep["id"]) == 2


def test_unknown_section_view_and_bad_ids(db: ChatTestDb) -> None:
    a, _ = db.users
    with client(db) as c:
        h = as_user(a)
        assert c.get(f"{CHATS}?view=section&section={uuid.uuid4()}", headers=h).status_code == 404
        assert c.get(f"{CHATS}?view=section&section=nope", headers=h).status_code == 404
        assert c.get(f"{CHATS}?section=none", headers=h).status_code == 422
        assert c.get(f"{CHATS}/not-a-uuid", headers=h).status_code == 422
        assert c.get(f"{CHATS}?view=everything", headers=h).status_code == 422
