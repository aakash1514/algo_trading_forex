"""FastAPI app for the research agent.

GET  /health/live, /health/ready   public, for the host's probes (research_agent.health)
GET  /api/research/health    public
POST /api/research/ask       JWT  {"question": "..."} -> report.Report, stateless; RESEARCH_DAILY_LIMIT per user per
                                  UTC day (research_agent.quota: 429 past it, 503 without Redis)
     /api/research/chats, /sections, /search   JWT, the chat history (chat_api.py, chat_stream.py)

Every request body is limited to 16 KiB (body_limit.py). The chat history's pool (chat_db.py, its own login)
opens at startup; answers left streaming by a previous process are marked as errors then.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field

from research_agent.agent import ResearchAgent
from research_agent.auth import CurrentUser
from research_agent.body_limit import BodyLimitMiddleware
from research_agent.chat_api import add_error_handlers, chat_router
from research_agent.chat_db import check_chat_db, make_pool
from research_agent.chat_store import ChatStore
from research_agent.chat_stream import ChatTurns, stream_router
from research_agent.checkpointer import ThreadedPostgresSaver
from research_agent.config import get_settings
from research_agent.db import check_db
from research_agent.health import add_health_routes
from research_agent.quota import DailyQuota
from research_agent.report import Report

log = logging.getLogger("research_agent")

API_PREFIX = "/api/research"
# Longest question accepted (Unicode code points, before stripping), to protect the free LLM token quota.
# The frontend checks the same limit (apps/frontend/src/lib/research.ts).
MAX_QUESTION_CHARS = 500


class AskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: str = Field(min_length=3, max_length=MAX_QUESTION_CHARS)


def create_app(
    agent: ResearchAgent | None = None, quota: DailyQuota | None = None, chat_store: ChatStore | None = None
) -> FastAPI:
    research = agent or ResearchAgent()
    questions = quota or DailyQuota.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        if chat_store is not None:  # tests hand in their own (and own its pool)
            app.state.chat_store = chat_store
            yield
            return
        pool = make_pool()
        pool.open(wait=False)
        store = ChatStore(pool)
        app.state.chat_store = store
        app.state.saver = ThreadedPostgresSaver(pool)
        try:
            swept = await asyncio.to_thread(store.sweep_streaming)
            if swept:
                log.warning("marked %d answer(s) left streaming by the previous process as errors", swept)
        except Exception as err:  # the database isn't up yet: /health/ready says so
            log.warning("chat history not reachable at startup: %s", type(err).__name__)
        try:
            yield
        finally:
            await asyncio.to_thread(pool.close)

    app = FastAPI(
        title="ForexEdge research agent",
        docs_url=f"{API_PREFIX}/docs",
        openapi_url=f"{API_PREFIX}/openapi.json",
        lifespan=lifespan,
    )
    app.state.chat_store = chat_store
    app.state.research = research
    app.state.quota = questions
    app.state.chat_turns = ChatTurns()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(get_settings().cors_origins),
        allow_credentials=True,
        allow_methods=["GET", "POST", "PATCH", "DELETE"],
        allow_headers=["Authorization", "Content-Type"],
    )
    app.add_middleware(BodyLimitMiddleware)

    add_health_routes(app, {"db": check_db, "chat_db": check_chat_db})
    add_error_handlers(app)
    app.include_router(chat_router())
    app.include_router(stream_router())

    @app.get(f"{API_PREFIX}/health")
    def health() -> dict[str, Any]:
        return {"status": "ok"}

    @app.post(f"{API_PREFIX}/ask", response_model=Report)
    async def ask(body: AskRequest, user: CurrentUser) -> Report:
        # counted only after the token and the body are valid, and only for the token's own user
        await questions.spend(user.id)
        return await research.ask(body.question.strip(), user.id, user.token)

    return app


def run() -> None:
    import uvicorn

    uvicorn.run(create_app(), host="0.0.0.0", port=get_settings().port)


if __name__ == "__main__":
    run()
