"""A deterministic stand-in for the Whisper engine, for tests and the worker's fake mode.

Each sample value n/1000 is heard as the word "s<n-1>", and any run of non-zero
samples counts as speech.
"""

from __future__ import annotations

import numpy as np

from backend.voice.windows import PAUSE_S, SAMPLE_RATE


class FakeEngine:
    def __init__(self) -> None:
        self.provisional_enabled = True
        self.device = "fake"
        self.calls: list[tuple[int, str | None, bool]] = []

    def transcribe(self, audio: np.ndarray, prompt: str | None, *, fast: bool = False) -> str:
        """Say "s<n-1>" for each distinct n = round(sample * 1000), ignoring 0, in ascending order."""
        self.calls.append((len(audio), prompt, fast))
        values = np.unique(np.round(np.asarray(audio, dtype=np.float64) * 1000).astype(np.int64))
        return " ".join(f"s{n - 1}" for n in values.tolist() if n != 0)

    def speech(self, audio: np.ndarray) -> list[tuple[int, int]]:
        """Runs of non-zero samples, joining gaps shorter than PAUSE_S, without padding."""
        voiced = np.flatnonzero(np.asarray(audio) != 0)
        if not len(voiced):
            return []
        # Consecutive voiced samples i < j leave a gap of j - i - 1 silent samples.
        breaks = np.flatnonzero(np.diff(voiced) > int(PAUSE_S * SAMPLE_RATE))
        starts = [int(voiced[0]), *(int(voiced[b + 1]) for b in breaks)]
        ends = [*(int(voiced[b]) + 1 for b in breaks), int(voiced[-1]) + 1]
        return list(zip(starts, ends))
