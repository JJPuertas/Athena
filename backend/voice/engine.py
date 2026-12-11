"""The dictation engine: Whisper large-v3 run locally with faster-whisper.

The model loads from a local folder only (local_files_only, HF_HUB_OFFLINE=1),
on the GPU in float16. CUDA needs cuBLAS, found through cuda_dir. If loading or
the warm-up fails, the engine falls back to the processor in int8 and turns the
provisional layer off, since the processor is too slow for it.

Final text: beam 5 without a prompt, with Whisper's default temperatures, as
measured. Provisional text: one greedy pass (beam 1, temperature 0, no
fallback) with the text already written as prompt. Both run in Spanish with
Whisper's own VAD filter and without conditioning on previous text, and never
with hotwords.
"""

from __future__ import annotations

import os
from pathlib import Path

import numpy as np

from backend.voice.session import Engine
from backend.voice.windows import SAMPLE_RATE

MODEL_FILES = ("config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json")
MODEL_REVISION = "edaa852ec7e145841d8ffdb056a99866b5f0a478"

VAD_MIN_SILENCE_MS = 600
VAD_SPEECH_PAD_MS = 200


class WhisperEngine(Engine):
    def __init__(self, model, device: str, dll_directory=None, fallback_reason: str | None = None) -> None:
        self._model = model
        self.device = device
        self.provisional_enabled = device == "cuda"
        self._dll_directory = dll_directory  # keeps cuBLAS on the DLL search path
        self.fallback_reason = fallback_reason  # repr() of the CUDA failure, if any

    @classmethod
    def load(cls, model_dir: Path, cuda_dir: Path | None) -> WhisperEngine:
        model_dir = Path(model_dir)
        missing = [name for name in MODEL_FILES if not (model_dir / name).is_file()]
        if missing:
            raise FileNotFoundError(f"Whisper model files missing: {', '.join(missing)}")
        os.environ["HF_HUB_OFFLINE"] = "1"
        from faster_whisper import WhisperModel

        noise = (np.random.default_rng(0).standard_normal(SAMPLE_RATE) * 0.01).astype(np.float32)
        dll_directory = reason = None
        try:
            if cuda_dir is not None:
                dll_directory = os.add_dll_directory(str(cuda_dir))
                _put_first_on_path(str(cuda_dir))
            model = WhisperModel(str(model_dir), device="cuda", compute_type="float16", local_files_only=True)
            _warm_up(model, noise)
            engine = cls(model, "cuda", dll_directory)
        except Exception as exc:
            model = None  # free the GPU before loading on the processor
            reason = repr(exc)
        if reason is not None:
            model = WhisperModel(str(model_dir), device="cpu", compute_type="int8", local_files_only=True)
            engine = cls(model, "cpu", dll_directory, fallback_reason=reason)
        engine.speech(noise)  # start Silero now, so the first refresh does not wait for it
        return engine

    def transcribe(self, audio: np.ndarray, prompt: str | None, *, fast: bool = False) -> str:
        options = dict(
            language="es",
            beam_size=1 if fast else 5,
            vad_filter=True,
            condition_on_previous_text=False,
            initial_prompt=prompt or None,
        )
        if fast:
            options["temperature"] = 0.0  # one greedy pass: never fall back to sampling
        segments, _ = self._model.transcribe(audio, **options)
        return " ".join(segment.text.strip() for segment in segments).strip()

    def speech(self, audio: np.ndarray) -> list[tuple[int, int]]:
        from faster_whisper.vad import VadOptions, get_speech_timestamps

        options = VadOptions(min_silence_duration_ms=VAD_MIN_SILENCE_MS, speech_pad_ms=VAD_SPEECH_PAD_MS)
        return [(int(t["start"]), int(t["end"])) for t in get_speech_timestamps(audio, options)]


def _put_first_on_path(folder: str) -> None:
    """Prepend folder to PATH unless PATH already lists it."""
    def same(entry: str) -> str:
        return os.path.normcase(os.path.normpath(entry))

    path = os.environ.get("PATH", "")
    if same(folder) not in {same(entry) for entry in path.split(os.pathsep) if entry}:
        os.environ["PATH"] = folder + os.pathsep + path if path else folder


def _warm_up(model, noise: np.ndarray) -> None:
    """Transcribe the noise, consuming the segments, so CUDA fails here and not mid-dictation."""
    segments, _ = model.transcribe(noise, language="es", vad_filter=False)
    for _ in segments:
        pass
