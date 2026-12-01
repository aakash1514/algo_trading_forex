"""The chat history's REST routes (the streaming question routes are in chat_stream.py).

Every route needs the access token and acts for its subject only; a chat or section of anyone else is a 404,
exactly like one that doesn't exist. Bodies are exact (extra keys refused); booleans are strict JSON booleans.

GET    /api/research/chats?view=recent|pinned|archived|section&section=<uuid>|none&cursor=
GET    /api/research/chats/{id}                    the chat and its latest messages
GET    /api/research/chats/{id}/messages?before=   older messages
PATCH  /api/research/chats/{id}                    {title?, pinned?, archived?, sectionId? (uuid or null)}
DELETE /api/research/chats/{id}                    with its messages and checkpoints
GET    /api/research/sections
POST   /api/research/sections                      {name}
PATCH  /api/research/sections/{id}                 {name}
DELETE /api/research/sections/{id}                 its chats move to No section
GET    /api/research/search?q=&cursor="""

from __future__ import annotations

from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictStr

from research_agent.auth import CurrentUser
from research_agent.chat_store import (
    MAX_SECTIONS,
    SEARCH_MAX_CHARS,
    BadCursor,
    Busy,
    ChatStore,
    NotFound,
    SectionLimit,
)
from research_agent.chat_text import TextRuleError

API_PREFIX = "/api/research"
CURSOR_MAX = 200


class PatchChat(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: StrictStr | None = Field(default=None, max_length=1000)
    pinned: StrictBool | None = None
    archived: StrictBool | None = None
    sectionId: UUID | None = None  # noqa: N815 - the API's camelCase


class SectionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: StrictStr = Field(max_length=1000)


def _error(status_code: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"detail": {"code": code, "message": message}})


def add_error_handlers(app: FastAPI) -> None:
    async def not_found(_: Request, err: Exception) -> JSONResponse:
        what = err.what if isinstance(err, NotFound) else "item"
        return _error(404, "not_found", f"No such {what}")

    async def busy(_: Request, __: Exception) -> JSONResponse:
        return _error(409, "busy", "An answer is still running in this chat. Stop it or wait for it first.")

    async def section_limit(_: Request, __: Exception) -> JSONResponse:
        return _error(409, "section_limit", f"You can have at most {MAX_SECTIONS} sections.")

    async def bad_cursor(_: Request, __: Exception) -> JSONResponse:
        return _error(400, "bad_cursor", "Invalid cursor")

    async def bad_text(_: Request, err: Exception) -> JSONResponse:
        return _error(422, "invalid_text", str(err))

    app.add_exception_handler(NotFound, not_found)
    app.add_exception_handler(Busy, busy)
    app.add_exception_handler(SectionLimit, section_limit)
    app.add_exception_handler(BadCursor, bad_cursor)
    app.add_exception_handler(TextRuleError, bad_text)


def store_of(request: Request) -> ChatStore:
    store: ChatStore | None = getattr(request.app.state, "chat_store", None)
    if store is None:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail={"code": "chat_unavailable"})
    return store


Cursor = Annotated[str | None, Query(max_length=CURSOR_MAX)]


def chat_router() -> APIRouter:
    r = APIRouter(prefix=API_PREFIX)

    @r.get("/chats")
    def list_chats(
        request: Request,
        user: CurrentUser,
        view: Literal["recent", "pinned", "archived", "section"] = "recent",
        section: Annotated[str | None, Query(max_length=36)] = None,
        cursor: Cursor = None,
    ) -> dict[str, Any]:
        target: UUID | Literal["none"] | None = None
        if view == "section":
            if section == "none":
                target = "none"
            else:
                try:
                    target = UUID(section or "")
                except ValueError as err:
                    raise NotFound("section") from err
        elif section is not None:
            raise HTTPException(422, detail={"code": "invalid_query", "message": "section needs view=section"})
        items, next_cursor = store_of(request).list_conversations(user.id, view, target, cursor)
        return {"items": items, "nextCursor": next_cursor}

    @r.get("/chats/{chat_id}")
    def get_chat(request: Request, user: CurrentUser, chat_id: UUID) -> dict[str, Any]:
        store = store_of(request)
        conversation = store.get_conversation(user.id, chat_id)
        messages, before = store.list_messages(user.id, chat_id, None)
        return {"conversation": conversation, "messages": messages, "nextBefore": before}

    @r.get("/chats/{chat_id}/messages")
    def older_messages(request: Request, user: CurrentUser, chat_id: UUID, before: Cursor = None) -> dict[str, Any]:
        messages, next_before = store_of(request).list_messages(user.id, chat_id, before)
        return {"messages": messages, "nextBefore": next_before}

    @r.patch("/chats/{chat_id}")
    def patch_chat(request: Request, user: CurrentUser, chat_id: UUID, body: PatchChat) -> dict[str, Any]:
        given = body.model_fields_set
        if not given:
            raise HTTPException(422, detail={"code": "invalid_body", "message": "Nothing to change"})
        for name in ("title", "pinned", "archived"):
            if name in given and getattr(body, name) is None:
                raise HTTPException(422, detail={"code": "invalid_body", "message": f"{name} can't be null"})
        changes: dict[str, Any] = {
            name: getattr(body, name) for name in ("title", "pinned", "archived") if name in given
        }
        if "sectionId" in given:
            changes["section_id"] = body.sectionId
        return store_of(request).update_conversation(user.id, chat_id, changes)

    @r.delete("/chats/{chat_id}", status_code=204)
    def delete_chat(request: Request, user: CurrentUser, chat_id: UUID) -> Response:
        store_of(request).delete_conversation(user.id, chat_id)
        return Response(status_code=204)

    @r.get("/sections")
    def list_sections(request: Request, user: CurrentUser) -> dict[str, Any]:
        return {"items": store_of(request).list_sections(user.id)}

    @r.post("/sections", status_code=201)
    def create_section(request: Request, user: CurrentUser, body: SectionBody) -> dict[str, Any]:
        return store_of(request).create_section(user.id, body.name)

    @r.patch("/sections/{section_id}")
    def rename_section(request: Request, user: CurrentUser, section_id: UUID, body: SectionBody) -> dict[str, Any]:
        return store_of(request).rename_section(user.id, section_id, body.name)

    @r.delete("/sections/{section_id}", status_code=204)
    def delete_section(request: Request, user: CurrentUser, section_id: UUID) -> Response:
        store_of(request).delete_section(user.id, section_id)
        return Response(status_code=204)

    @r.get("/search")
    def search(
        request: Request,
        user: CurrentUser,
        q: Annotated[str, Query(min_length=1, max_length=SEARCH_MAX_CHARS)],
        cursor: Cursor = None,
    ) -> dict[str, Any]:
        query = q.strip()
        if not query:
            raise HTTPException(422, detail={"code": "invalid_query", "message": "Type something to search for"})
        items, next_cursor = store_of(request).search(user.id, query, cursor)
        return {"items": items, "nextCursor": next_cursor}

    return r
