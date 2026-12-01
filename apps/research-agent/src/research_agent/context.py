"""What the LLM sees of a chat's earlier turns (plan docs/plans/research-chat.md, D7).

Only this chat's own turns, from its LangGraph thread (thread_id = conversation id): the last RECENT_TURNS
questions with their outcome and answer text, and a rolling summary of the older ones, one line per turn
(question and outcome only), built here without an LLM call (no quota spent, no unverified numbers made up).
Sizes are bounded: at most about 7,500 characters (~1,900 tokens) on top of the system prompt and the
question, far inside the model's context and small next to the free tier's per-minute token budget.

It goes into the user message, never the system prompt, and only when there is history: a chat's first
question is sent exactly as /ask sends it. Never the user id, email or another chat (nothing here can reach
them: the input is the thread's own state). Earlier answers are context only; this turn's claims must cite
this turn's tool calls (the verifier checks them against this turn's calls only)."""

from __future__ import annotations

from typing import TypedDict

RECENT_TURNS = 4
QUESTION_CHARS = 500
ANSWER_CHARS = 800
SUMMARY_LINE_CHARS = 120
SUMMARY_MAX_CHARS = 1200

OUTCOMES = {
    "answer": "answered",
    "refusal": "declined (advice or signals)",
    "not_in_data": "not in ForexEdge's data",
    "could_not_verify": "no verified answer",
    "stopped": "stopped by the user before a verified answer",
    "error": "failed",
}

HISTORY_INTRO = (
    "Earlier in this chat (context only: numbers below were verified for earlier answers, not for this one; "
    "get every number you use again with a tool, and cite this turn's tool calls only)."
)


class TurnRecord(TypedDict):
    question: str
    outcome: str
    answer: str


def _cut(text: str, limit: int) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= limit else flat[: limit - 1].rstrip() + "\u2026"


def roll(turns: list[TurnRecord], summary: str) -> tuple[list[TurnRecord], str]:
    """Keeps the RECENT_TURNS newest turns; older ones become summary lines, and the summary drops its
    oldest lines while it is longer than SUMMARY_MAX_CHARS."""
    older, recent = turns[:-RECENT_TURNS], turns[-RECENT_TURNS:]
    lines = [line for line in summary.split("\n") if line]
    for t in older:
        lines.append(f"- {_cut(t['question'], SUMMARY_LINE_CHARS)} -> {OUTCOMES.get(t['outcome'], 'failed')}")
    while lines and len("\n".join(lines)) > SUMMARY_MAX_CHARS:
        lines.pop(0)
    return list(recent), "\n".join(lines)


def user_message(question: str, turns: list[TurnRecord], summary: str) -> str:
    if not turns and not summary:
        return question
    parts = [HISTORY_INTRO]
    if summary:
        parts.append("Older questions:\n" + summary)
    for t in turns[-RECENT_TURNS:]:
        outcome = OUTCOMES.get(t["outcome"], "failed")
        answer = _cut(t["answer"], ANSWER_CHARS) if t["answer"] else "(no answer text)"
        parts.append(f"Q: {_cut(t['question'], QUESTION_CHARS)}\nA ({outcome}): {answer}")
    parts.append("Current question: " + question)
    return "\n\n".join(parts)
