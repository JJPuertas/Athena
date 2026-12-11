"""The dictation worker process, run by the desktop app's main process.

stdin carries frames: 1 byte type, 4 bytes length (little-endian), then the data.
Type 1 is a JSON command (start, finish, cancel, shutdown) and type 2 is PCM16LE
audio at 16 kHz for the last session started. stdout carries one JSON line per
event and nothing else: the real stdout is duplicated at startup and fd 1 is
pointed at stderr, so a library that prints cannot corrupt the stream.

A reader thread parses the frames into an inbox. The main loop is the only
thread that touches the engine and the session: it waits for one item, drains
the inbox, applies the items in order, and then calls step() once.
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import struct
import sys
import threading
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import BinaryIO

os.environ["HF_HUB_OFFLINE"] = "1"  # before anything imports faster-whisper

MAX_FRAME_BYTES = 1_048_576
FRAME_COMMAND = 1
FRAME_AUDIO = 2
SAMPLE_RATE = 16_000
BYTES_PER_SECOND = SAMPLE_RATE * 2
MAX_PENDING_SECONDS = 60.0
EXIT_BAD_FRAME = 2

_HEADER = struct.Struct("<BI")


class WindowsPipe:
    """Reads a pipe on stdin without leaving a blocking read pending on its handle.

    On Windows a blocking read on the handle stalls other work that touches it,
    such as loading numpy or ctranslate2 in the main thread. Polling with
    PeekNamedPipe and reading only what is there avoids that.
    """

    POLL_S = 0.005

    def __init__(self, fd: int) -> None:
        import ctypes
        import msvcrt
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self._ctypes, self._wintypes = ctypes, wintypes
        self._handle = wintypes.HANDLE(msvcrt.get_osfhandle(fd))
        kernel32.PeekNamedPipe.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                                           wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD]
        kernel32.ReadFile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                                      wintypes.LPDWORD, wintypes.LPVOID]
        self._kernel32 = kernel32

    @classmethod
    def open(cls, fd: int):
        """A WindowsPipe when fd is a pipe on Windows, otherwise None."""
        if sys.platform != "win32":
            return None
        try:
            import ctypes
            import msvcrt

            kernel32 = ctypes.WinDLL("kernel32")
            kernel32.GetFileType.argtypes = [ctypes.c_void_p]
            if kernel32.GetFileType(msvcrt.get_osfhandle(fd)) != 3:  # FILE_TYPE_PIPE
                return None
            return cls(fd)
        except (OSError, ImportError):
            return None

    def read(self, size: int) -> bytes:
        """Up to size bytes: fewer only at the end of the pipe."""
        ctypes, wintypes = self._ctypes, self._wintypes
        out = bytearray()
        while len(out) < size:
            available = wintypes.DWORD()
            if not self._kernel32.PeekNamedPipe(self._handle, None, 0, None, ctypes.byref(available), None):
                break  # the writer closed the pipe
            if not available.value:
                time.sleep(self.POLL_S)
                continue
            want = min(available.value, size - len(out))
            buffer = ctypes.create_string_buffer(want)
            got = wintypes.DWORD()
            if not self._kernel32.ReadFile(self._handle, buffer, want, ctypes.byref(got), None) or not got.value:
                break
            out += buffer.raw[: got.value]
        return bytes(out)


class BadFrame(Exception):
    pass


def read_frame(stream: BinaryIO) -> tuple[int, bytes] | None:
    """Read one frame; None at a clean end of file. Raise BadFrame for anything invalid."""
    header = stream.read(_HEADER.size)
    if not header:
        return None
    if len(header) < _HEADER.size:
        raise BadFrame("The input ended inside a frame header.")
    kind, length = _HEADER.unpack(header)
    if kind not in (FRAME_COMMAND, FRAME_AUDIO):
        raise BadFrame("Unknown frame type.")
    if length > MAX_FRAME_BYTES:
        raise BadFrame("The frame is too large.")
    if kind == FRAME_AUDIO and length % 2:
        raise BadFrame("The audio frame has an odd length.")
    data = stream.read(length) if length else b""
    if len(data) < length:
        raise BadFrame("The input ended inside a frame.")
    return kind, data


def parse_command(data: bytes) -> dict:
    try:
        command = json.loads(data.decode("utf-8"))
    except ValueError:
        raise BadFrame("The command is not valid JSON.") from None
    if not isinstance(command, dict):
        raise BadFrame("The command is not an object.")
    name = command.get("cmd")
    if name == "shutdown":
        return {"cmd": "shutdown"}
    if name not in ("start", "finish", "cancel") or not isinstance(command.get("session"), str):
        raise BadFrame("Unknown command.")
    if name == "start":
        pairs = command.get("corrections", [])
        valid = isinstance(pairs, list) and all(
            isinstance(pair, list) and len(pair) == 2 and all(isinstance(part, str) for part in pair)
            for pair in pairs
        )
        if not valid:
            raise BadFrame("The corrections are malformed.")
        return {"cmd": "start", "session": command["session"], "corrections": [tuple(pair) for pair in pairs]}
    return {"cmd": name, "session": command["session"]}


class Inbox:
    """What the reader thread hands to the main loop, with counts of what is waiting."""

    def __init__(self) -> None:
        self._items: queue.Queue = queue.Queue()
        self._lock = threading.Lock()
        self._controls = 0  # commands, end of file and bad frames waiting
        self._audio_bytes = 0

    def put_audio(self, data: bytes) -> None:
        with self._lock:
            self._audio_bytes += len(data)
        self._items.put(("audio", data))

    def put_control(self, kind: str, value=None) -> None:
        with self._lock:
            self._controls += 1
        self._items.put((kind, value))

    def get(self, block: bool = True) -> tuple[str, object]:
        item = self._items.get(block)
        with self._lock:
            if item[0] == "audio":
                self._audio_bytes -= len(item[1])
            else:
                self._controls -= 1
        return item

    def control_waiting(self) -> bool:
        with self._lock:
            return self._controls > 0

    @property
    def audio_seconds_waiting(self) -> float:
        with self._lock:
            return self._audio_bytes / BYTES_PER_SECOND


def read_into(inbox: Inbox, stream: BinaryIO) -> None:
    """The reader thread: parse frames until the end of file or a bad frame."""
    try:
        while (frame := read_frame(stream)) is not None:
            kind, data = frame
            if kind == FRAME_AUDIO:
                if data:
                    inbox.put_audio(data)
            else:
                command = parse_command(data)
                inbox.put_control("shutdown" if command["cmd"] == "shutdown" else "command", command)
    except BadFrame as exc:
        inbox.put_control("bad_frame", str(exc))
        return
    except Exception as exc:  # the input broke: report it like a bad frame
        inbox.put_control("bad_frame", f"The input failed: {type(exc).__name__}.")
        return
    inbox.put_control("eof")


class Worker:
    def __init__(self, inbox: Inbox, emit: Callable[[dict], None], load_engine: Callable[[], object]) -> None:
        self.inbox = inbox
        self.emit = emit
        self.load_engine = load_engine
        self.engine = None
        self.session = None  # the one active session
        self.session_id: str | None = None

    def run(self) -> int:
        while True:
            batch = [self.inbox.get()]
            while True:
                try:
                    batch.append(self.inbox.get(block=False))
                except queue.Empty:
                    break
            for kind, value in batch:
                if kind == "audio":
                    self._add_audio(value)
                elif kind == "command":
                    self._apply(value)
                elif kind == "bad_frame":
                    self._drop()
                    self.emit({"event": "error", "session": None, "message": value})
                    return EXIT_BAD_FRAME
                else:  # shutdown or end of file
                    self._drop()
                    return 0
            if self.session is not None:
                self._step()

    def _apply(self, command: dict) -> None:
        name = command["cmd"]
        if name == "start":
            if self.session is not None:
                self._finish()
            self._start(command["session"], command["corrections"])
        elif command["session"] == self.session_id:
            if name == "finish":
                self._finish()
            else:
                self._drop()  # cancel: the host reports the stop

    def _start(self, session_id: str, corrections: list) -> None:
        if self.engine is None:
            self.emit({"event": "status", "state": "loading"})
            try:
                self.engine = self.load_engine()
            except Exception as exc:
                reason = str(exc) or type(exc).__name__
                self.emit({"event": "error", "session": session_id, "message": f"Dictation could not start: {reason}"})
                return
            self.emit({"event": "status", "state": "ready", "device": self.engine.device})
        from backend.voice.session import DictationSession

        self.session = DictationSession(self.engine, corrections)
        self.session_id = session_id

    def _add_audio(self, data: bytes) -> None:
        if self.session is not None and self._guard(lambda: self.session.add_audio(data) or True):
            self._too_far_behind()

    def _step(self) -> None:
        self._emit_all(self._guard(lambda: self.session.step(should_yield=self.inbox.control_waiting)))

    def _finish(self) -> None:
        events = self._guard(self.session.finish)
        self._emit_all(events)
        if events is not None:
            self._drop()

    def _too_far_behind(self) -> bool:
        waiting = self._guard(lambda: self.session.pending_seconds)
        if waiting is None:
            return True
        if waiting + self.inbox.audio_seconds_waiting > MAX_PENDING_SECONDS:
            self.emit({"event": "error", "session": self.session_id, "message": "Dictation fell behind and stopped."})
            self._drop()
            return True
        return False

    def _guard(self, operation: Callable[[], object]):
        """Run a session operation; on a failure report its type only, drop the session and return None."""
        try:
            return operation()
        except Exception as exc:  # never put dictated text in the message
            self.emit({"event": "error", "session": self.session_id, "message": f"Dictation stopped: {type(exc).__name__}"})
            self._drop()
            return None

    def _emit_all(self, events: list[dict] | None) -> None:
        session_id = self.session_id
        for event in events or []:
            self.emit({"event": event["type"], "session": session_id, **{k: v for k, v in event.items() if k != "type"}})

    def _drop(self) -> None:
        self.session = None
        self.session_id = None


def make_loader(voice_dir: Path | None) -> Callable[[], object]:
    def load():
        if os.environ.get("ATHENA_VOICE_FAKE_ENGINE") == "1":
            from backend.voice.fake import FakeEngine

            return FakeEngine()
        from backend.voice.engine import WhisperEngine

        model_dir = os.environ.get("ATHENA_VOICE_MODEL_DIR") or (voice_dir / "model" if voice_dir else None)
        cuda_dir = os.environ.get("ATHENA_VOICE_CUDA_DIR") or (voice_dir / "cuda" if voice_dir else None)
        if model_dir is None:
            raise FileNotFoundError("The voice folder is not set.")
        cuda = Path(cuda_dir) if cuda_dir and Path(cuda_dir).is_dir() else None
        return WhisperEngine.load(Path(model_dir), cuda)

    return load


def self_check() -> dict:
    import faster_whisper
    import numpy as np
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    t = np.arange(SAMPLE_RATE) / SAMPLE_RATE
    tone = (0.3 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    get_speech_timestamps(tone, VadOptions())  # loads the VAD model asset
    return {"event": "selfcheck", "ok": True, "faster_whisper": faster_whisper.__version__, "vad_asset": True}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="voice-worker")
    parser.add_argument("--voice-dir", type=Path, default=None)
    parser.add_argument("--self-check", action="store_true")
    args = parser.parse_args(argv)

    protocol = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    sys.stdout = sys.stderr

    def emit(event: dict) -> None:
        protocol.write(json.dumps(event, ensure_ascii=False).encode("utf-8") + b"\n")
        protocol.flush()

    if args.self_check:
        try:
            emit(self_check())
        except Exception as exc:
            emit({"event": "selfcheck", "ok": False, "error": type(exc).__name__})
            return 1
        return 0

    inbox = Inbox()
    threading.Thread(target=read_into, args=(inbox, WindowsPipe.open(0) or sys.stdin.buffer), daemon=True).start()
    code = Worker(inbox, emit, make_loader(args.voice_dir)).run()
    # The reader may still be blocked on stdin; leaving through the interpreter could hang or crash on it.
    protocol.flush()
    sys.stderr.flush()
    os._exit(code)


if __name__ == "__main__":
    raise SystemExit(main())
