"""What the LLM sees of a chat's earlier turns: bounded, this chat's turns only, and nothing for a first
question (sent exactly as /ask sends it). Also how the verified answer is cut into stream pieces."""

from __future__ import annotations

from research_agent.chat_stream import pieces
from research_agent.context import (
    ANSWER_CHARS,
    RECENT_TURNS,
    SUMMARY_MAX_CHARS,
    TurnRecord,
    roll,
    user_message,
)


def turn(i: int, outcome: str = "answer") -> TurnRecord:
    return {"question": f"question {i} " + "q" * 600, "outcome": outcome, "answer": f"answer {i} " + "a" * 2000}


def test_a_first_question_is_sent_unchanged() -> None:
    assert user_message("What was EUR/USD's 2022 return?", [], "") == "What was EUR/USD's 2022 return?"


def test_roll_keeps_the_recent_turns_and_summarises_older_ones() -> None:
    turns: list[TurnRecord] = []
    summary = ""
    for i in range(30):
        turns, summary = roll([*turns, turn(i)], summary)
        assert len(turns) <= RECENT_TURNS
        assert len(summary) <= SUMMARY_MAX_CHARS
    assert [t["question"].split(" ")[1] for t in turns] == ["26", "27", "28", "29"]
    assert "question 25" in summary and "question 0 " not in summary  # oldest lines dropped first
    assert "a" * 50 not in summary  # older turns keep question and outcome only


def test_the_history_is_bounded_and_ends_with_the_current_question() -> None:
    turns: list[TurnRecord] = []
    summary = ""
    for i in range(30):
        turns, summary = roll([*turns, turn(i, "stopped" if i % 2 else "answer")], summary)
    message = user_message("Current?", turns, summary)
    assert message.endswith("Current question: Current?")
    assert len(message) < 7500  # context.py: at most about 7,500 characters besides the question
    assert "a" * (ANSWER_CHARS + 1) not in message
    assert "stopped by the user" in message


def test_pieces_join_back_exactly() -> None:
    for text in ["", "one", "EUR/USD fell -5.86% in 2022.\n\nSecond  line\twith tabs ", "  leading space"]:
        assert "".join(pieces(text)) == text
    assert pieces("a b c d e f g") == ["a b c", " d e f", " g"]
