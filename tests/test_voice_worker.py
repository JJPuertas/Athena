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

from backend.voice.engine import WhisperEngine
from backend.voice.fake import FakeEngine
from backend.voice.session import DictationSession
from backend.voice.worker import Inbox, Worker, make_loader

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
        self.raw = []  # every event line read so far, as bytes
        self._pump_thread = threading.Thread(target=self._pump, daemon=True)
        self._pump_thread.start()

    def _pump(self):
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def dispose(self):
        """Kill the process and close every pipe, whatever the test did."""
        self.proc.kill()
        self.proc.wait()
        self._pump_thread.join(timeout=TIMEOUT)
        for pipe in (self.proc.stdin, self.proc.stdout):
            pipe.close()

    def send(self, data):
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def event(self):
        line = self.lines.get(timeout=TIMEOUT)
        assert line is not None, "the worker closed stdout"
        self.raw.append(line)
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
        process.dispose()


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


def test_end_of_file_cancels_the_active_session_and_exits_cleanly(worker):
    worker.send(start("a") + frame(2, pcm(3)))
    assert worker.event()["state"] == "loading" and worker.event()["state"] == "ready"
    assert worker.close() == 0  # stdin closes with the session still active
    # The end of the input cancels it: no final, no finished, no error.
    assert {e["event"] for e in worker.rest()} <= {"provisional"}


def test_cancel_says_nothing_and_discards_the_audio(worker):
    worker.send(start("a") + frame(2, pcm(3)) + command(cmd="cancel", session="a") + command(cmd="finish", session="a"))
    assert worker.close() == 0
    assert {e["event"] for e in worker.rest()} <= {"status", "provisional"}


def test_shutdown_exits_cleanly_without_closing_stdin(worker):
    worker.send(start("a") + frame(2, pcm(3)) + command(cmd="shutdown"))
    assert worker.proc.wait(timeout=TIMEOUT) == 0
    assert {e["event"] for e in worker.rest()} <= {"status", "provisional"}


def test_events_are_utf8_lines_even_when_non_ascii(worker):
    worker.send(start("a", [("s0", "año")]) + frame(2, pcm(2)) + command(cmd="finish", session="a"))
    events = worker.events_until({"event": "finished", "session": "a"})
    final = next(line for line, event in zip(worker.raw, events) if event["event"] == "final")
    assert "año".encode("utf-8") in final  # UTF-8 on the wire, not an escape
    assert json.loads(final)["text"] == "año"


def test_a_library_printing_to_stdout_cannot_corrupt_the_protocol():
    code = (
        "import os\n"
        "from backend.voice import fake, worker\n"
        "said = fake.FakeEngine.transcribe\n"
        "def noisy(self, *a, **k):\n"
        "    print('NOISE FROM A LIBRARY')\n"
        "    os.write(1, b'NOISE FROM A C LIBRARY\\n')\n"  # straight to fd 1, as native code does
        "    return said(self, *a, **k)\n"
        "fake.FakeEngine.transcribe = noisy\n"
        "raise SystemExit(worker.main([]))\n"
    )
    process = Process(code=code)
    try:
        process.send(start("a") + frame(2, pcm(2)) + command(cmd="finish", session="a"))
        events = process.events_until({"event": "finished", "session": "a"})  # every line parsed as JSON
        assert any(e["event"] == "final" for e in events)
        assert b"NOISE" not in b"".join(process.raw)
    finally:
        process.dispose()


def test_self_check_reports_faster_whisper_and_the_vad():
    pytest.importorskip("faster_whisper")
    process = Process(args=("--self-check",))
    try:
        event = process.event()
        assert event["event"] == "selfcheck" and event["ok"] is True and event["vad_asset"] is True
        assert event["faster_whisper"]
        assert process.proc.wait(timeout=TIMEOUT) == 0
    finally:
        process.dispose()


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


def test_audio_still_queued_counts_towards_the_minute(monkeypatch):
    run = Run()
    added = []
    add_audio = DictationSession.add_audio
    monkeypatch.setattr(DictationSession, "add_audio", lambda self, data: (added.append(len(data)), add_audio(self, data))[1])

    def load():  # 61 s arrive while the model loads, behind the start and one second of audio
        for _ in range(61):
            run.audio(1)
        run.inbox.put_control("eof")
        return run.engine

    run.worker.load_engine = load
    run.command(cmd="start", session="a")
    run.audio(1)
    assert run.worker.run() == 0
    assert run.events[2:] == [{"event": "error", "session": "a", "message": "Dictation fell behind and stopped."}]
    assert added == [len(pcm(1))]  # one second in the session: only the queued 61 s can have tripped it


class LoaderEnvironment:
    """make_loader reads the environment: start from a clean one and record what reaches the engine."""

    def __init__(self, monkeypatch):
        for name in ("ATHENA_VOICE_FAKE_ENGINE", "ATHENA_VOICE_MODEL_DIR", "ATHENA_VOICE_CUDA_DIR"):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("HF_HUB_OFFLINE", "0")  # restored afterwards; the loader must set it to 1
        self.monkeypatch, self.loads = monkeypatch, []
        monkeypatch.setattr(WhisperEngine, "load", classmethod(lambda cls, model, cuda: self.loads.append((model, cuda)) or "engine"))


def test_the_loader_takes_the_model_and_cuda_folders_from_the_voice_folder(tmp_path, monkeypatch):
    env = LoaderEnvironment(monkeypatch)
    assert make_loader(tmp_path)() == "engine"
    assert os.environ["HF_HUB_OFFLINE"] == "1"
    (tmp_path / "cuda").mkdir()  # the CUDA folder is used only when it exists
    make_loader(tmp_path)()
    assert env.loads == [(tmp_path / "model", None), (tmp_path / "model", tmp_path / "cuda")]


def test_the_loader_prefers_the_environment_folders(tmp_path, monkeypatch):
    env = LoaderEnvironment(monkeypatch)
    cuda = tmp_path / "somewhere-else"
    cuda.mkdir()
    monkeypatch.setenv("ATHENA_VOICE_MODEL_DIR", str(tmp_path / "other-model"))
    monkeypatch.setenv("ATHENA_VOICE_CUDA_DIR", str(cuda))
    make_loader(tmp_path / "voice")()
    monkeypatch.setenv("ATHENA_VOICE_CUDA_DIR", str(tmp_path / "missing"))
    make_loader(None)()  # no voice folder is needed when the model folder is given
    assert env.loads == [(tmp_path / "other-model", cuda), (tmp_path / "other-model", None)]


def test_the_loader_says_so_when_no_voice_folder_is_set(monkeypatch):
    LoaderEnvironment(monkeypatch)
    with pytest.raises(FileNotFoundError, match="voice folder is not set"):
        make_loader(None)()


def test_the_fake_engine_is_used_when_asked_for(monkeypatch):
    LoaderEnvironment(monkeypatch)
    monkeypatch.setenv("ATHENA_VOICE_FAKE_ENGINE", "1")
    assert make_loader(None)().device == "fake"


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


@pytest.mark.parametrize("operation", ["step", "finish"])
def test_worker_delivers_a_final_before_a_later_failure(operation):
    class Fragile(FakeEngine):
        def transcribe(self, audio, prompt, *, fast=False):
            if self.calls:
                run.inbox.put_control("eof")
                raise RuntimeError("private")
            return super().transcribe(audio, prompt, fast=fast)

    run = Run(engine=Fragile())
    run.command(cmd="start", session="a")
    if operation == "step":
        run.audio(30)
        assert run.worker.run() == 0
    else:
        run.audio(45)
        run.command(cmd="finish", session="a")
        run.run()
    assert kinds(run.events)[2:] == ["final", "error"]
    assert run.events[2]["text"] == "s0"
    assert "private" not in run.events[3]["message"]


@pytest.mark.parametrize("seconds", [59, 75])
def test_load_limits_only_the_session_that_falls_behind(seconds):
    run = Run()
    pending = []

    def load():
        run.command(cmd="finish", session="a")
        run.command(cmd="start", session="b")
        for _ in range(seconds):
            run.audio(1, 2)
        pending.append(run.inbox.audio_seconds_waiting())
        run.command(cmd="finish", session="b")
        run.command(cmd="start", session="c")
        run.audio(1, 3)
        run.command(cmd="finish", session="c")
        run.inbox.put_control("eof")
        return run.engine

    run.worker.load_engine = load
    run.command(cmd="start", session="a")
    run.audio(2)
    assert run.worker.run() == 0
    assert pending[0] <= 60
    assert [(e["session"], e["event"]) for e in run.events[2:4]] == [("a", "final"), ("a", "finished")]
    b = kinds([e for e in run.events if e.get("session") == "b"])
    assert b == (["error"] if seconds > 60 else ["final", "final", "final", "finished"])
    assert run.events[-2]["text"] == "s2"
    assert run.events[-1] == {"session": "c", "event": "finished"}


def test_a_pipe_read_error_exits_with_a_redacted_protocol_error():
    from backend.voice.worker import read_into

    class BrokenInput:
        def read(self, size):
            raise OSError("private input")

    inbox, events = Inbox(), []
    read_into(inbox, BrokenInput())
    assert Worker(inbox, events.append, FakeEngine).run() == 2
    assert events == [{"event": "error", "session": None, "message": "The input failed: OSError."}]
