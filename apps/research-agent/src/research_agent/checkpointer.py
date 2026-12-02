"""LangGraph's Postgres checkpointer for the chat threads (thread_id = conversation id).

LangGraph's own PostgresSaver, unchanged, with the async methods the graph calls implemented by running its
synchronous ones in a worker thread: psycopg's async mode can't run on Windows' Proactor event loop, which the
MCP stdio client needs (chat_store.py). On Linux the behaviour is the same.

- Its tables are created by migration ResearchChat; setup() is never called (the chat login can't CREATE).
- The serializer only rebuilds LangGraph's safe types and this service's own state types (strict allowlist):
  a checkpoint row can't make the process import or construct anything else.
- A cancelled answer (Stop) can't cancel a write already running in a thread; drain() waits for those, so
  the turn recorded after a Stop is always the newest checkpoint."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any, TypeVar

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import ChannelVersions, Checkpoint, CheckpointMetadata, CheckpointTuple
from langgraph.checkpoint.postgres import PostgresSaver
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer

T = TypeVar("T")

STATE_TYPES: list[tuple[str, ...]] = [
    ("research_agent.verifier", "CallResult"),
    ("research_agent.report", "SubmitReport"),
    ("research_agent.report", "Claim"),
    ("research_agent.report", "Verification"),
]


def serializer() -> JsonPlusSerializer:
    return JsonPlusSerializer(allowed_msgpack_modules=STATE_TYPES)


class ThreadedPostgresSaver(PostgresSaver):
    def __init__(self, conn: Any) -> None:
        super().__init__(conn, serde=serializer())
        self._in_flight: set[asyncio.Future[Any]] = set()

    async def _thread(self, fn: Callable[..., T], *args: Any, **kwargs: Any) -> T:
        future = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))
        self._in_flight.add(future)
        future.add_done_callback(self._in_flight.discard)
        return await asyncio.shield(future)

    async def drain(self) -> None:
        """Waits for writes still running in threads (e.g. from an answer that was just cancelled)."""
        while self._in_flight:
            await asyncio.gather(*list(self._in_flight), return_exceptions=True)

    async def aget_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
        return await self._thread(self.get_tuple, config)

    async def alist(
        self,
        config: RunnableConfig | None,
        *,
        filter: dict[str, Any] | None = None,
        before: RunnableConfig | None = None,
        limit: int | None = None,
    ) -> AsyncIterator[CheckpointTuple]:
        items = await self._thread(lambda: list(self.list(config, filter=filter, before=before, limit=limit)))
        for item in items:
            yield item

    async def aput(
        self,
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        return await self._thread(self.put, config, checkpoint, metadata, new_versions)

    async def aput_writes(
        self,
        config: RunnableConfig,
        writes: Sequence[tuple[str, Any]],
        task_id: str,
        task_path: str = "",
    ) -> None:
        await self._thread(self.put_writes, config, writes, task_id, task_path)

    async def adelete_thread(self, thread_id: str) -> None:
        await self._thread(self.delete_thread, thread_id)
