"""One dictation session: final windows plus a faster provisional layer.

add_audio() only buffers. step() transcribes every final window that is ready
(beam search, no prompt) and then, at most once per call and only after
PROVISIONAL_EVERY_S of new audio, refreshes the provisional layer: the audio not
yet final, cut into short chunks and transcribed fast with the text already
written as prompt. A chunk closes at a pause, or at a refresh once it is
SHORT_CHUNK_MAX_S long, over all the audio absorbed so far. Each closed chunk
is transcribed once and the open chunk again on every refresh, so steady
speech costs one fast call per refresh and no word ever drops out. Cutting
a final window empties the provisional layer, so it never repeats final words.
A step that cuts windows computes their finals first and then refreshes the
provisional layer in the same step, whatever the refresh timer says, so the
grey text follows a quick final. If a finish is waiting or a slow final
already used half a refresh interval, return the finals alone. The next
step refreshes with the newest audio, even when no new audio came in.
step() runs the VAD only when a window or a provisional refresh can follow,
and after each VAD drops the silence before the first speech (keeping
PAUSE_S + SPEECH_PAD_S), so the buffer stays small while nobody speaks.
finish() cuts what is left and ends with "finished", without provisional text.

Events: {"type": "provisional", "text"} carries the whole provisional tail,
{"type": "final", "text"} only the new final text, then {"type": "finished"}.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from time import monotonic
from typing import Protocol

import numpy as np

from backend.voice.text import apply_corrections, end_at_forced_cut, start_after_forced_cut
from backend.voice.windows import (
    PAUSE_S,
    SAMPLE_RATE,
    Window,
    leading_silence,
    next_window,
    window_possible,
)

PROVISIONAL_EVERY_S = 2.5
SHORT_CHUNK_MAX_S = 8.0
PROMPT_CHARS = 200


class Engine(Protocol):
    provisional_enabled: bool

    def transcribe(self, audio: np.ndarray, prompt: str | None, *, fast: bool = False) -> str: ...

    def speech(self, audio: np.ndarray) -> list[tuple[int, int]]: ...


def _join(*parts: str) -> str:
    return " ".join(part for part in parts if part)


class DictationSession:
    """All calls must come from one thread."""

    def __init__(
        self, engine: Engine, corrections: Sequence[tuple[str, str]] = (), *,
        on_final: Callable[[dict], None] | None = None,
    ) -> None:
        # The worker streams finals immediately, before the next inference can fail.
        # Direct callers without a sink receive the same events in the return value.
        self._on_final = on_final
        self.engine = engine
        self.corrections = [(heard, written) for heard, written in corrections]
        # After a forced cut, a window that starts with a whole replacement keeps its capital.
        self._replacements = [
            re.compile(re.escape(written.strip()) + r"(?![^\W_])")
            for heard, written in self.corrections
            if heard and written.strip()
        ]
        self.final_windows: list[tuple[int, int]] = []  # every cut window, in absolute samples, even without text
        self._incoming: list[np.ndarray] = []
        self._pending = np.zeros(0, dtype=np.float32)
        self._offset = 0  # absolute sample of _pending[0]
        self._previous_forced = False
        self._at_cut = False  # _pending starts at a forced cut, where the next window starts
        self._written = ""  # tail of the final text, for prompts
        self._since_provisional = 0  # samples added since the last provisional refresh
        self._refresh_owed = False  # a cut step yielded: the next step refreshes
        self._chunk_from = 0  # where the next provisional chunk starts in _pending
        self._closed: list[str] = []  # texts of the closed provisional chunks
        self._shown = ""  # provisional text the client is showing

    @property
    def pending_seconds(self) -> float:
        """Seconds of audio held that no final window has taken yet, absorbed or not."""
        return (len(self._pending) + sum(len(block) for block in self._incoming)) / SAMPLE_RATE

    def add_audio(self, pcm16: bytes) -> None:
        samples = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
        if len(samples):
            self._incoming.append(samples)
            self._since_provisional += len(samples)

    def step(self, should_yield: Callable[[], bool] | None = None) -> list[dict]:
        self._absorb()
        due = self.engine.provisional_enabled and (
            self._refresh_owed or self._since_provisional >= int(PROVISIONAL_EVERY_S * SAMPLE_RATE)
        )
        if not due and not window_possible(len(self._pending)):
            return []  # nothing can come out, so the VAD is not run
        cut_before = len(self.final_windows)
        started = monotonic()
        events, speech = self._cut_windows(self._speech(), final=False)
        if self.engine.provisional_enabled and len(self.final_windows) > cut_before:
            # A slow final has left fresh audio in the input queue. Drain it before spending
            # another inference on a stale preview. A pending finish still takes priority.
            if monotonic() - started >= PROVISIONAL_EVERY_S / 2:
                self._refresh_owed = True
                return events
            due = True
        if due:
            text = self._provisional_text(speech, should_yield)
            self._refresh_owed = text is None
            if text is None:
                return events
            self._since_provisional = 0
            if text != self._shown:
                self._shown = text
                events.append({"type": "provisional", "text": text})
        return events

    def finish(self) -> list[dict]:
        self._absorb()
        events, _ = self._cut_windows(self._speech(), final=True)
        return events + [{"type": "finished"}]

    def _absorb(self) -> None:
        if self._incoming:
            self._pending = np.concatenate([self._pending, *self._incoming])
            self._incoming = []

    def _speech(self) -> list[tuple[int, int]]:
        return self.engine.speech(self._pending) if len(self._pending) else []

    def _cut_windows(
        self, speech: list[tuple[int, int]], *, final: bool
    ) -> tuple[list[dict], list[tuple[int, int]]]:
        events: list[dict] = []
        while (window := next_window(self._pending, speech, final=final, continues_cut=self._at_cut)) is not None:
            text = self._final_text(window)
            self.final_windows.append((self._offset + int(window.start), self._offset + int(window.end)))
            if text:
                deliver = self._on_final or events.append
                deliver({"type": "final", "text": text})
                self._written = _join(self._written, text)[-PROMPT_CHARS:]
                self._shown = ""  # the client empties its provisional text on a final
            self._pending = self._pending[window.end:]
            self._offset += int(window.end)
            self._at_cut = window.forced
            speech = self._speech()
            self._chunk_from = 0
            self._closed = []
        # Drop the silence no window can need, so a microphone left on stays cheap.
        drop = leading_silence(len(self._pending), speech, continues_cut=self._at_cut)
        if drop:
            self._at_cut = False  # no later segment can join the window at the cut
            self._pending = self._pending[drop:]
            self._offset += drop
            self._chunk_from = max(0, self._chunk_from - drop)
            speech = [(start - drop, end - drop) for start, end in speech]
        return events, speech

    def _final_text(self, window: Window) -> str:
        text = self.engine.transcribe(self._pending[window.start:window.end], None, fast=False).strip()
        text = apply_corrections(text, self.corrections).strip()
        if self._previous_forced and not any(r.match(text) for r in self._replacements):
            text = start_after_forced_cut(text)
        if window.forced:
            text = end_at_forced_cut(text)
        self._previous_forced = window.forced
        return text

    def _provisional_text(
        self, speech: list[tuple[int, int]], should_yield: Callable[[], bool] | None,
    ) -> str | None:
        """None defers the refresh, preserving any chunks already closed."""
        limit = int(SHORT_CHUNK_MAX_S * SAMPLE_RATE)
        pause = int(PAUSE_S * SAMPLE_RATE)
        for seg_start, seg_end in speech:
            if seg_end <= self._chunk_from:
                continue
            if should_yield is not None and should_yield():
                return None
            start = max(seg_start, self._chunk_from)
            if len(self._pending) - seg_end >= pause:
                self._close_chunk(start, seg_end)  # a pause closes it
            elif len(self._pending) - start >= limit:
                self._close_chunk(start, len(self._pending))  # long enough: close it over all the audio
                break
            else:
                return _join(*self._closed, self._transcribe_fast(self._pending[start:]))
        return _join(*self._closed)

    def _close_chunk(self, start: int, end: int) -> None:
        self._closed.append(self._transcribe_fast(self._pending[start:end]))
        self._chunk_from = end

    def _transcribe_fast(self, audio: np.ndarray) -> str:
        prompt = _join(self._written, *self._closed)[-PROMPT_CHARS:]
        return self.engine.transcribe(audio, prompt, fast=True).strip()
