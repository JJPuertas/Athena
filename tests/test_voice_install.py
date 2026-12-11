import hashlib
import io
import json
import shutil
import threading
import zipfile
from collections import namedtuple
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from backend.voice import install
from backend.voice.install import Manifest, RemoteFile
from backend.voice.model_info import MODEL_FILES, MODEL_REVISION

MEMBERS = ("nvidia/cublas/bin/cublas64_12.dll", "nvidia/cublas/bin/cublasLt64_12.dll")


def build_wheel():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(MEMBERS[0], b"blas" * 500)
        z.writestr(MEMBERS[1], b"blasLt" * 700)
        z.writestr("nvidia/cublas/include/cublas.h", b"header")
    return buf.getvalue()


def payloads():
    data = {name: (name.encode() + b"|") * (40 + i * 10) for i, name in enumerate(MODEL_FILES)}
    data["model.bin"] = bytes(range(256)) * 80  # the big one
    data["wheel.whl"] = build_wheel()
    return data


class Server:
    """Local HTTP server. mode: "range" honours Range, "ignore" answers 200 to it.
    redirect sends every request through a 302 first, like the Hugging Face CDN."""

    def __init__(self, files, mode="range", redirect=False):
        self.files, self.mode, self.redirect = files, mode, redirect
        self.requests = []  # (path, Range header or None, status)
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                path = self.path
                if owner.redirect and path.startswith("/r/"):
                    owner.requests.append((path, self.headers.get("Range"), 302))
                    self.send_response(302)
                    self.send_header("Location", "/cdn/" + path[3:])
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                body = owner.files[path.rsplit("/", 1)[1]]
                rng = self.headers.get("Range")
                if rng and owner.mode == "range":
                    start = int(rng.split("=")[1].rstrip("-"))
                    self.send_response(206)
                    chunk = body[start:]
                    self.send_header("Content-Range", f"bytes {start}-{len(body) - 1}/{len(body)}")
                else:
                    self.send_response(200)
                    chunk = body
                owner.requests.append((path, rng, 206 if rng and owner.mode == "range" else 200))
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(5)

    def url(self, name, prefix="f"):
        return f"http://127.0.0.1:{self.httpd.server_address[1]}/{prefix}/{name}"


def make_manifest(server, files, prefix="f"):
    def remote(name):
        return RemoteFile(server.url(name, prefix), name, len(files[name]), hashlib.sha256(files[name]).hexdigest())

    return Manifest(tuple(remote(n) for n in MODEL_FILES), remote("wheel.whl"), MEMBERS)


def collect():
    events = []
    return events, events.append


def test_full_install(tmp_path):
    files = payloads()
    with Server(files) as server:
        events, report = collect()
        install.install(tmp_path, report, make_manifest(server, files))
    assert install.status(tmp_path)["installed"] is True
    assert sorted(p.name for p in (tmp_path / "cuda").iterdir()) == ["cublas64_12.dll", "cublasLt64_12.dll"]
    assert (tmp_path / "cuda" / "cublas64_12.dll").read_bytes() == b"blas" * 500
    for name in MODEL_FILES:
        assert (tmp_path / "model" / name).read_bytes() == files[name]
    assert list((tmp_path / "downloads").iterdir()) == []
    meta = json.loads((tmp_path / "installed.json").read_text("utf-8"))
    assert meta["model_revision"] == MODEL_REVISION
    assert meta["cublas"] == "12.9.2.10"
    paths = [f["path"] for f in meta["files"]]
    assert paths == [f"model/{n}" for n in MODEL_FILES] + ["cuda/cublas64_12.dll", "cuda/cublasLt64_12.dll"]
    assert meta["bytes"] == sum(f["size"] for f in meta["files"])
    total = sum(len(files[n]) for n in (*MODEL_FILES, "wheel.whl"))
    progress = [e for e in events if e["event"] == "progress"]
    assert progress[-1]["done"] == progress[-1]["total"] == total
    assert all(a["done"] <= b["done"] for a, b in zip(progress, progress[1:]))
    assert not list(tmp_path.glob("*.tmp"))


def test_resume_sends_exact_range_and_appends(tmp_path):
    files = payloads()
    (tmp_path / "downloads").mkdir()
    (tmp_path / "downloads" / "model.bin.part").write_bytes(files["model.bin"][:1000])
    with Server(files) as server:
        events, report = collect()
        install.install(tmp_path, report, make_manifest(server, files))
    assert ("/f/model.bin", "bytes=1000-", 206) in server.requests
    assert (tmp_path / "model" / "model.bin").read_bytes() == files["model.bin"]
    first = next(e for e in events if e["event"] == "progress")
    assert first["done"] >= 1000  # a resumed download starts at its real position


def test_server_answers_200_to_range_restarts_from_zero(tmp_path):
    files = payloads()
    (tmp_path / "downloads").mkdir()
    (tmp_path / "downloads" / "model.bin.part").write_bytes(b"garbage" * 100)
    with Server(files, mode="ignore") as server:
        install.install(tmp_path, lambda e: None, make_manifest(server, files))
    assert ("/f/model.bin", "bytes=700-", 200) in server.requests
    assert (tmp_path / "model" / "model.bin").read_bytes() == files["model.bin"]


def test_complete_partial_is_verified_without_downloading(tmp_path):
    files = payloads()
    (tmp_path / "downloads").mkdir()
    (tmp_path / "downloads" / "model.bin.part").write_bytes(files["model.bin"])
    with Server(files) as server:
        install.install(tmp_path, lambda e: None, make_manifest(server, files))
    assert not [r for r in server.requests if r[0].endswith("/model.bin")]
    assert (tmp_path / "model" / "model.bin").read_bytes() == files["model.bin"]


def test_checksum_mismatch_deletes_part_and_stays_uninstalled(tmp_path):
    files = payloads()
    with Server(files) as server:
        manifest = make_manifest(server, files)
        bad = manifest.model[0]
        manifest = Manifest(
            (RemoteFile(bad.url, bad.name, bad.size, "0" * 64), *manifest.model[1:]),
            manifest.cublas_wheel,
            manifest.cublas_members,
        )
        with pytest.raises(ValueError, match="checksum mismatch: config.json"):
            install.install(tmp_path, lambda e: None, manifest)
    assert not (tmp_path / "downloads" / "config.json.part").exists()
    assert install.status(tmp_path)["installed"] is False


def test_installed_json_with_a_missing_file_is_not_installed(tmp_path):
    files = payloads()
    with Server(files) as server:
        install.install(tmp_path, lambda e: None, make_manifest(server, files))
    (tmp_path / "model" / "tokenizer.json").unlink()
    assert install.status(tmp_path)["installed"] is False
    # and a wrong size counts as missing too
    (tmp_path / "model" / "tokenizer.json").write_bytes(b"x")
    assert install.status(tmp_path)["installed"] is False


def test_status_of_an_old_revision_is_not_installed(tmp_path):
    files = payloads()
    with Server(files) as server:
        install.install(tmp_path, lambda e: None, make_manifest(server, files))
    meta = json.loads((tmp_path / "installed.json").read_text("utf-8"))
    meta["model_revision"] = "old"
    (tmp_path / "installed.json").write_text(json.dumps(meta), "utf-8")
    assert install.status(tmp_path)["installed"] is False


def test_concurrent_install_and_remove_are_refused(tmp_path):
    tmp_path.mkdir(exist_ok=True)
    with install._exclusive(tmp_path):
        with pytest.raises(RuntimeError, match="voice install already running"):
            install.install(tmp_path, lambda e: None, Manifest((), RemoteFile("", "w", 0, ""), ()))
        with pytest.raises(RuntimeError, match="voice install already running"):
            install.remove(tmp_path)
    install.remove(tmp_path)  # the lock is free again


def test_remove_frees_everything_including_partials(tmp_path):
    files = payloads()
    with Server(files) as server:
        install.install(tmp_path, lambda e: None, make_manifest(server, files))
    (tmp_path / "downloads").mkdir(exist_ok=True)
    (tmp_path / "downloads" / "x.part").write_bytes(b"1234")
    assert install.status(tmp_path)["bytes"] > 4
    install.remove(tmp_path)
    assert install.status(tmp_path) == {"installed": False, "bytes": 0}
    for name in ("model", "cuda", "downloads", "installed.json"):
        assert not (tmp_path / name).exists()


def test_not_enough_disk_space_fails_before_downloading(tmp_path, monkeypatch):
    files = payloads()
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(shutil, "disk_usage", lambda p: usage(10**12, 10**12 - 1000, 1000))
    with Server(files) as server:
        with pytest.raises(OSError, match="Not enough disk space: .* GB needed in "):
            install.install(tmp_path, lambda e: None, make_manifest(server, files))
    assert server.requests == []


def test_redirect_keeps_the_range_header(tmp_path):
    files = payloads()
    (tmp_path / "downloads").mkdir()
    (tmp_path / "downloads" / "model.bin.part").write_bytes(files["model.bin"][:500])
    with Server(files, redirect=True) as server:
        install.install(tmp_path, lambda e: None, make_manifest(server, files, prefix="r"))
    assert ("/r/model.bin", "bytes=500-", 302) in server.requests
    assert ("/cdn/model.bin", "bytes=500-", 206) in server.requests
    assert (tmp_path / "model" / "model.bin").read_bytes() == files["model.bin"]


def test_main_prints_json_lines_and_reports_errors(tmp_path, capsys):
    files = payloads()
    with Server(files) as server:
        manifest = make_manifest(server, files)
        assert install.main(["--voice-dir", str(tmp_path)], manifest=manifest) == 0
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert lines[-1] == {"event": "done"}
    assert any(e["event"] == "progress" for e in lines)

    bad = Manifest(manifest.model, RemoteFile("http://127.0.0.1:9/none", "w.whl", 3, "0" * 64), MEMBERS)
    other = tmp_path / "other"
    assert install.main(["--voice-dir", str(other)], manifest=bad) == 1
    last = json.loads(capsys.readouterr().out.splitlines()[-1])
    assert last["event"] == "error" and last["message"]


def test_default_manifest_matches_the_pinned_values():
    m = install.DEFAULT_MANIFEST
    assert [f.name for f in m.model] == list(MODEL_FILES)
    assert all(f"/resolve/{MODEL_REVISION}/{f.name}" in f.url for f in m.model)
    assert sum(f.size for f in m.model) == 3_090_835_702
    assert sum(f.size for f in (*m.model, m.cublas_wheel)) == 3_643_998_598
    assert m.cublas_members == MEMBERS
