"""The streaming question routes of the chat history (plan docs/plans/research-chat.md, section 3).

POST /api/research/chats                   {question, sectionId?}  a new chat from its first question
POST /api/research/chats/{id}/messages     {question}              the next question of a chat

Both answer with Server-Sent Events (text/event-stream), read by the browser with fetch + ReadableStream (the
access token goes in the Authorization header, which EventSource can't send):

  start     {conversation, userMessage, assistantMessage}   the rows already saved (answer: streaming)
  progress  {step: model | tool | verify, tool?, attempt?}  live, while the model and the tools run
  delta     {text}                                          the verified answer text, piece by piece
  done      {message}                                       the answer's final row

Before `start` the response is ordinary JSON: 401, 404 (not the caller's chat), 409 (an answer is still running
in it), 422, 429 (daily limit), 503 (quota or chat store down).

Verified text only (D1): the model answers through the submit_report tool call, and nothing it writes is shown
before the verifier passes, so the answer streams once verified; progress events show the work until then.

Stop: the answer runs in its own task. When the client aborts the request (Stop) or goes away (refresh, closed
tab), Starlette cancels the response (uvicorn's ASGI 2.3 http.disconnect), and the response's `finally` cancels
that task: the cancellation reaches the awaited LLM call and closes the MCP child. The row is then saved as
`stopped` with what was already verified and the tool calls made so far (D2), in a block shielded from the
cancellation, and the turn is recorded in the chat's thread.

Quota (D5): one count per question, after the token, the body and the chat's ownership are checked and before
the agent starts; the verifier's retry doesn't count again. A Stop, the wall-clock budget and a failed
verification keep the count (tokens were spent on the user's question). A failure of the service itself is given
back (refund): an error in the turn, the LLM provider or a tool failing (the agent's `error: ...` stop reason), or
the question's rows failing to save. Checking,
counting and saving the question run under a per-chat lock, so a double submit can't count twice."""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any
from uuid import UUID

import anyio
from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StrictStr

from research_agent.agent import ResearchAgent, RunStats, Thread, _log, _ranges
from research_agent.auth import CurrentUser, User
from research_agent.chat_api import API_PREFIX, store_of
from research_agent.chat_store import ChatStore, Turn
from research_agent.domain import DISCLAIMER
from research_agent.quota import DailyQuota
from research_agent.report import Report
from research_agent.verifier import CallResult

log = logging.getLogger("research_agent")

# Same limits as /ask (main.MAX_QUESTION_CHARS; the frontend's lib/research.ts)
MIN_QUESTION_CHARS = 3
MAX_QUESTION_CHARS = 500
PING_S = 15.0
SHOWN = ("answer", "refusal", "not_in_data")
SSE_HEADERS = {
    # no-transform: no proxy may compress or rewrite the stream; X-Accel-Buffering: nginx-style proxies
    # pass it unbuffered. Caddy flushes text/event-stream at once (tools/caddy-sse-check).
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
}


class AskInChat(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: StrictStr = Field(min_length=MIN_QUESTION_CHARS, max_length=MAX_QUESTION_CHARS)


class AskNewChat(AskInChat):
    sectionId: UUID | None = None  # noqa: N815 - the API's camelCase


def sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'), ensure_ascii=False)}\n\n"


def pieces(text: str, words: int = 3) -> list[str]:
    """The verified answer in small pieces (a few words each, whitespace kept), joined back exactly."""
    tokens = re.findall(r"\s*\S+", text)
    out = ["".join(tokens[i : i + words]) for i in range(0, len(tokens), words)]
    rest = text[len("".join(out)) :]
    if rest:
        out.append(rest)
    return out


def stopped_report(calls: list[CallResult]) -> dict[str, Any]:
    """What a stopped answer keeps besides its verified text: the tool calls made so far, as /ask logs them."""
    return {
        "type": "stopped",
        "tool_calls": [c.model_dump() for c in _log(calls, 600)],
        "data_ranges": [r.model_dump() for r in _ranges(calls)],
        "disclaimer": DISCLAIMER,
    }


class ChatTurns:
    """The answers running in this process (one instance only, like the per-chat locks)."""

    def __init__(self) -> None:
        self._locks: dict[str, asyncio.Lock] = {}

    def lock(self, key: str) -> asyncio.Lock:
        # one small lock per user and chat, kept for the process's life
        return self._locks.setdefault(key, asyncio.Lock())


async def _run_turn(
    agent: ResearchAgent,
    store: ChatStore,
    thread: Thread,
    user: User,
    question: str,
    turn: Turn,
    queue: asyncio.Queue[str | None],
    refund: Callable[[], Awaitable[None]],
) -> None:
    message_id = turn.assistant_message["id"]
    stats = RunStats()
    delivered: list[str] = []
    seen: list[CallResult] = []

    def progress(event: dict[str, Any]) -> None:
        queue.put_nowait(sse("progress", event))

    try:
        report: Report = await agent.ask(
            question, user.id, user.token, stats=stats, thread=thread, progress=progress, seen=seen
        )
        if stats.stop_reason.startswith("error"):
            await refund()  # the LLM provider or a tool failed: not the user's doing
        verified = report.type in SHOWN and report.verification.ok
        text = report.answer if verified else ""
        for piece in pieces(text):
            delivered.append(piece)
            queue.put_nowait(sse("delta", {"text": piece}))
            await asyncio.sleep(0)  # each piece is its own write
        final = await asyncio.to_thread(store.finish_turn, message_id, "complete", text, report.model_dump())
        await agent.remember_turn(thread, question, report.type, text)
        queue.put_nowait(sse("done", {"message": final}))
    except asyncio.CancelledError:
        # Stop or the client went away: save what was verified so far, shielded from this cancellation
        with anyio.CancelScope(shield=True):
            text = "".join(delivered)
            try:
                await asyncio.to_thread(store.finish_turn, message_id, "stopped", text, stopped_report(seen))
                await agent.remember_turn(thread, question, "stopped", text)
            except Exception as err:
                log.warning("could not save a stopped answer: %s", type(err).__name__)
        raise
    except Exception as err:
        log.warning("chat answer failed: %s", type(err).__name__)
        await refund()
        try:
            final = await asyncio.to_thread(store.finish_turn, message_id, "error", "", None)
            await agent.remember_turn(thread, question, "error", "")
            queue.put_nowait(sse("done", {"message": final}))
        except Exception as inner:
            log.warning("could not save a failed answer: %s", type(inner).__name__)
    finally:
        queue.put_nowait(None)


async def _stream(task: asyncio.Task[None], queue: asyncio.Queue[str | None]) -> AsyncIterator[str]:
    try:
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), PING_S)
            except TimeoutError:
                yield ": ping\n\n"  # keeps proxies from closing an idle stream while tools run
                continue
            if item is None:
                return
            yield item
    finally:
        if not task.done():
            task.cancel()
        with anyio.CancelScope(shield=True):
            await asyncio.gather(task, return_exceptions=True)


async def _ask(
    request: Request, user: User, conv_id: UUID | None, question: str, section_id: UUID | None
) -> StreamingResponse:
    store = store_of(request)
    turns: ChatTurns = request.app.state.chat_turns
    quota: DailyQuota = request.app.state.quota
    agent: ResearchAgent = request.app.state.research
    async with turns.lock(f"{user.id}:{conv_id or 'new'}"):
        # 404 (not the caller's chat or section) and 409 (an answer still running) cost nothing
        await asyncio.to_thread(store.check_can_ask, user.id, conv_id, section_id)
        key = quota.key(user.id)
        await quota.spend(user.id, key)  # counted once, before anything runs (429 / 503 stop here)
        try:
            turn = await asyncio.to_thread(store.start_turn, user.id, conv_id, question, section_id)
        except Exception:
            await quota.refund(key)  # the question was never saved
            raise

    async def refund() -> None:
        await quota.refund(key)

    thread = Thread(request.app.state.saver, turn.conversation["id"])
    queue: asyncio.Queue[str | None] = asyncio.Queue()
    queue.put_nowait(
        sse(
            "start",
            {
                "conversation": turn.conversation,
                "userMessage": turn.user_message,
                "assistantMessage": turn.assistant_message,
            },
        )
    )
    task = asyncio.create_task(_run_turn(agent, store, thread, user, question, turn, queue, refund))
    return StreamingResponse(_stream(task, queue), media_type="text/event-stream", headers=SSE_HEADERS)


def stream_router() -> APIRouter:
    r = APIRouter(prefix=API_PREFIX)

    @r.post("/chats")
    async def new_chat(request: Request, user: CurrentUser, body: AskNewChat) -> StreamingResponse:
        return await _ask(request, user, None, body.question.strip(), body.sectionId)

    @r.post("/chats/{chat_id}/messages")
    async def next_question(request: Request, user: CurrentUser, chat_id: UUID, body: AskInChat) -> StreamingResponse:
        return await _ask(request, user, chat_id, body.question.strip(), None)

    return r
