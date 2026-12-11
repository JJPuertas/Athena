"""Decide where the final dictation windows are cut while audio keeps arriving.

This is the measured window algorithm, run incrementally: segments are grouped
while they fit in MAX_WINDOW_S, and speech longer than that is cut at the
quietest point between MIN_WINDOW_S and MAX_WINDOW_S. All positions are sample
offsets relative to the buffer passed in.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

import numpy as np

SAMPLE_RATE = 16_000
MIN_WINDOW_S = 20.0
MAX_WINDOW_S = 28.0
PAUSE_S = 0.6
QUIET_FRAME_S = 0.1

_ENERGY_FRAME = 1600
_ENERGY_STEP = 160


@dataclass(frozen=True)
class Window:
    start: int
    end: int
    forced: bool


def _quietest_cut(audio: np.ndarray, start: int) -> int:
    lo = start + int(MIN_WINDOW_S * SAMPLE_RATE)
    hi = start + int(MAX_WINDOW_S * SAMPLE_RATE)
    v = audio[lo:hi]
    count = len(range(0, len(v) - _ENERGY_FRAME, _ENERGY_STEP))
    if count <= 0:
        return hi
    squares = np.square(v.astype(np.float64))
    frames = np.lib.stride_tricks.sliding_window_view(squares, _ENERGY_FRAME)[::_ENERGY_STEP][:count]
    energy = frames.mean(axis=1)
    return lo + int(np.argmin(energy)) * _ENERGY_STEP + _ENERGY_FRAME // 2


def next_window(
    audio: np.ndarray, speech: Sequence[tuple[int, int]], *, final: bool
) -> Window | None:
    if not len(speech):
        return None
    start = speech[0][0]
    limit = int(MAX_WINDOW_S * SAMPLE_RATE)
    pause = int(PAUSE_S * SAMPLE_RATE)
    included_end: int | None = None
    for seg_start, seg_end in speech:
        is_open = not final and len(audio) - seg_end < pause
        effective_end = len(audio) if is_open else seg_end
        if effective_end - start <= limit:
            if is_open:
                return None
            included_end = seg_end
            continue
        if included_end is not None:
            return Window(start, included_end, False)
        return Window(start, _quietest_cut(audio, start), True)
    if final and included_end is not None:
        return Window(start, included_end, False)
    return None
