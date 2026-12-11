"""Text rules used to join dictated windows."""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence

PRESERVED_WORDS: frozenset[str] = frozenset(
    {
        "Claude",
        "Codex",
        "Gemini",
        "GitHub",
        "ATHENA",
        "Athena",
        "React",
        "Electron",
        "Python",
        "TypeScript",
        "Windows",
        "Linux",
        "FastAPI",
    }
)

_WORD_CHARS = r"[^\W_]"


def apply_corrections(text: str, corrections: Sequence[tuple[str, str]]) -> str:
    """Replace whole words, ignoring case, applying the pairs in order."""
    for heard, replacement in corrections:
        if not heard:
            continue
        pattern = re.compile(
            rf"(?<!{_WORD_CHARS})" + re.escape(heard) + rf"(?!{_WORD_CHARS})",
            re.IGNORECASE,
        )
        text = pattern.sub(lambda _m, r=replacement: r, text)
    return text


def end_at_forced_cut(text: str) -> str:
    """Drop one trailing period that is not part of an ellipsis."""
    if text.endswith(".") and not text.endswith("..") and not text.endswith("…"):
        return text[:-1]
    return text


def start_after_forced_cut(text: str, preserved: Iterable[str] = ()) -> str:
    """Lowercase the first letter unless the first word must keep its case."""
    if not text:
        return text
    match = re.match(rf"({_WORD_CHARS}+)", text)
    if match is None:
        return text
    word = match.group(1)
    if len(word) >= 2 and word.isupper():
        return text
    if word in PRESERVED_WORDS or word in set(preserved):
        return text
    return text[0].lower() + text[1:]
