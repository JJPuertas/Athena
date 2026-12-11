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
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from backend.voice.stdin_pipe import open_stdin

MAX_FRAME_BYTES = 1_048_576
FRAME_COMMAND = 1
FRAME_AUDIO = 2
SAMPLE_RATE = 16_000
BYTES_PER_SECOND = SAMPLE_RATE * 2
MAX_PENDING_SECONDS = 60.0
EXIT_BAD_FRAME = 2

_HEADER = struct.Struct("<BI")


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


@dataclass
class AudioBudget:
    """One start in wire order, shared by the reader and consumer under the inbox lock."""

    session: str
    queued: int = 0
    overflow: bool = False


class Inbox:
    """What the reader thread hands to the main loop, with counts of what is waiting."""

    def __init__(self) -> None:
        self._items: queue.Queue = queue.Queue()
        self._lock = threading.Lock()
        self._controls = 0  # commands, end of file and bad frames waiting
        self._input: AudioBudget | None = None

    def put_audio(self, data: bytes) -> None:
        with self._lock:
            budget = self._input
            if budget is None or budget.overflow:
                return
            # Keep reading controls even while loading the model. One sentinel also covers
            # the case where the very first block could not be admitted.
            if budget.queued + len(data) > MAX_PENDING_SECONDS * BYTES_PER_SECOND:
                budget.overflow = True
                self._controls += 1
                self._items.put(("overflow", budget))
                return
            budget.queued += len(data)
        self._items.put(("audio", (budget, data)))

    def put_control(self, kind: str, value=None) -> None:
        with self._lock:
            self._controls += 1
            if kind == "command":
                if value["cmd"] == "start":
                    self._input = AudioBudget(value["session"])
                    value = {**value, "budget": self._input}
                elif self._input and self._input.session == value["session"]:
                    self._input = None
        self._items.put((kind, value))

    def get(self, block: bool = True) -> tuple[str, object]:
        item = self._items.get(block)
        with self._lock:
            if item[0] != "audio":
                self._controls -= 1
        return item

    def consume(self, budget: AudioBudget, size: int) -> None:
        # Draining into a batch does not release the budget: the batch may wait for a model load.
        with self._lock:
            budget.queued -= size

    def over_limit(self, budget: AudioBudget, pending: float) -> bool:
        with self._lock:
            if pending + budget.queued / BYTES_PER_SECOND > MAX_PENDING_SECONDS:
                budget.overflow = True
            return budget.overflow

    def control_waiting(self) -> bool:
        """True when something other than audio is waiting: the loop uses it as should_yield."""
        with self._lock:
            return self._controls > 0

    def audio_seconds_waiting(self) -> float:
        with self._lock:
            return self._input.queued / BYTES_PER_SECOND if self._input else 0.0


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
        self.budget: AudioBudget | None = None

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
                    budget, data = value
                    self.inbox.consume(budget, len(data))
                    if budget is self.budget:
                        self._add_audio(data)
                elif kind == "overflow":
                    if value is self.budget:
                        self._stop_if_too_far_behind()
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
            if self.session is not None:
                self.budget = command["budget"]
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

        self.session = DictationSession(self.engine, corrections, on_final=self._emit_event)
        self.session_id = session_id

    def _add_audio(self, data: bytes) -> None:
        if self.session is None:
            return  # no session is active: the audio of a finished, cancelled or failed one is dropped
        try:
            self.session.add_audio(data)
        except Exception as exc:
            self._fail(exc)
            return
        self._stop_if_too_far_behind()

    def _step(self) -> None:
        self._emit_all(self._guard(lambda: self.session.step(should_yield=self.inbox.control_waiting)))

    def _finish(self) -> None:
        events = self._guard(self.session.finish)
        self._emit_all(events)
        if events is not None:
            self._drop()

    def _stop_if_too_far_behind(self) -> None:
        # The audio the session holds that no final window has taken, plus what the reader still has queued.
        if self.budget is not None and self.inbox.over_limit(self.budget, self.session.pending_seconds):
            self.emit({"event": "error", "session": self.session_id, "message": "Dictation fell behind and stopped."})
            self._drop()

    def _guard(self, operation: Callable[[], object]):
        """Run a session operation; on a failure report its type only, drop the session and return None."""
        try:
            return operation()
        except Exception as exc:
            self._fail(exc)
            return None

    def _fail(self, exc: Exception) -> None:
        # Only the exception type goes out: a message could carry dictated text.
        self.emit({"event": "error", "session": self.session_id, "message": f"Dictation stopped: {type(exc).__name__}"})
        self._drop()

    def _emit_all(self, events: list[dict] | None) -> None:
        for event in events or []:
            self._emit_event(event)

    def _emit_event(self, event: dict) -> None:
        self.emit({"event": event["type"], "session": self.session_id, **{k: v for k, v in event.items() if k != "type"}})

    def _drop(self) -> None:
        self.session = None
        self.session_id = None
        self.budget = None


def make_loader(voice_dir: Path | None) -> Callable[[], object]:
    def load():
        if os.environ.get("ATHENA_VOICE_FAKE_ENGINE") == "1":
            from backend.voice.fake import FakeEngine

            return FakeEngine()
        os.environ["HF_HUB_OFFLINE"] = "1"  # before faster-whisper is imported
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
    os.environ["HF_HUB_OFFLINE"] = "1"  # before faster-whisper is imported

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
    threading.Thread(target=read_into, args=(inbox, open_stdin()), daemon=True).start()
    code = Worker(inbox, emit, make_loader(args.voice_dir)).run()
    # The reader may still be blocked on stdin; leaving through the interpreter could hang or crash on it.
    protocol.flush()
    sys.stderr.flush()
    os._exit(code)


if __name__ == "__main__":
    raise SystemExit(main())
