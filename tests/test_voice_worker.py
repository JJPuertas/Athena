import json
import os
import queue
import struct
import subprocess
import sys
import threading
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")

from backend.voice.fake import FakeEngine
from backend.voice.worker import Inbox, Worker

ROOT = Path(__file__).resolve().parents[1]
SR = 16_000
TIMEOUT = 30  # the first import of numpy can be slow


def pcm(seconds, value=1):
    """Whole seconds of speech the fake engine hears as the word s<value-1>."""
    return np.full(int(seconds * SR), round(value * 32.768), dtype="<i2").tobytes()


def frame(kind, data):
    return struct.pack("<BI", kind, len(data)) + data


def command(**fields):
    return frame(1, json.dumps(fields).encode("utf-8"))


class Process:
    def __init__(self, args=(), code=None):
        env = {**os.environ, "ATHENA_VOICE_FAKE_ENGINE": "1"}
        argv = [sys.executable, *(["-c", code] if code else ["-m", "backend.voice.worker", *args])]
        self.proc = subprocess.Popen(
            argv, cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
        )
        self.lines = queue.Queue()
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def send(self, data):
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def event(self):
        line = self.lines.get(timeout=TIMEOUT)
        assert line is not None, "the worker closed stdout"
        return json.loads(line.decode("utf-8"))

    def events_until(self, last):
        events = []
        while not events or events[-1] != last:
            events.append(self.event())
        return events

    def rest(self):
        """Every remaining event, up to the end of stdout."""
        events = []
        while (line := self.lines.get(timeout=TIMEOUT)) is not None:
            events.append(json.loads(line.decode("utf-8")))
        return events

    def close(self):
        self.proc.stdin.close()
        return self.proc.wait(timeout=TIMEOUT)


@pytest.fixture
def worker():
    process = Process()
    try:
        yield process
    finally:
        process.proc.kill()
        process.proc.wait()


def start(name, corrections=()):
    return command(cmd="start", session=name, corrections=[list(pair) for pair in corrections])


def test_worker_answers_before_stdin_closes(worker):
    worker.send(start("a"))
    assert worker.event() == {"event": "status", "state": "loading"}
    assert worker.event() == {"event": "status", "state": "ready", "device": "fake"}
    worker.send(frame(2, pcm(3)) + command(cmd="finish", session="a"))
    events = worker.events_until({"event": "finished", "session": "a"})  # stdin is still open
    assert any(e["event"] == "final" and e["text"] for e in events)


def test_handoff_keeps_the_last_words_of_the_first_session(worker):
    worker.send(start("a") + frame(2, pcm(2, 1)) + start("b") + frame(2, pcm(2, 2)) + command(cmd="finish", session="b"))
    events = worker.events_until({"event": "finished", "session": "b"})
    sessions = [e["session"] for e in events if "session" in e]
    assert sessions == sorted(sessions)  # every event of a before any event of b
    assert {"event": "final", "session": "a", "text": "s0"} in events
    assert events.index({"event": "finished", "session": "a"}) < events.index({"event": "final", "session": "b", "text": "s1"})


@pytest.mark.parametrize("bad", [frame(2, b"\x00\x00\x00"), frame(9, b""), frame(1, b"not json"), frame(1, b"[]"),
                                 struct.pack("<BI", 2, 2_000_000), command(cmd="dance", session="a")])
def test_a_bad_frame_is_reported_and_ends_the_worker(worker, bad):
    worker.send(bad)
    assert worker.event()["event"] == "error"
    assert worker.proc.wait(timeout=TIMEOUT) == 2


def test_the_input_ending_inside_a_frame_is_a_bad_frame(worker):
    worker.send(frame(2, pcm(1))[:-5])
    worker.proc.stdin.close()
    assert worker.event() == {"event": "error", "session": None, "message": "The input ended inside a frame."}
    assert worker.proc.wait(timeout=TIMEOUT) == 2


def test_end_of_file_cancels_the_session_and_exits_cleanly(worker):
    worker.send(start("a") + frame(2, pcm(3)))
    assert worker.event()["state"] == "loading" and worker.event()["state"] == "ready"
    worker.send(command(cmd="cancel", session="a"))
    assert worker.close() == 0
    # A cancel says nothing and discards the audio: no final, no finished, no error.
    assert {e["event"] for e in worker.rest()} <= {"provisional"}


def test_shutdown_exits_cleanly_without_closing_stdin(worker):
    worker.send(start("a") + frame(2, pcm(3)) + command(cmd="shutdown"))
    assert worker.proc.wait(timeout=TIMEOUT) == 0
    assert {e["event"] for e in worker.rest()} <= {"status", "provisional"}


def test_events_are_utf8_lines_even_when_non_ascii(worker):
    worker.send(start("a", [("s0", "año")]) + frame(2, pcm(2)) + command(cmd="finish", session="a"))
    worker.events_until({"event": "status", "state": "ready", "device": "fake"})
    raw = worker.lines.get(timeout=TIMEOUT)
    assert "año".encode("utf-8") in raw


def test_a_library_printing_to_stdout_cannot_corrupt_the_protocol():
    code = (
        "from backend.voice import fake, worker\n"
        "said = fake.FakeEngine.transcribe\n"
        "def noisy(self, *a, **k):\n"
        "    print('NOISE FROM A LIBRARY')\n"
        "    return said(self, *a, **k)\n"
        "fake.FakeEngine.transcribe = noisy\n"
        "raise SystemExit(worker.main([]))\n"
    )
    process = Process(code=code)
    try:
        process.send(start("a") + frame(2, pcm(2)) + command(cmd="finish", session="a"))
        events = process.events_until({"event": "finished", "session": "a"})  # every line parsed as JSON
        assert any(e["event"] == "final" for e in events)
    finally:
        process.proc.kill()
        process.proc.wait()


# The loop itself, driven with a prepared inbox and no process.

class Run:
    def __init__(self, engine=None, load=None):
        self.inbox = Inbox()
        self.events = []
        self.engine = engine or FakeEngine()
        self.worker = Worker(self.inbox, self.events.append, load or (lambda: self.engine))

    def audio(self, seconds, value=1):
        self.inbox.put_audio(pcm(seconds, value))

    def command(self, **fields):
        fields.setdefault("corrections", [])
        self.inbox.put_control("command", {**fields, "corrections": [tuple(p) for p in fields["corrections"]]})

    def run(self):
        self.inbox.put_control("eof")
        assert self.worker.run() == 0
        return self.events


def kinds(events):
    return [e["event"] for e in events]


def test_finals_go_before_the_provisional_refresh_when_a_finish_is_waiting():
    run = Run()

    class Impatient(FakeEngine):
        asked = False

        def transcribe(self, audio, prompt, *, fast=False):
            if not fast and not self.asked:
                self.asked = True  # the finish arrives while the first window is being written
                run.command(cmd="finish", session="a")
                run.inbox.put_control("eof")
            return super().transcribe(audio, prompt, fast=fast)

    run.engine = Impatient()
    run.command(cmd="start", session="a")
    run.audio(29)  # a forced cut at 20 s
    assert run.worker.run() == 0
    events = run.events
    assert kinds(events)[:3] == ["status", "status", "final"]
    assert "provisional" not in kinds(events)[: kinds(events).index("finished")]
    assert kinds(events)[-2:] == ["final", "finished"]  # the rest of the audio, then the end
    assert all(e["session"] == "a" for e in events[2:])


def test_a_refresh_happens_when_nothing_is_waiting():
    run = Run()

    class Refreshing(FakeEngine):
        def transcribe(self, audio, prompt, *, fast=False):
            if fast:
                run.inbox.put_control("eof")  # the end arrives after the yield check
            return super().transcribe(audio, prompt, fast=fast)

    run.engine = Refreshing()
    run.command(cmd="start", session="a")
    run.audio(29)
    assert run.worker.run() == 0
    events = run.events
    assert kinds(events)[:3] == ["status", "status", "final"]
    assert kinds(events)[3] == "provisional"


def test_a_start_finishes_the_previous_session_first():
    run = Run()
    run.command(cmd="start", session="a")
    run.audio(2, 1)
    run.command(cmd="start", session="b")
    run.audio(2, 2)
    run.command(cmd="finish", session="b")
    events = run.run()
    assert [(e["event"], e["session"]) for e in events[2:]] == [
        ("final", "a"), ("finished", "a"), ("final", "b"), ("finished", "b")]


def test_the_model_loads_once_at_the_first_start():
    loads = []
    run = Run(load=lambda: loads.append(1) or FakeEngine())
    run.command(cmd="start", session="a")
    run.command(cmd="finish", session="a")
    run.command(cmd="start", session="b")
    run.command(cmd="cancel", session="b")
    events = run.run()
    assert len(loads) == 1
    assert kinds(events) == ["status", "status", "finished"]


def test_a_failed_load_reports_the_reason_and_the_next_start_tries_again():
    attempts = []

    def load():
        attempts.append(1)
        if len(attempts) == 1:
            raise FileNotFoundError("Whisper model files missing: model.bin")
        return FakeEngine()

    run = Run(load=load)
    run.command(cmd="start", session="a")
    run.audio(2)  # belongs to the dropped session
    run.command(cmd="start", session="b")
    run.audio(2)
    run.command(cmd="finish", session="b")
    events = run.run()
    assert events[:2] == [
        {"event": "status", "state": "loading"},
        {"event": "error", "session": "a", "message": "Dictation could not start: Whisper model files missing: model.bin"},
    ]
    assert kinds(events[2:]) == ["status", "status", "final", "finished"]
    assert len(attempts) == 2


def test_audio_that_arrives_while_the_model_loads_is_kept():
    run = Run()

    def load():  # the audio and the finish arrive during the load
        run.audio(2)
        run.command(cmd="finish", session="a")
        run.inbox.put_control("eof")
        return run.engine

    run.worker.load_engine = load
    run.command(cmd="start", session="a")
    assert run.worker.run() == 0
    assert kinds(run.events) == ["status", "status", "final", "finished"]


def test_dictation_that_falls_more_than_a_minute_behind_stops():
    run = Run()
    run.command(cmd="start", session="a")
    for _ in range(61):
        run.audio(1)
    run.command(cmd="finish", session="a")
    events = run.run()
    assert events[2:] == [{"event": "error", "session": "a", "message": "Dictation fell behind and stopped."}]


def test_audio_queued_during_a_long_load_counts_towards_the_minute():
    run = Run()

    def load():
        for _ in range(61):
            run.audio(1)
        run.inbox.put_control("eof")
        return run.engine

    run.worker.load_engine = load
    run.command(cmd="start", session="a")
    assert run.worker.run() == 0
    assert run.events[2:] == [{"event": "error", "session": "a", "message": "Dictation fell behind and stopped."}]


def test_a_minute_of_audio_is_not_too_much():
    run = Run()
    run.command(cmd="start", session="a")
    for _ in range(60):
        run.audio(1)
    run.command(cmd="finish", session="a")
    assert "error" not in kinds(run.run())


def test_an_unexpected_failure_names_only_the_exception_type_and_drops_the_session():
    class Broken(FakeEngine):
        def transcribe(self, audio, prompt, *, fast=False):
            raise RuntimeError("the words were s0 s1")

    run = Run(engine=Broken())
    run.command(cmd="start", session="a")
    run.audio(2)
    run.command(cmd="finish", session="a")
    run.command(cmd="start", session="b")  # the worker is still alive
    events = run.run()
    assert events[2:] == [{"event": "error", "session": "a", "message": "Dictation stopped: RuntimeError"}]


def test_cancel_and_audio_after_the_end_say_nothing():
    run = Run()
    run.command(cmd="start", session="a")
    run.audio(2)
    run.command(cmd="cancel", session="a")
    run.audio(2)
    run.command(cmd="finish", session="a")
    assert kinds(run.run()) == ["status", "status"]
