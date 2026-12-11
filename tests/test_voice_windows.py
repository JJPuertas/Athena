import pytest

np = pytest.importorskip("numpy")

from backend.voice.windows import Window, leading_silence, next_window, window_possible

SR = 16_000


def at(s):
    return int(s * SR)


def reported(segments, length, vad):
    """The segments a VAD reports for the first `length` samples; an end of None is still speaking.

    "exact" ends a segment at its last speech sample, like FakeEngine. "silero" reports the
    buffer end until 0.6 s of silence confirm the pause, then the end padded by 0.2 s.
    """
    out = []
    for start, end in segments:
        if start >= length:
            break
        if end is None:
            out.append((start, length))
        elif vad == "exact":
            out.append((start, min(end, length)))
        else:
            out.append((start, end if length >= end - at(0.2) + at(0.6) else length))
    return out


def first_window(audio, segments, vad, until):
    """Grow the buffer 100 ms at a time, as the worker does, until a window is returned."""
    for length in range(at(20), at(until) + 1, at(0.1)):
        window = next_window(audio[:length], reported(segments, length, vad), final=False)
        if window is not None:
            assert window_possible(length)
            return length, window
    return None, None


def test_waits_while_the_window_can_still_grow():
    audio = np.full(at(27.3), 0.1, dtype=np.float32)
    assert next_window(audio, [(at(1), at(27.3))], final=False) is None


def test_closes_at_the_last_segment_that_fits():
    audio = np.full(at(30), 0.1, dtype=np.float32)
    speech = [(at(1), at(15)), (at(15.8), at(24)), (at(24.7), at(30))]
    assert next_window(audio, speech, final=False) == Window(at(1), at(24), False)


def test_long_speech_is_cut_at_the_quietest_point():
    rng = np.random.default_rng(0)
    audio = (rng.standard_normal(at(29)) * 0.1).astype(np.float32)
    audio[at(23): at(23) + 1600] = 0.0
    w = next_window(audio, [(0, at(29))], final=False)
    assert w.forced and w.start == 0 and abs(w.end - (at(23) + 800)) <= 160


def test_the_quietest_point_uses_the_measured_float32_energy():
    # Flat loud audio with one sample 1 LSB quieter: float64 would cut there, the measured float32 energy cannot tell.
    audio = np.full(at(29), 30000 / 32768, dtype=np.float32)
    audio[at(25)] = 29999 / 32768
    assert next_window(audio, [(0, at(29))], final=False) == Window(0, at(20) + 800, True)


def test_at_finish_up_to_29_5_s_of_speech_is_one_window():
    audio = np.full(at(31), 0.1, dtype=np.float32)
    assert next_window(audio[:at(29)], [(0, at(29))], final=True) == Window(0, at(29), False)
    assert next_window(audio[:at(29.5)], [(0, at(29.5))], final=True) == Window(0, at(29.5), False)
    longer = next_window(audio, [(0, at(31))], final=True)
    assert longer.forced and at(20) < longer.end <= at(28)
    assert next_window(audio[:at(29)], [(0, at(29))], final=False).forced  # streaming does not change


def test_a_buffer_that_continues_a_forced_cut_starts_its_window_at_the_cut():
    audio = np.full(at(12), 0.1, dtype=np.float32)
    audio[:at(0.4)] = 0.0  # the cut fell in a pause too short to split the speech
    speech = [(at(0.4), at(12))]
    assert next_window(audio, speech, final=True) == Window(at(0.4), at(12), False)
    assert next_window(audio, speech, final=True, continues_cut=True) == Window(0, at(12), False)


def test_a_forced_cut_after_a_forced_cut_is_measured_from_the_cut():
    audio = np.full(at(30), 0.1, dtype=np.float32)
    audio[:at(0.4)] = 0.0
    audio[at(20.2): at(20.2) + 1600] = 0.01  # quietest frame, but only 19.8 s after the speech starts
    audio[at(22): at(22) + 1600] = 0.02
    assert next_window(audio, [(at(0.4), at(30))], final=True) == Window(at(0.4), at(22) + 800, True)
    assert next_window(audio, [(at(0.4), at(30))], final=True, continues_cut=True) == Window(0, at(20.2) + 800, True)


def test_final_takes_the_rest_up_to_the_last_speech():
    audio = np.zeros(at(12), dtype=np.float32)
    assert next_window(audio, [(at(2), at(5)), (at(6), at(9))], final=True) == Window(at(2), at(9), False)


def test_no_speech_gives_no_window():
    assert next_window(np.zeros(at(40), dtype=np.float32), [], final=True) is None


@pytest.mark.parametrize("vad", ["exact", "silero"])
def test_streaming_keeps_a_segment_that_ends_just_before_the_limit(vad):
    audio = np.full(at(32), 0.1, dtype=np.float32)
    segments = [(0, at(15)), (at(16), at(27.8)), (at(28.5), None)]
    length, window = first_window(audio, segments, vad, until=32)
    assert window == Window(0, at(27.8), False)
    assert length <= at(28.8) + at(0.1)


@pytest.mark.parametrize("vad", ["exact", "silero"])
def test_streaming_never_force_cuts_speech_that_ends_at_27_9_s(vad):
    audio = np.full(at(32), 0.1, dtype=np.float32)
    assert first_window(audio, [(0, at(27.9))], vad, until=32) == (at(28.8) + at(0.1), Window(0, at(27.9), False))
    confirmed = audio[:at(28.6)]
    speech = reported([(0, at(27.9))], len(confirmed), vad)
    assert next_window(confirmed, speech, final=True) == Window(0, at(27.9), False)
    _, window = first_window(audio, [(0, at(27.9)), (at(29.5), None)], vad, until=32)
    assert window == Window(0, at(27.9), False)


@pytest.mark.parametrize("vad", ["exact", "silero"])
def test_a_window_followed_by_a_long_silence_is_decided_during_the_silence(vad):
    audio = np.full(at(40), 0.1, dtype=np.float32)
    segments = [(0, at(15)), (at(16), at(24))]  # then silence: no later segment can fit
    assert first_window(audio, segments, vad, until=40) == (at(28.8) + at(0.1), Window(0, at(24), False))


@pytest.mark.parametrize("vad", ["exact", "silero"])
def test_streaming_still_force_cuts_speech_that_goes_on(vad):
    rng = np.random.default_rng(0)
    audio = (rng.standard_normal(at(29)) * 0.1).astype(np.float32)
    audio[at(23): at(23) + 1600] = 0.0
    length, window = first_window(audio, [(0, None)], vad, until=29)
    assert window.forced and window.start == 0 and abs(window.end - (at(23) + 800)) <= 160
    assert length == at(28.8) + at(0.1)


def test_no_window_is_possible_until_the_limit_and_a_pause_have_passed():
    assert not window_possible(at(28) + at(0.6))
    assert window_possible(at(28) + at(0.6) + 1)


def test_leading_silence_keeps_0_8_s_before_the_first_speech():
    assert leading_silence(at(10), []) == at(10) - at(0.8)
    assert leading_silence(at(10), [(at(5), at(7))]) == at(5) - at(0.8)
    assert leading_silence(at(0.5), []) == 0
    assert leading_silence(at(10), [(at(0.3), at(2))]) == 0


def test_after_a_forced_cut_nothing_is_dropped_while_a_later_segment_could_join_the_window():
    assert leading_silence(at(10), [(at(5), at(7))], continues_cut=True) == 0
    assert leading_silence(at(28.8), [], continues_cut=True) == 0
    assert leading_silence(at(28.8) + 1, [], continues_cut=True) == at(28.8) + 1 - at(0.8)


def test_cut_is_relative_to_the_first_onset_and_handles_a_closed_overshoot():
    audio = np.ones(at(34), dtype=np.float32)
    audio[at(26):at(26.1)] = 0
    assert next_window(audio, [(at(4), at(33))], final=False) == Window(at(4), at(26.05), True)
    assert next_window(audio, [(at(4), at(34))], final=True) == Window(at(4), at(26.05), True)
    assert next_window(audio[:at(4)], [(at(3), at(4))], final=False) is None
