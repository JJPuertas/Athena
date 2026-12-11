import os
import sys
import types
import wave
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")

from backend.voice.engine import MODEL_FILES, WhisperEngine

needs_model = pytest.mark.skipif(not os.environ.get("ATHENA_VOICE_MODEL_DIR"), reason="needs the Whisper model")

FIXTURE = Path(__file__).parent / "fixtures" / "voice-es-synthetic.wav"


def cuda_from_env():
    cuda = os.environ.get("ATHENA_VOICE_CUDA_DIR")
    return Path(cuda) if cuda else None


def read_wav(path):
    with wave.open(str(path), "rb") as wav:
        assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (16_000, 1, 2)
        return np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(np.float32) / 32768


@needs_model
def test_transcribes_spanish_with_english_terms():
    engine = WhisperEngine.load(Path(os.environ["ATHENA_VOICE_MODEL_DIR"]), cuda_from_env())
    text = engine.transcribe(read_wav(FIXTURE), None).lower()
    for term in ("commit", "develop", "pull request", "github"):
        assert term in text


@needs_model
def test_silence_has_no_speech_and_no_text():
    engine = WhisperEngine.load(Path(os.environ["ATHENA_VOICE_MODEL_DIR"]), cuda_from_env())
    silence = np.zeros(30 * 16_000, dtype=np.float32)
    assert engine.speech(silence) == [] and engine.transcribe(silence, None) == ""


@needs_model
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
    engine.transcribe(audio, "Hola, quiero que hagas un commit.", fast=True)
    fast, final, prompted = seen
    assert fast["beam_size"] == 1 and fast["temperature"] == 0.0 and fast["initial_prompt"] is None
    assert final["beam_size"] == 5 and "temperature" not in final and final["initial_prompt"] is None
    assert prompted["initial_prompt"] == "Hola, quiero que hagas un commit." and prompted["temperature"] == 0.0
    for options in (fast, final, prompted):
        assert options["language"] == "es" and options["vad_filter"] and not options["condition_on_previous_text"]
        assert "hotwords" not in options


def test_missing_model_file_is_reported(tmp_path):
    with pytest.raises(FileNotFoundError):
        WhisperEngine.load(tmp_path, None)


class StubModel:
    """Stands in for faster_whisper.WhisperModel; CUDA fails when fail_cuda is set."""

    fail_cuda = True
    warmed = []

    def __init__(self, path, *, device, compute_type, local_files_only):
        if device == "cuda" and self.fail_cuda:
            raise RuntimeError("no CUDA device")
        self.device, self.compute_type = device, compute_type

    def transcribe(self, audio, **options):
        self.warmed.append(audio)
        return iter(()), None


def stub_faster_whisper(monkeypatch, fail_cuda):
    """Install a fake faster_whisper module; return the audio the VAD stub receives."""
    vad_calls = []
    vad = types.ModuleType("faster_whisper.vad")
    vad.VadOptions = lambda **options: options
    vad.get_speech_timestamps = lambda audio, options: vad_calls.append(audio) or []
    module = types.ModuleType("faster_whisper")
    module.WhisperModel, module.vad = type("Model", (StubModel,), {"fail_cuda": fail_cuda, "warmed": []}), vad
    monkeypatch.setitem(sys.modules, "faster_whisper", module)
    monkeypatch.setitem(sys.modules, "faster_whisper.vad", vad)
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")  # restored after the test
    monkeypatch.setenv("PATH", os.environ.get("PATH", ""))
    return module.WhisperModel, vad_calls


def model_folder(tmp_path):
    for name in MODEL_FILES:
        (tmp_path / name).write_bytes(b"")
    return tmp_path


def test_a_cuda_failure_falls_back_to_the_processor_and_keeps_the_reason(monkeypatch, tmp_path):
    stub_faster_whisper(monkeypatch, fail_cuda=True)
    engine = WhisperEngine.load(model_folder(tmp_path), None)
    assert engine.device == "cpu" and engine.provisional_enabled is False
    assert engine._model.compute_type == "int8"
    assert engine.fallback_reason == "RuntimeError('no CUDA device')"
    assert os.environ["HF_HUB_OFFLINE"] == "1"


def test_the_warm_up_also_starts_the_vad_on_the_same_noise(monkeypatch, tmp_path):
    model_class, vad_calls = stub_faster_whisper(monkeypatch, fail_cuda=False)
    engine = WhisperEngine.load(model_folder(tmp_path), None)
    assert engine.device == "cuda" and engine.provisional_enabled and engine.fallback_reason is None
    assert len(model_class.warmed) == 1 and len(vad_calls) == 1
    assert len(vad_calls[0]) == 16_000 and np.array_equal(vad_calls[0], model_class.warmed[0])


def test_the_cuda_folder_goes_first_on_path_only_once(monkeypatch, tmp_path):
    stub_faster_whisper(monkeypatch, fail_cuda=False)
    monkeypatch.setattr(os, "add_dll_directory", lambda folder: ("dll", folder), raising=False)
    folder, cuda = model_folder(tmp_path), tmp_path / "cuda"
    cuda.mkdir()
    monkeypatch.setenv("PATH", os.pathsep.join(["first", "second"]))
    for _ in range(2):
        engine = WhisperEngine.load(folder, cuda)
    assert os.environ["PATH"].split(os.pathsep) == [str(cuda), "first", "second"]
    assert engine._dll_directory == ("dll", str(cuda))
    monkeypatch.setenv("PATH", os.pathsep.join(["first", str(cuda) + os.sep]))  # already there, spelled otherwise
    WhisperEngine.load(folder, cuda)
    assert os.environ["PATH"].split(os.pathsep) == ["first", str(cuda) + os.sep]
