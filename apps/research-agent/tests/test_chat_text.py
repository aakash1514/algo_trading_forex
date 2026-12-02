"""Chat titles and section names: 1-60 / 1-40 code points after trimming, no control, invisible or
text-direction characters; the automatic title from the first question."""

from __future__ import annotations

import pytest

from research_agent.chat_text import (
    DEFAULT_TITLE,
    SECTION_NAME_MAX_CHARS,
    TITLE_MAX_CHARS,
    TextRuleError,
    auto_title,
    clean_section_name,
    clean_title,
)


def test_limits() -> None:
    assert TITLE_MAX_CHARS == 60
    assert SECTION_NAME_MAX_CHARS == 40


@pytest.mark.parametrize("char", ["x", "\U0001f310", "\u00e9"])
def test_title_counts_code_points_and_trims(char: str) -> None:
    assert clean_title("  " + char * 60 + "  ") == char * 60
    with pytest.raises(TextRuleError, match="at most 60"):
        clean_title(char * 61)


def test_section_name_limit() -> None:
    assert clean_section_name("y" * 40) == "y" * 40
    with pytest.raises(TextRuleError, match="at most 40"):
        clean_section_name("y" * 41)


@pytest.mark.parametrize("raw", ["", "   ", "\t\n"])
def test_empty_names_are_refused(raw: str) -> None:
    with pytest.raises(TextRuleError, match="can't be empty"):
        clean_title(raw)


@pytest.mark.parametrize(
    "bad",
    [
        "\u202e",  # right-to-left override (bidi)
        "\u2066",  # left-to-right isolate
        "\u200b",  # zero-width space
        "\u200d",  # zero-width joiner
        "\ufeff",  # byte order mark
        "\u0000",
        "\u0007",
        "\n",
        "\u2028",  # line separator
        "\u2029",  # paragraph separator
        "\ue000",  # private use
        "\u3164",  # Hangul filler (renders as nothing)
        "\u115f",
    ],
)
def test_control_invisible_and_bidi_characters_are_refused(bad: str) -> None:
    with pytest.raises(TextRuleError, match="control, invisible or text-direction"):
        clean_title(f"EUR{bad}USD")
    with pytest.raises(TextRuleError):
        clean_section_name(f"EUR{bad}USD")


def test_ordinary_text_is_kept_as_is() -> None:
    assert (
        clean_title("EUR/USD 2022: <b>&amp; \"quotes\" 'x' \u2014 ok")
        == "EUR/USD 2022: <b>&amp; \"quotes\" 'x' \u2014 ok"
    )


def test_auto_title_is_the_first_question_cut_to_60() -> None:
    q = "What was EUR/USD's return in 2022 on daily bars, and how did GBP/USD compare over the same period?"
    assert auto_title(q) == q[:60].strip()
    assert len(auto_title(q)) <= 60


def test_auto_title_collapses_lines_and_drops_invisible_characters() -> None:
    assert auto_title("  Gold\n\nhigh\tin 2020?\u202e\u200b ") == "Gold high in 2020?"
    assert auto_title("EUR\u200bUSD") == "EURUSD"


def test_auto_title_of_nothing_visible_is_the_default() -> None:
    assert auto_title("\u200b\u200b\u3164") == DEFAULT_TITLE
