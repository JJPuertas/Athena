import pytest

np = pytest.importorskip("numpy")

from backend.voice.fake import FakeEngine
from backend.voice.session import DictationSession

SR = 16_000


def speech_audio(seconds_from, seconds_to):
    return np.concatenate([np.full(SR, (k + 1) / 1000, dtype=np.float32) for k in range(seconds_from, seconds_to)])


def run(session, audio, step_every=1):
    pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
    events = []
    for n, i in enumerate(range(0, len(pcm), 3200)):  # 100 ms blocks
        session.add_audio(pcm[i:i + 3200])
        if n % step_every == 0: events += session.step()
    return events + session.finish()


def test_continuous_speech_is_finalized_once_without_gaps():
    session = DictationSession(FakeEngine())
    events = run(session, speech_audio(0, 70))
    windows = session.final_windows
    assert windows[0][0] == 0 and windows[-1][1] == 70 * SR
    assert all(a[1] == b[0] for a, b in zip(windows, windows[1:]))       # no gaps or overlaps
    assert all(end - start <= 28 * SR for start, end in windows)
    assert events[-1] == {"type": "finished"}


def test_silence_between_windows_is_dropped():
    audio = np.concatenate([speech_audio(0, 15), np.zeros(SR, dtype=np.float32), speech_audio(16, 30)])
    session = DictationSession(FakeEngine()); run(session, audio)
    assert session.final_windows == [(0, 15 * SR), (16 * SR, 30 * SR)]


def test_silence_only_produces_no_text_and_no_transcription():
    engine = FakeEngine()
    assert run(DictationSession(engine), np.zeros(40 * SR, dtype=np.float32)) == [{"type": "finished"}]
    assert engine.calls == []


def test_finals_use_beam_search_without_prompt_and_provisional_is_fast():
    engine = FakeEngine(); run(DictationSession(engine), speech_audio(0, 30))
    assert any(not fast and prompt is None for _, prompt, fast in engine.calls)
    assert all(fast for n, prompt, fast in engine.calls if prompt is not None)


def test_provisional_runs_once_per_step_even_when_lagging():
    engine = FakeEngine(); session = DictationSession(engine)
    pcm = (speech_audio(0, 5) * 32767).astype("<i2").tobytes()
    for i in range(0, len(pcm), 3200): session.add_audio(pcm[i:i + 3200])
    session.step()
    assert len([c for c in engine.calls if c[2]]) <= 2   # closed chunk + open chunk, once


def test_corrections_apply_to_final_text():
    events = run(DictationSession(FakeEngine(), [("s1", "uno")]), speech_audio(0, 3))
    assert "uno" in " ".join(e["text"] for e in events if e["type"] == "final").split()


def test_cpu_mode_sends_no_provisional_text():
    engine = FakeEngine(); engine.provisional_enabled = False
    assert not [e for e in run(DictationSession(engine), speech_audio(0, 10)) if e["type"] == "provisional"]
