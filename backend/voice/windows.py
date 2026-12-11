"""Decide where the final dictation windows are cut while audio keeps arriving.

This is the measured window algorithm, run incrementally: segments are grouped
while they fit in MAX_WINDOW_S, and speech longer than that is cut at the
quietest point between MIN_WINDOW_S and MAX_WINDOW_S. A decision that depends
on a segment still open (no PAUSE_S of silence after it yet) waits until the
buffer is MAX_WINDOW_S + PAUSE_S + SPEECH_PAD_S past the window start, so the
stream gives the windows the whole recording would. Past that point a silence
also closes the window, since no later segment could fit in it. After a forced
cut the next window starts at the cut itself, not at the next speech, as in
the measured algorithm. At finish (final=True), a last window of up to
FINAL_WINDOW_MAX_S goes in one piece instead of a forced cut, since Whisper
takes 30 s in one pass. All positions are sample offsets relative to the
buffer passed in.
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
SPEECH_PAD_S = 0.2  # the VAD's speech_pad_ms: a confirmed segment ends this far after the speech
FINAL_WINDOW_MAX_S = 29.5  # at finish, speech up to this long is one window, not a forced cut

_ENERGY_FRAME = int(SAMPLE_RATE * QUIET_FRAME_S)
_ENERGY_STEP = 160
# Buffer length past the window start after which the window is certain.
_SETTLED = int(MAX_WINDOW_S * SAMPLE_RATE) + int(PAUSE_S * SAMPLE_RATE) + int(SPEECH_PAD_S * SAMPLE_RATE)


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
        return hi  # defensive fallback if the search interval is ever shortened
    squares = np.square(v.astype(np.float32, copy=False))  # float32, as measured
    frames = np.lib.stride_tricks.sliding_window_view(squares, _ENERGY_FRAME)[::_ENERGY_STEP][:count]
    energy = frames.mean(axis=1)
    return lo + int(np.argmin(energy)) * _ENERGY_STEP + _ENERGY_FRAME // 2


def window_possible(length: int) -> bool:
    """Whether next_window(final=False) can return a window for a buffer this long.

    A closed segment overshoots only past MAX_WINDOW_S and is closed only after
    PAUSE_S more. An open segment, or a silence that makes the window certain,
    decides even later. So shorter buffers never cut a window, and callers can
    skip the VAD for them.
    """
    return length > int(MAX_WINDOW_S * SAMPLE_RATE) + int(PAUSE_S * SAMPLE_RATE)


def next_window(
    audio: np.ndarray, speech: Sequence[tuple[int, int]], *, final: bool, continues_cut: bool = False
) -> Window | None:
    """The next window, or None while it is not certain.

    continues_cut: the buffer starts at a forced cut, so the window starts at 0.
    """
    if not len(speech):
        return None
    start = 0 if continues_cut else speech[0][0]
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
        # An open segment counts up to the buffer end, but once its pause is
        # confirmed it may still end within the limit: wait until it must not.
        if is_open and len(audio) - start <= _SETTLED:
            return None
        if included_end is not None:
            return Window(start, included_end, False)
        if final and seg_end - start <= int(FINAL_WINDOW_MAX_S * SAMPLE_RATE):
            return Window(start, seg_end, False)
        return Window(start, _quietest_cut(audio, start), True)
    # Every segment is closed and fits. Once the buffer is this long, any later
    # segment would end past the limit, so the window is already certain.
    if included_end is not None and (final or len(audio) - start > _SETTLED):
        return Window(start, included_end, False)
    return None


def leading_silence(length: int, speech: Sequence[tuple[int, int]], *, continues_cut: bool = False) -> int:
    """How many samples at the start of the buffer no window can need.

    That is everything up to PAUSE_S + SPEECH_PAD_S before the first speech, or
    before the buffer end when there is no speech, so an onset is never cut.
    A buffer that continues a forced cut keeps everything while a later segment
    could still join the window that starts at the cut.
    """
    if continues_cut and length <= _SETTLED:
        return 0
    keep = int(PAUSE_S * SAMPLE_RATE) + int(SPEECH_PAD_S * SAMPLE_RATE)
    first = speech[0][0] if len(speech) else length
    return max(0, first - keep)
