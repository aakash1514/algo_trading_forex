"""Text rules for what users name: chat titles (1-60) and section names (1-40), counted in Unicode code points
after trimming, as the replay titles. Checked on the server; the frontend shows the same rules but never
decides. A name is shown as plain text, so the rules keep out what plain text still can't show honestly:
control characters (Cc), format characters (Cf: bidi overrides and isolates, zero-width characters, BOM),
surrogates, private-use and unassigned code points, line and paragraph separators, and the Hangul fillers
that render as nothing.

The automatic title is the first question (no LLM call): whitespace runs, control characters and line breaks
become one space, other disallowed characters are dropped, and the first 60 code points are kept."""

from __future__ import annotations

import unicodedata

TITLE_MAX_CHARS = 60
SECTION_NAME_MAX_CHARS = 40
DEFAULT_TITLE = "New chat"

_DISALLOWED_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})
_INVISIBLE = frozenset({"\u115f", "\u1160", "\u3164", "\uffa0"})
_BREAKS = frozenset({"Cc", "Zl", "Zp"})  # in an automatic title these become spaces; other disallowed ones go


class TextRuleError(ValueError):
    """A name that breaks the rules; the message is safe to show to the user."""


def disallowed(ch: str) -> bool:
    return unicodedata.category(ch) in _DISALLOWED_CATEGORIES or ch in _INVISIBLE


def clean_name(raw: str, max_chars: int, what: str) -> str:
    value = raw.strip()
    if not value:
        raise TextRuleError(f"{what} can't be empty")
    if len(value) > max_chars:  # len() counts code points
        raise TextRuleError(f"{what} can be at most {max_chars} characters")
    if any(disallowed(ch) for ch in value):
        raise TextRuleError(f"{what} can't contain control, invisible or text-direction characters")
    return value


def clean_title(raw: str) -> str:
    return clean_name(raw, TITLE_MAX_CHARS, "A title")


def clean_section_name(raw: str) -> str:
    return clean_name(raw, SECTION_NAME_MAX_CHARS, "A section name")


def auto_title(question: str) -> str:
    kept = "".join((" " if unicodedata.category(ch) in _BREAKS else "") if disallowed(ch) else ch for ch in question)
    title = " ".join(kept.split())[:TITLE_MAX_CHARS].strip()
    return clean_title(title) if title else DEFAULT_TITLE
