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


class Sentence(FakeEngine):
    """Hears the same sentence in any audio with speech."""

    def __init__(self, text):
        super().__init__()
        self.text = text

    def transcribe(self, audio, prompt, *, fast=False):
        super().transcribe(audio, prompt, fast=fast)
        return self.text if np.any(audio != 0) else ""


def add_all(session, audio):
    pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
    for i in range(0, len(pcm), 3200):
        session.add_audio(pcm[i:i + 3200])


def silence(seconds):
    return np.zeros(int(seconds * SR), dtype=np.float32)


def finals(events):
    return [e["text"] for e in events if e["type"] == "final"]


def fast_calls(engine):
    return [(length, prompt) for length, prompt, fast in engine.calls if fast]


def test_one_step_shows_the_open_chunk_as_provisional_text():
    session = DictationSession(FakeEngine())
    add_all(session, speech_audio(0, 5))
    assert session.step() == [{"type": "provisional", "text": "s0 s1 s2 s3 s4"}]


def test_a_pause_closes_a_chunk_that_is_transcribed_once_and_prompts_the_open_one():
    engine = FakeEngine()
    run(DictationSession(engine), np.concatenate([speech_audio(0, 2), silence(1), speech_audio(3, 7)]))
    calls = fast_calls(engine)
    assert calls.count((2 * SR, "")) == 1  # the closed chunk, 0-2 s
    after = calls[calls.index((2 * SR, "")) + 1:]
    assert after and all(prompt == "s0 s1" for _, prompt in after)


def test_provisional_text_never_repeats_final_words():
    engine = FakeEngine()
    events = run(DictationSession(engine), np.concatenate([speech_audio(0, 15), silence(1), speech_audio(16, 31)]))
    finalized, checked = set(), 0
    for event in events:
        if event["type"] == "final":
            finalized |= set(event["text"].split())
        elif event["type"] == "provisional" and finalized:
            assert not finalized & set(event["text"].split())
            checked += 1
    assert checked
    assert all((prompt is None and not fast) or (isinstance(prompt, str) and fast) for _, prompt, fast in engine.calls)


def test_forced_cuts_drop_the_period_and_continue_in_lowercase():
    events = run(DictationSession(Sentence("Hola mundo.")), speech_audio(0, 50))
    assert finals(events) == ["Hola mundo", "hola mundo", "hola mundo."]


def test_a_correction_keeps_its_capital_after_a_forced_cut():
    events = run(DictationSession(Sentence("Hola mundo."), [("hola", "Proyecto")]), speech_audio(0, 50))
    assert finals(events) == ["Proyecto mundo", "Proyecto mundo", "Proyecto mundo."]


def test_an_ordinary_word_after_a_forced_cut_is_lowercased_even_if_a_correction_capitalizes_it():
    events = run(DictationSession(Sentence("La casa."), [("la liga", "La Liga")]), speech_audio(0, 50))
    assert finals(events) == ["La casa", "la casa", "la casa."]


def test_a_short_chunk_closes_after_12_s_of_speech_and_is_transcribed_once():
    engine = FakeEngine()
    run(DictationSession(engine), np.concatenate([silence(0.5), speech_audio(0, 16)]))  # speech from 0.5 s
    calls = fast_calls(engine)
    assert calls.count((12 * SR, "")) == 1  # the closed chunk, 0.5-12.5 s
    first_twelve = " ".join(f"s{k}" for k in range(12))
    # The open chunk starts at 12.5 s: refreshes at 13.5, 15.0 and 16.5 s transcribe 1.0, 2.5 and 4.0 s.
    assert [length for length, prompt in calls if prompt == first_twelve] == [SR, int(2.5 * SR), 4 * SR]


class CountingVad(FakeEngine):
    def __init__(self):
        super().__init__()
        self.speech_calls = 0

    def speech(self, audio):
        self.speech_calls += 1
        return super().speech(audio)


def test_step_runs_the_vad_only_when_a_window_or_a_refresh_can_follow():
    gpu, cpu = CountingVad(), CountingVad()
    cpu.provisional_enabled = False
    pcm = (speech_audio(0, 10) * 32767).astype("<i2").tobytes()
    for engine in (gpu, cpu):
        session = DictationSession(engine)
        for i in range(0, len(pcm), 3200):  # 100 steps
            session.add_audio(pcm[i:i + 3200])
            session.step()
    assert gpu.speech_calls <= 10  # one per provisional refresh
    assert cpu.speech_calls == 0
