import os
import sys
import threading
import time

import pytest

from backend.voice import stdin_pipe
from backend.voice.stdin_pipe import poll_interval

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="WindowsPipe reads Windows pipes")


def test_polling_is_fast_while_data_flows_and_backs_off_when_idle():
    fast, slow = stdin_pipe.POLL_FAST_S, stdin_pipe.POLL_SLOW_S
    assert fast == 0.005 and slow == 0.05
    assert poll_interval(0) == poll_interval(0.5) == poll_interval(stdin_pipe.BACKOFF_AFTER_S) == fast
    steps = [poll_interval(stdin_pipe.BACKOFF_AFTER_S + i / 10) for i in range(0, 15)]
    assert steps == sorted(steps)  # gradual, never falling back
    assert fast < steps[3] < slow
    assert poll_interval(100) == slow


def _pipe():
    import msvcrt

    read_fd, write_fd = os.pipe()
    return stdin_pipe.WindowsPipe(msvcrt.get_osfhandle(read_fd)), read_fd, write_fd


@windows_only
def test_reads_are_exact_across_chunks():
    pipe, read_fd, write_fd = _pipe()
    try:
        def writer():
            for chunk in (b"ab", b"cde", b"f"):
                os.write(write_fd, chunk)
                time.sleep(0.02)

        thread = threading.Thread(target=writer)
        thread.start()
        assert pipe.read(4) == b"abcd"
        assert pipe.read(2) == b"ef"
        thread.join()
    finally:
        os.close(write_fd)
        os.close(read_fd)


@windows_only
def test_a_read_is_short_only_at_the_end_of_file():
    pipe, read_fd, write_fd = _pipe()
    try:
        os.write(write_fd, b"xyz")
        os.close(write_fd)
        write_fd = None
        assert pipe.read(10) == b"xyz"
        assert pipe.read(10) == b""
    finally:
        if write_fd is not None:
            os.close(write_fd)
        os.close(read_fd)


@windows_only
def test_data_buffered_when_the_writer_closes_is_still_read():
    pipe, read_fd, write_fd = _pipe()
    try:
        os.write(write_fd, b"1234567")
        os.close(write_fd)
        write_fd = None
        assert pipe.read(3) == b"123"
        assert pipe.read(4) == b"4567"
        assert pipe.read(1) == b""
    finally:
        if write_fd is not None:
            os.close(write_fd)
        os.close(read_fd)


class FailingKernel32:
    def __init__(self, fail_in, available=3):
        self.fail_in, self.available = fail_in, available

    def PeekNamedPipe(self, handle, buffer, size, read, available, left):
        if self.fail_in == "peek":
            return 0
        available._obj.value = self.available
        return 1

    def ReadFile(self, handle, buffer, size, read, overlapped):
        return 0


@windows_only
@pytest.mark.parametrize("fail_in", ["peek", "read"])
def test_only_a_broken_pipe_is_the_end_of_file(fail_in):
    broken = stdin_pipe.WindowsPipe(0, FailingKernel32(fail_in), lambda: stdin_pipe.ERROR_BROKEN_PIPE)
    assert broken.read(4) == b""
    other = stdin_pipe.WindowsPipe(0, FailingKernel32(fail_in), lambda: 5)
    with pytest.raises(OSError):
        other.read(4)


def test_open_stdin_falls_back_to_the_standard_buffer_off_windows(monkeypatch):
    monkeypatch.setattr(stdin_pipe.sys, "platform", "linux")
    assert stdin_pipe.open_stdin() is sys.stdin.buffer
