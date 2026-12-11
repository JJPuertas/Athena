import pytest

np = pytest.importorskip("numpy")

from backend.voice.windows import Window, next_window

SR = 16_000


def at(s):
    return int(s * SR)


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


def test_final_takes_the_rest_up_to_the_last_speech():
    audio = np.zeros(at(12), dtype=np.float32)
    assert next_window(audio, [(at(2), at(5)), (at(6), at(9))], final=True) == Window(at(2), at(9), False)


def test_no_speech_gives_no_window():
    assert next_window(np.zeros(at(40), dtype=np.float32), [], final=True) is None
