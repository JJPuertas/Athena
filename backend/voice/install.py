"""Download the speech model and NVIDIA's cuBLAS the first time voice is turned on.

Standard library only: the installer runs in the backend executable and in
development, and must not pull in numpy or faster-whisper. Partial downloads
survive a kill (Electron cancels by killing the process) and resume with a
Range request. The voice folder holds model/, cuda/, downloads/ and
installed.json; installed.json is written last, so a half install never counts.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import msvcrt
import os
import shutil
import ssl
import sys
import time
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path

from backend.voice.model_info import MODEL_FILES, MODEL_REVISION

CUBLAS_VERSION = "12.9.2.10"
CUBLAS_MEMBERS = ("nvidia/cublas/bin/cublas64_12.dll", "nvidia/cublas/bin/cublasLt64_12.dll")
HEADROOM_BYTES = 1_000_000_000  # free space to keep beyond the download
PROGRESS_EVERY_S = 0.25
CHUNK = 1 << 20
TIMEOUT_S = 30
_MODEL_URL = "https://huggingface.co/Systran/faster-whisper-large-v3/resolve/" + MODEL_REVISION + "/"


@dataclass(frozen=True)
class RemoteFile:
    url: str
    name: str
    size: int
    sha256: str


@dataclass(frozen=True)
class Manifest:
    model: tuple[RemoteFile, ...]
    cublas_wheel: RemoteFile
    cublas_members: tuple[str, ...]


# Sizes and checksums come from the local copy of the model (model.bin also matches the Hugging Face
# LFS sha256 of this revision) and from the PyPI JSON of nvidia-cublas-cu12 12.9.2.10 (win_amd64).
_MODEL_DIGESTS = {
    "config.json": (2_394, "a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9"),
    "model.bin": (3_087_284_237, "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1"),
    "preprocessor_config.json": (340, "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711"),
    "tokenizer.json": (2_480_617, "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca"),
    "vocabulary.json": (1_068_114, "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1"),
}

DEFAULT_MANIFEST = Manifest(
    model=tuple(RemoteFile(_MODEL_URL + name, name, *_MODEL_DIGESTS[name]) for name in MODEL_FILES),
    cublas_wheel=RemoteFile(
        "https://files.pythonhosted.org/packages/20/e2/fc9a0e985249d873150276d5afb02e39a66817fedbf1a385724393e505ed/"
        "nvidia_cublas_cu12-12.9.2.10-py3-none-win_amd64.whl",
        "nvidia_cublas_cu12-12.9.2.10-py3-none-win_amd64.whl",
        553_162_896,
        "623f43027d40d44ceadf0043f002bd25cf353e8f13ce90b9a87057019f560661",
    ),
    cublas_members=CUBLAS_MEMBERS,
)


def _folder_bytes(path: Path) -> int:
    total = 0
    for root, _dirs, names in os.walk(path):
        for name in names:
            if name != ".lock":
                with contextlib.suppress(OSError):
                    total += os.path.getsize(os.path.join(root, name))
    return total


def status(voice_dir: Path) -> dict:
    voice_dir = Path(voice_dir)
    return {"installed": _is_installed(voice_dir), "bytes": _folder_bytes(voice_dir)}


def _is_installed(voice_dir: Path) -> bool:
    try:
        meta = json.loads((voice_dir / "installed.json").read_text("utf-8"))
        if meta["model_revision"] != MODEL_REVISION or not meta["files"]:
            return False
        for entry in meta["files"]:
            if (voice_dir / entry["path"]).stat().st_size != entry["size"]:
                return False
    except (OSError, ValueError, KeyError, TypeError):
        return False
    return True


@contextlib.contextmanager
def _exclusive(voice_dir: Path):
    """Hold voice_dir/.lock. The OS drops the lock if the process dies, so it is never stale."""
    voice_dir.mkdir(parents=True, exist_ok=True)
    handle = open(voice_dir / ".lock", "a+b")
    try:
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise RuntimeError("voice install already running") from None
        try:
            yield
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    finally:
        handle.close()


def remove(voice_dir: Path) -> None:
    voice_dir = Path(voice_dir)
    with _exclusive(voice_dir):
        for name in ("model", "cuda", "downloads"):
            shutil.rmtree(voice_dir / name, ignore_errors=True)
        (voice_dir / "installed.json").unlink(missing_ok=True)


class _Progress:
    def __init__(self, report, total: int) -> None:
        self._report, self.total, self.done, self._last = report, total, 0, 0.0

    def emit(self, name: str, force: bool = False) -> None:
        now = time.monotonic()
        if force or now - self._last >= PROGRESS_EVERY_S:
            self._last = now
            self._report({"event": "progress", "done": self.done, "total": self.total, "file": name})


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def _download(item: RemoteFile, part: Path, progress: _Progress) -> None:
    """Fill part with the file, resuming what is already there, and verify it."""
    have = part.stat().st_size if part.exists() else 0
    if have > item.size:
        part.unlink()
        have = 0
    if have < item.size:
        request = urllib.request.Request(item.url)
        if have:
            request.add_header("Range", f"bytes={have}-")
        context = ssl.create_default_context()
        with urllib.request.urlopen(request, timeout=TIMEOUT_S, context=context) as response:
            if have and response.status == 206:
                mode = "ab"
            else:
                mode = "wb"  # no resume: the server sent everything again
                progress.done -= have
            with open(part, mode) as out:
                while chunk := response.read(CHUNK):
                    out.write(chunk)
                    progress.done += len(chunk)
                    progress.emit(item.name)
    if part.stat().st_size != item.size or _sha256(part) != item.sha256:
        part.unlink(missing_ok=True)
        raise ValueError(f"checksum mismatch: {item.name}")
    progress.emit(item.name, force=True)


def _extract(wheel: Path, members: tuple[str, ...], cuda_dir: Path) -> None:
    cuda_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(wheel) as archive:
        for member in members:
            target = cuda_dir / member.rsplit("/", 1)[1]
            temp = target.with_name(target.name + ".tmp")
            with archive.open(member) as src, open(temp, "wb") as dst:
                shutil.copyfileobj(src, dst, CHUNK)
            os.replace(temp, target)


def install(voice_dir: Path, report, manifest: Manifest = DEFAULT_MANIFEST) -> None:
    voice_dir = Path(voice_dir)
    with _exclusive(voice_dir):
        _install(voice_dir, report, manifest)


def _install(voice_dir: Path, report, manifest: Manifest) -> None:
    model_dir, cuda_dir, downloads = voice_dir / "model", voice_dir / "cuda", voice_dir / "downloads"
    for folder in (model_dir, cuda_dir, downloads):
        folder.mkdir(parents=True, exist_ok=True)
    wheel = manifest.cublas_wheel
    dll_names = [m.rsplit("/", 1)[1] for m in manifest.cublas_members]
    dlls_ready = all((cuda_dir / n).is_file() for n in dll_names)

    def on_disk(item: RemoteFile, final: Path | None) -> int:
        if final is not None and final.is_file() and final.stat().st_size == item.size:
            return item.size
        part = downloads / (item.name + ".part")
        return min(part.stat().st_size, item.size) if part.exists() else 0

    items = [(item, model_dir / item.name) for item in manifest.model]
    items.append((wheel, cuda_dir / dll_names[0] if dlls_ready else None))
    total = sum(item.size for item, _ in items)
    done = sum(on_disk(item, final) for item, final in items)
    needed = total - done + HEADROOM_BYTES
    if shutil.disk_usage(voice_dir).free < needed:
        raise OSError(f"Not enough disk space: {needed / 1e9:.1f} GB needed in {voice_dir}")

    progress = _Progress(report, total)
    progress.done = done
    progress.emit("", force=True)
    for item in manifest.model:
        final = model_dir / item.name
        if final.is_file() and final.stat().st_size == item.size:
            continue  # moved here only after verification
        part = downloads / (item.name + ".part")
        _download(item, part, progress)
        os.replace(part, final)
    if not dlls_ready:
        part = downloads / (wheel.name + ".part")
        _download(wheel, part, progress)
        _extract(part, manifest.cublas_members, cuda_dir)
        part.unlink()

    paths = [f"model/{item.name}" for item in manifest.model] + [f"cuda/{n}" for n in dll_names]
    entries = [{"path": p, "size": (voice_dir / p).stat().st_size} for p in paths]
    meta = {
        "model_revision": MODEL_REVISION,
        "cublas": CUBLAS_VERSION,
        "bytes": sum(e["size"] for e in entries),
        "files": entries,
    }
    temp = voice_dir / "installed.json.tmp"
    temp.write_text(json.dumps(meta), "utf-8")
    os.replace(temp, voice_dir / "installed.json")


def _emit(event: dict) -> None:
    sys.stdout.write(json.dumps(event) + "\n")  # ASCII-only JSON, so it is valid UTF-8 whatever the console
    sys.stdout.flush()


def main(argv: list[str], manifest: Manifest = DEFAULT_MANIFEST) -> int:
    try:
        parser = argparse.ArgumentParser(prog="voice-install")
        parser.add_argument("--voice-dir", required=True)
        args = parser.parse_args(argv)
        install(Path(args.voice_dir), _emit, manifest)
    except SystemExit:
        _emit({"event": "error", "message": "Invalid arguments"})
        return 1
    except Exception as exc:
        _emit({"event": "error", "message": str(exc) or type(exc).__name__})
        return 1
    _emit({"event": "done"})
    return 0
