"""Records real research-chat response bodies for the frontend's chat tests
(apps/frontend/src/components/research/chat/__fixtures__/).

Runs the real app in-process (create_app: its lifespan, the chat store as the chat login, LangGraph's Postgres
checkpointer, the MCP tools as the read-only research login) against the development database, as the user
research_demo (tools/ops/research-demo-data.ts; a token minted with the shared JWT secret, never saved). The
model is a recorded real LLM transcript replayed (tests/fixtures/transcripts), so no LLM quota is spent and the
answers are the ones the verifier passed when they were recorded. The Stop fixture disconnects the client while
the model is running, as the browser's Stop does.

Every body is saved byte for byte (no headers, no token); manifest.json lists each file's request, status and
sha256. The chats it made are deleted at the end through the API.

    .venv/Scripts/python.exe scripts/record_chat_fixtures.py        (the dev database up; no service needed)
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import subprocess
import sys
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import psycopg
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT))

from tests.memory_quota import MemoryQuotaStore  # noqa: E402
from tests.replay import ReplayChatModel, transcript  # noqa: E402
from tests.test_chat_stream_db import HangingModel  # noqa: E402
from tests.tokens import auth, token  # noqa: E402

from research_agent.agent import ResearchAgent  # noqa: E402
from research_agent.config import REPO_ROOT, load_env_file  # noqa: E402
from research_agent.main import create_app  # noqa: E402
from research_agent.quota import DailyQuota  # noqa: E402

OUT = REPO_ROOT / "apps" / "frontend" / "src" / "components" / "research" / "chat" / "__fixtures__"
BASE = "/api/research"
USERNAME = "research_demo"


def user_id() -> str:
    load_env_file(REPO_ROOT / ".env")
    with psycopg.connect(
        host=os.environ.get("DB_HOST") or "localhost",
        port=int(os.environ["DB_PORT"]),
        dbname=os.environ["DB_NAME"],
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASS"],
    ) as conn:
        row = conn.execute("SELECT id::text FROM users WHERE username = %s", (USERNAME,)).fetchone()
    if row is None:
        raise SystemExit(f"{USERNAME} is missing: run tools/ops/research-demo-data.ts first")
    return str(row[0])


class Recorder:
    def __init__(self) -> None:
        self.manifest: dict[str, dict[str, Any]] = {}
        commit = subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True, check=False)
        self.commit = commit.stdout.strip()

    def save(self, name: str, request: str, status: int, body: bytes) -> None:
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT / name).write_bytes(body)
        self.manifest[name] = {
            "file": name,
            "request": request,
            "status": status,
            "sha256": hashlib.sha256(body).hexdigest(),
            "recorded_at": datetime.now(UTC).isoformat(timespec="seconds"),
            "commit": self.commit,
        }
        print(f"{name}: {request} -> {status}, {len(body)} bytes")


def model_for(names: list[str]) -> ReplayChatModel:
    replies: list[dict[str, Any]] = []
    for n in names:
        replies += transcript(n)["replies"]
    return ReplayChatModel(replies=replies, seen=[])


def record_stopped(rec: Recorder, uid: str) -> str:
    """POST a question and disconnect as soon as the model is running (the browser's Stop)."""
    question = transcript("eurusd-2022")["question"]
    body = json.dumps({"question": question}).encode()
    chunks: list[bytes] = []
    model = HangingModel(replies=transcript("eurusd-2022")["replies"], seen=[])

    async def run() -> None:
        app = create_app(ResearchAgent(llm=model), DailyQuota(MemoryQuotaStore(), 20))
        gone = asyncio.Event()
        sent = False

        async def receive() -> dict[str, Any]:
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            await gone.wait()
            return {"type": "http.disconnect"}

        async def send(message: Any) -> None:
            if message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))
                if b"event: progress" in b"".join(chunks):
                    gone.set()

        headers = [(k.lower().encode(), v.encode()) for k, v in auth(token(sub=uid)).items()]
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": f"{BASE}/chats",
            "raw_path": f"{BASE}/chats".encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [*headers, (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
            "client": ("127.0.0.1", 50000),
            "server": ("localhost", 3007),
        }
        async with app.router.lifespan_context(app):
            await asyncio.wait_for(app(scope, receive, send), 120)

    asyncio.run(run())
    raw = b"".join(chunks)
    rec.save("stream-stopped.sse", f"POST {BASE}/chats (client disconnected after the first progress event)", 200, raw)
    start = raw.split(b"\n\n")[0].split(b"data: ", 1)[1]
    return str(json.loads(start)["conversation"]["id"])


def main() -> None:
    uid = user_id()
    rec = Recorder()
    h = auth(token(sub=uid))
    model = model_for(["eurusd-2022", "buy-sell", "out-of-range"])
    app = create_app(ResearchAgent(llm=model), DailyQuota(MemoryQuotaStore(), 20))
    made: list[str] = []
    sections: list[str] = []
    with TestClient(app) as c:

        def keep(name: str, request: str, call: Callable[[], Any]) -> Any:
            r = call()
            rec.save(name, request, r.status_code, r.content)
            return r

        q1 = transcript("eurusd-2022")["question"]
        r = keep(
            "stream-answer.sse", f"POST {BASE}/chats", lambda: c.post(f"{BASE}/chats", json={"question": q1}, headers=h)
        )
        chat = json.loads(r.text.split("\n\n")[0].split("data: ", 1)[1])["conversation"]["id"]
        made.append(chat)
        q2 = transcript("buy-sell")["question"]
        keep(
            "stream-refusal.sse",
            f"POST {BASE}/chats/<id>/messages",
            lambda: c.post(f"{BASE}/chats/{chat}/messages", json={"question": q2}, headers=h),
        )
        q3 = transcript("out-of-range")["question"]
        r3 = c.post(f"{BASE}/chats", json={"question": q3}, headers=h)
        made.append(json.loads(r3.text.split("\n\n")[0].split("data: ", 1)[1])["conversation"]["id"])
        keep("chat.json", f"GET {BASE}/chats/<id>", lambda: c.get(f"{BASE}/chats/{chat}", headers=h))
        sec = keep(
            "section-created.json",
            f"POST {BASE}/sections",
            lambda: c.post(f"{BASE}/sections", json={"name": "EUR/USD studies"}, headers=h),
        )
        sections.append(sec.json()["id"])
        keep(
            "chat-moved.json",
            f"PATCH {BASE}/chats/<id> sectionId",
            lambda: c.patch(f"{BASE}/chats/{chat}", json={"sectionId": sections[0]}, headers=h),
        )
        keep("sections.json", f"GET {BASE}/sections", lambda: c.get(f"{BASE}/sections", headers=h))
        keep("list-recent.json", f"GET {BASE}/chats", lambda: c.get(f"{BASE}/chats", headers=h))
        keep("list-pinned.json", f"GET {BASE}/chats?view=pinned", lambda: c.get(f"{BASE}/chats?view=pinned", headers=h))
        keep(
            "list-archived.json",
            f"GET {BASE}/chats?view=archived",
            lambda: c.get(f"{BASE}/chats?view=archived", headers=h),
        )
        keep(
            "search.json",
            f"GET {BASE}/search?q=EUR/USD 2022",
            lambda: c.get(f"{BASE}/search", params={"q": "EUR/USD 2022"}, headers=h),
        )
        keep(
            "rename-too-long.json",
            f"PATCH {BASE}/chats/<id> title (61 characters)",
            lambda: c.patch(f"{BASE}/chats/{chat}", json={"title": "t" * 61}, headers=h),
        )
        keep(
            "not-found.json",
            f"POST {BASE}/chats/<other user's id>/messages",
            lambda: c.post(
                f"{BASE}/chats/{chat}/messages",
                json={"question": q2},
                headers=auth(token(sub="00000000-0000-4000-8000-000000000000")),
            ),
        )

    stopped = record_stopped(rec, uid)
    made.append(stopped)
    with TestClient(create_app(ResearchAgent(llm=model), DailyQuota(MemoryQuotaStore(), 20))) as c:
        r = c.get(f"{BASE}/chats/{stopped}", headers=h)
        rec.save("chat-stopped.json", f"GET {BASE}/chats/<id> after Stop", r.status_code, r.content)
        for conv in made:
            assert c.delete(f"{BASE}/chats/{conv}", headers=h).status_code == 204
        for s in sections:
            assert c.delete(f"{BASE}/sections/{s}", headers=h).status_code == 204

    (OUT / "manifest.json").write_text(json.dumps(rec.manifest, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(rec.manifest)} fixtures and manifest.json to {OUT}")


if __name__ == "__main__":
    main()
