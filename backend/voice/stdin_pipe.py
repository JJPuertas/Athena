"""Reading the worker's stdin without leaving a blocking read pending on its handle.

On Windows a blocking read on a pipe handle stalls other work that touches it,
such as loading numpy or ctranslate2 in the main thread. WindowsPipe polls with
PeekNamedPipe and reads only what is there. The poll is fast while data flows
and backs off when the pipe is idle, so a microphone left on costs almost nothing.
"""

from __future__ import annotations

import sys
import time
from collections.abc import Callable
from functools import lru_cache
from typing import BinaryIO

POLL_FAST_S = 0.005
POLL_SLOW_S = 0.05
BACKOFF_AFTER_S = 1.0  # idle this long before the poll starts to slow down
BACKOFF_RAMP_S = 1.0  # and then takes this long to reach POLL_SLOW_S
ERROR_BROKEN_PIPE = 109
FILE_TYPE_PIPE = 3


def poll_interval(idle_s: float) -> float:
    """How long to sleep between polls after idle_s seconds without data."""
    if idle_s <= BACKOFF_AFTER_S:
        return POLL_FAST_S
    ramp = min((idle_s - BACKOFF_AFTER_S) / BACKOFF_RAMP_S, 1.0)
    return POLL_FAST_S + (POLL_SLOW_S - POLL_FAST_S) * ramp


@lru_cache(maxsize=1)
def _kernel32():
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetFileType.argtypes = [wintypes.HANDLE]
    kernel32.PeekNamedPipe.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                                       wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD]
    kernel32.ReadFile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                                  wintypes.LPDWORD, wintypes.LPVOID]
    return kernel32


class WindowsPipe:
    """A read-only binary stream over a Windows pipe handle (an int, as msvcrt.get_osfhandle gives)."""

    def __init__(self, handle: int, kernel32=None, last_error: Callable[[], int] | None = None) -> None:
        import ctypes

        self._handle = handle
        self._kernel32 = kernel32 or _kernel32()
        self._last_error = last_error or ctypes.get_last_error
        self._last_data = time.monotonic()

    def read(self, size: int) -> bytes:
        """Exactly size bytes, fewer only at the end of the pipe. A pipe error other than a closed pipe raises OSError."""
        import ctypes
        from ctypes import wintypes

        handle = wintypes.HANDLE(self._handle)
        out = bytearray()
        while len(out) < size:
            available = wintypes.DWORD()
            if not self._kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(available), None):
                return self._end_of_file(out)
            if not available.value:
                time.sleep(poll_interval(time.monotonic() - self._last_data))
                continue
            want = min(available.value, size - len(out))
            buffer = ctypes.create_string_buffer(want)
            got = wintypes.DWORD()
            if not self._kernel32.ReadFile(handle, buffer, want, ctypes.byref(got), None):
                return self._end_of_file(out)
            out += buffer.raw[: got.value]
            self._last_data = time.monotonic()
        return bytes(out)

    def _end_of_file(self, out: bytearray) -> bytes:
        code = self._last_error()
        if code != ERROR_BROKEN_PIPE:
            raise OSError(f"Reading the pipe failed (Windows error {code}).")
        return bytes(out)


def open_stdin() -> BinaryIO:
    """The worker's input: a WindowsPipe when stdin is a pipe on Windows, else sys.stdin.buffer."""
    if sys.platform == "win32":
        try:
            import msvcrt

            handle = msvcrt.get_osfhandle(0)
            if _kernel32().GetFileType(handle) == FILE_TYPE_PIPE:
                return WindowsPipe(handle)
        except (OSError, ImportError):
            pass
    return sys.stdin.buffer
