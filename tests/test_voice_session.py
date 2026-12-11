import pytest

np = pytest.importorskip("numpy")

from backend.voice.fake import FakeEngine
from backend.voice.session import PROVISIONAL_EVERY_S, DictationSession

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


def test_finish_sends_28_5_s_of_continuous_speech_as_one_final():
    engine = FakeEngine()
    session = DictationSession(engine)
    add_all(session, speech_audio(0, 29)[:int(28.5 * SR)])
    assert finals(session.step()) == []  # too short to decide while streaming
    events = session.finish()
    assert [c for c in engine.calls if not c[2]] == [(int(28.5 * SR), None, False)]
    assert session.final_windows == [(0, int(28.5 * SR))] and len(finals(events)) == 1


def test_a_short_chunk_closes_at_a_refresh_once_it_reaches_8_s_and_no_word_is_hidden():
    engine = FakeEngine()
    session = DictationSession(engine)
    audio = np.concatenate([silence(0.5), speech_audio(0, 27)])  # speech from 0.5 s; no window before finish()
    data, per_step, shown = to_pcm(audio), [], []
    for i in range(0, len(data), 3200):
        session.add_audio(data[i:i + 3200])
        before = len(fast_calls(engine))
        events = session.step()
        per_step.append(len(fast_calls(engine)) - before)
        heard = set(FakeEngine().transcribe(decoded(audio)[:(i + 3200) // 2], None).split())
        shown += [(set(e["text"].split()), heard) for e in events if e["type"] == "provisional"]
    calls = fast_calls(engine)
    # Refreshes every 2.5 s. The chunk from 0.5 s closes at the 10 s refresh (9.5 s long), the next one at
    # the 20 s refresh (10 s long): each is transcribed once, and its text prompts the new open chunk.
    assert [length for length, _ in calls if length >= 8 * SR] == [int(9.5 * SR), 10 * SR]
    assert max(length for length, _ in calls) <= int(10.5 * SR)
    assert calls[4] == (int(2.5 * SR), " ".join(f"s{k}" for k in range(10)))
    assert max(per_step) == 1  # one fast call per refresh in steady speech
    assert len(shown) == 11 and all(words == heard for words, heard in shown)  # no word hidden


CUT_AUDIO = lambda: np.concatenate([speech_audio(0, 15), silence(1), speech_audio(16, 40)])


def step_until_a_final(session, audio, should_yield=None):
    """Feed 100 ms blocks with a step after each; return the first step's events with a final, and the samples fed."""
    data = to_pcm(audio)
    for i in range(0, len(data), 3200):
        session.add_audio(data[i:i + 3200])
        events = session.step(should_yield=should_yield)
        if finals(events):
            return events, (i + 3200) // 2
    raise AssertionError("no final while streaming")


def leftover_words(session, audio, fed):
    return set(FakeEngine().transcribe(decoded(audio)[session.final_windows[-1][1]:fed], None).split())


def test_a_step_that_cuts_a_final_refreshes_the_provisional_text_in_the_same_step():
    session, audio = DictationSession(FakeEngine()), CUT_AUDIO()
    events, fed = step_until_a_final(session, audio)  # the window (0, 15 s) is cut at 28.9 s, between refreshes
    assert [e["type"] for e in events] == ["final", "provisional"]
    assert set(events[1]["text"].split()) == leftover_words(session, audio, fed)


def test_a_cut_step_that_must_yield_sends_the_finals_alone_and_the_next_step_refreshes():
    session, audio = DictationSession(FakeEngine()), CUT_AUDIO()
    events, fed = step_until_a_final(session, audio, should_yield=lambda: True)
    assert [e["type"] for e in events] == ["final"]
    events = session.step()  # no new audio, and the refresh timer has not run out
    assert [e["type"] for e in events] == ["provisional"]
    assert set(events[0]["text"].split()) == leftover_words(session, audio, fed)


class EmptyFirstFinal(FakeEngine):
    """Hears nothing in the first final window, as if Whisper's VAD filter had emptied it."""

    def __init__(self):
        super().__init__()
        self.finals = 0

    def transcribe(self, audio, prompt, *, fast=False):
        text = super().transcribe(audio, prompt, fast=fast)
        if not fast:
            self.finals += 1
            return "" if self.finals == 1 else text
        return text


def test_a_window_with_empty_text_is_recorded_without_a_final_event():
    session = DictationSession(EmptyFirstFinal())
    events = run(session, np.concatenate([speech_audio(0, 15), silence(1), speech_audio(16, 30)]))
    assert session.final_windows == [(0, 15 * SR), (16 * SR, 30 * SR)]
    assert finals(events) == [" ".join(f"s{k}" for k in range(16, 30))]


class CountingVad(FakeEngine):
    def __init__(self):
        super().__init__()
        self.speech_calls = 0
        self.speech_lengths = []

    def speech(self, audio):
        self.speech_calls += 1
        self.speech_lengths.append(len(audio))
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


def to_pcm(audio):
    return (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()


def decoded(audio):
    """The audio as the session receives it."""
    return np.frombuffer(to_pcm(audio), dtype="<i2").astype(np.float32) / 32768


def historical(audio):
    """The measured windows (ventanas_historicas): the whole recording at once, with FakeEngine's VAD."""
    out, ini, fin = [], None, None
    for start, end in FakeEngine().speech(audio):
        if ini is None:
            ini, fin = start, end
        elif end - ini <= 28 * SR:
            fin = end
        else:
            out.append((ini, fin))
            ini, fin = start, end
        while fin - ini > 28 * SR:
            v = audio[ini + 20 * SR: ini + 28 * SR]
            energy = [float(np.mean(v[k:k + 1600] ** 2)) for k in range(0, len(v) - 1600, 160)]
            cut = ini + 20 * SR + int(np.argmin(energy)) * 160 + 800
            out.append((ini, cut))
            ini = cut
    if ini is not None:
        out.append((ini, fin))
    return out


def test_a_window_is_finalized_during_a_long_silence():
    audio = np.concatenate([speech_audio(0, 15), silence(1), speech_audio(16, 24), silence(30)])
    session = DictationSession(FakeEngine())
    data, arrivals = to_pcm(audio), []
    for i in range(0, len(data), 3200):
        session.add_audio(data[i:i + 3200])
        if finals(session.step()):
            arrivals.append((i + 3200) // 2)  # samples received so far
    assert session.finish() == [{"type": "finished"}]
    assert len(arrivals) == 1 and 24 * SR < arrivals[0] < len(audio)  # during the silence
    assert session.final_windows == historical(decoded(audio)) == [(0, 24 * SR)]


SCENARIOS = {
    "continuous": lambda: speech_audio(0, 70),
    "pauses": lambda: np.concatenate([speech_audio(0, 3), silence(1), speech_audio(4, 7), silence(1), speech_audio(8, 15), silence(1), speech_audio(16, 45)]),
    "speech then a long silence": lambda: np.concatenate([speech_audio(0, 15), silence(1), speech_audio(16, 24), silence(30)]),
    "long pause mid-way": lambda: np.concatenate([speech_audio(0, 10), silence(40), speech_audio(10, 25)]),
    "leading silence": lambda: np.concatenate([silence(2.5), speech_audio(0, 30)]),
    "speech ending at 27.9 s": lambda: np.concatenate([speech_audio(0, 27), np.full(int(0.9 * SR), 0.03, dtype=np.float32), silence(1.5), speech_audio(30, 40)]),
}


@pytest.mark.parametrize("provisional", [True, False])
@pytest.mark.parametrize("scenario", SCENARIOS)
def test_streamed_windows_are_the_historical_ones(scenario, provisional):
    audio = SCENARIOS[scenario]()
    engine = FakeEngine(); engine.provisional_enabled = provisional
    session = DictationSession(engine); run(session, audio)
    assert session.final_windows == historical(decoded(audio))


@pytest.mark.parametrize("provisional", [True, False])
def test_the_window_after_a_forced_cut_starts_at_the_cut_even_in_a_short_pause(provisional):
    audio = speech_audio(0, 60)
    audio[int(22.0 * SR):int(22.4 * SR)] = 0  # the first window's quietest point, too short to split the speech
    engine = FakeEngine(); engine.provisional_enabled = provisional
    session = DictationSession(engine); run(session, audio)
    expected = [(0, int(22.05 * SR)), (int(22.05 * SR), int(42.1 * SR)), (int(42.1 * SR), 60 * SR)]
    assert historical(decoded(audio)) == expected
    assert session.final_windows == expected


@pytest.mark.parametrize("provisional", [True, False])
def test_ten_minutes_of_silence_keep_the_buffer_and_the_vad_small(provisional):
    engine = CountingVad(); engine.provisional_enabled = provisional
    session = DictationSession(engine)
    for _ in range(6000):  # 10 minutes in 100 ms blocks
        session.add_audio(bytes(3200))
        assert session.step() == []
    assert session.finish() == [{"type": "finished"}] and engine.calls == []
    kept = int(0.6 * SR) + int(0.2 * SR)  # PAUSE_S + the VAD padding before a possible onset
    if provisional:  # one VAD per refresh (plus finish), over what was kept plus one refresh of new audio
        refresh = int(PROVISIONAL_EVERY_S * SR)
        assert engine.speech_calls <= 6000 * 1600 // refresh + 1 and max(engine.speech_lengths) <= kept + refresh
    else:  # one VAD each time the buffer could hold a window, about every 28 s
        assert engine.speech_calls <= 25 and max(engine.speech_lengths) <= 28 * SR + int(0.6 * SR) + 1600


@pytest.mark.parametrize("provisional", [True, False])
def test_a_forced_cut_followed_by_a_long_silence_keeps_the_buffer_bounded(provisional):
    engine = CountingVad(); engine.provisional_enabled = provisional
    session = DictationSession(engine)
    audio = np.concatenate([speech_audio(0, 29), silence(60)])
    data, after_second = to_pcm(audio), None
    for i in range(0, len(data), 3200):
        session.add_audio(data[i:i + 3200])
        session.step()
        if after_second is None and len(session.final_windows) == 2:
            after_second = engine.speech_calls  # the window that continues the cut is out
            assert not session._at_cut
    assert session.finish() == [{"type": "finished"}]
    assert session.final_windows == historical(decoded(audio)) == [(0, int(20.05 * SR)), (int(20.05 * SR), 29 * SR)]
    assert max(engine.speech_lengths) <= int(28.8 * SR) + 1600  # the window at the cut keeps its silence once
    kept = int(0.6 * SR) + int(0.2 * SR)
    bound = kept + int(PROVISIONAL_EVERY_S * SR) if provisional else 28 * SR + int(0.6 * SR) + 1600
    assert after_second is not None and max(engine.speech_lengths[after_second:]) <= bound  # then the plain-silence bound


@pytest.mark.parametrize("provisional", [True, False])
def test_speech_after_a_long_silence_gets_its_absolute_window(provisional):
    engine = FakeEngine(); engine.provisional_enabled = provisional
    session = DictationSession(engine)
    events = run(session, np.concatenate([silence(300), speech_audio(0, 5)]))
    assert session.final_windows == [(300 * SR, 305 * SR)]
    assert finals(events) == ["s0 s1 s2 s3 s4"]


def test_pending_seconds_counts_the_audio_not_yet_in_a_final_window():
    session = DictationSession(FakeEngine())
    assert session.pending_seconds == 0
    pcm = to_pcm(speech_audio(0, 5))
    session.add_audio(pcm)
    assert session.pending_seconds == 5  # not absorbed yet
    session.step()
    assert session.pending_seconds == 5  # absorbed, still no final window
    session.add_audio(to_pcm(speech_audio(5, 29)))
    session.step()
    assert len(session.final_windows) == 1
    assert session.pending_seconds == 29 - session.final_windows[0][1] / SR
    session.finish()
    assert session.pending_seconds == 0


@pytest.mark.parametrize("length", [29, 29.5])
def test_stop_uses_one_final_window_before_any_streaming_cut(length):
    session = DictationSession(FakeEngine())
    add_all(session, speech_audio(0, 30)[:int(length * SR)])
    assert len(finals(session.finish())) == 1
    assert session.final_windows == [(0, int(length * SR))]


@pytest.mark.parametrize("before", [0, 1])
def test_a_refresh_yields_before_each_fast_call_and_resumes_without_repeating(before):
    engine = FakeEngine()
    session = DictationSession(engine)
    add_all(session, np.concatenate([speech_audio(0, 1), silence(1), speech_audio(1, 3)]))
    assert session.step(should_yield=lambda: len(engine.calls) == before) == []
    assert len(engine.calls) == before
    assert session.step() == [{"type": "provisional", "text": "s0 s1 s2"}]
    assert len(engine.calls) == 2


def test_a_slow_final_refreshes_with_the_audio_that_arrived_during_inference(monkeypatch):
    import backend.voice.session as sessions

    now = [0.0]

    class SlowFinal(FakeEngine):
        def transcribe(self, audio, prompt, *, fast=False):
            if not fast:
                now[0] += PROVISIONAL_EVERY_S
            return super().transcribe(audio, prompt, fast=fast)

    monkeypatch.setattr(sessions, "monotonic", lambda: now[0], raising=False)
    session, audio = DictationSession(SlowFinal()), CUT_AUDIO()
    events, fed = step_until_a_final(session, audio, should_yield=lambda: False)
    assert [event["type"] for event in events] == ["final"]
    session.add_audio(to_pcm(audio[fed:]))
    refreshed = session.step()
    assert [event["type"] for event in refreshed] == ["provisional"]
    assert set(refreshed[0]["text"].split()) == leftover_words(session, audio, len(audio))
