import os
import wave
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")

from backend.voice.engine import WhisperEngine

pytestmark = pytest.mark.skipif(not os.environ.get("ATHENA_VOICE_MODEL_DIR"), reason="needs the Whisper model")

FIXTURE = Path(__file__).parent / "fixtures" / "voice-es-synthetic.wav"


def cuda_from_env():
    cuda = os.environ.get("ATHENA_VOICE_CUDA_DIR")
    return Path(cuda) if cuda else None


def read_wav(path):
    with wave.open(str(path), "rb") as wav:
        assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (16_000, 1, 2)
        return np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(np.float32) / 32768


def test_transcribes_spanish_with_english_terms():
    engine = WhisperEngine.load(Path(os.environ["ATHENA_VOICE_MODEL_DIR"]), cuda_from_env())
    text = engine.transcribe(read_wav(FIXTURE), None).lower()
    for term in ("commit", "develop", "pull request", "github"):
        assert term in text


def test_silence_has_no_speech_and_no_text():
    engine = WhisperEngine.load(Path(os.environ["ATHENA_VOICE_MODEL_DIR"]), cuda_from_env())
    silence = np.zeros(30 * 16_000, dtype=np.float32)
    assert engine.speech(silence) == [] and engine.transcribe(silence, None) == ""


def test_provisional_calls_are_one_greedy_pass_and_finals_keep_the_measured_options():
    engine = WhisperEngine.load(Path(os.environ["ATHENA_VOICE_MODEL_DIR"]), cuda_from_env())
    seen, transcribe = [], engine._model.transcribe

    def spy(audio, **options):
        seen.append(options)
        return transcribe(audio, **options)

    engine._model.transcribe = spy
    audio = read_wav(FIXTURE)
    engine.transcribe(audio, "", fast=True)
    engine.transcribe(audio, None)
    fast, final = seen
    assert fast["beam_size"] == 1 and fast["temperature"] == 0.0 and fast["initial_prompt"] is None
    assert final["beam_size"] == 5 and "temperature" not in final and final["initial_prompt"] is None
    for options in (fast, final):
        assert options["language"] == "es" and options["vad_filter"] and not options["condition_on_previous_text"]


def test_missing_model_file_is_reported(tmp_path):
    with pytest.raises(FileNotFoundError):
        WhisperEngine.load(tmp_path, None)
