from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest

from backend.usage import ProviderHome, UsageService, create_default_usage_service
from backend.usage.gemini import CommandResult, GeminiUsageAdapter, parse_usage_payload

NOW = datetime(2026, 12, 5, 14, 30, tzinfo=timezone.utc)


def gemini_usage_payload() -> dict[str, Any]:
    """Real shape returned by ``agy usage --json`` (agy 1.5.24)."""
    return {
        "conversation_id": "00000000-0000-0000-0000-000000000000",
        "status": "SUCCESS",
        "response": "Gemini Models\tWeekly Limit Remaining\t27%\t2026-12-08T19:26:05Z\n",
        "duration_seconds": 0,
        "num_turns": 0,
        "usage": {
            "input_tokens": 0,
            "output_tokens": 0,
            "thinking_tokens": 0,
            "cache_read_tokens": 0,
            "total_tokens": 0,
        },
        "command": {
            "name": "usage",
            "data": {
                "description": "Within each group, models share a weekly limit and a 5-hour limit.",
                "groups": [
                    {
                        "name": "Gemini Models",
                        "description": "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
                        "buckets": [
                            {
                                "id": "gemini-weekly",
                                "name": "Weekly Limit Remaining",
                                "description": "You have used some of your weekly limit.",
                                "window": "weekly",
                                "remaining_fraction": 0.27261969447135925,
                                "reset_time": "2026-12-08T19:26:05Z",
                            },
                            {
                                "id": "gemini-5h",
                                "name": "Five Hour Limit Remaining",
                                "window": "5h",
                                "remaining_fraction": 1,
                                "reset_time": "2026-12-05T17:32:22Z",
                            },
                        ],
                    },
                    {
                        "name": "Claude and GPT models",
                        "description": "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
                        "buckets": [
                            {
                                "id": "3p-weekly",
                                "name": "Weekly Limit Remaining",
                                "window": "weekly",
                                "remaining_fraction": 1,
                                "reset_time": "1970-01-01T00:00:00Z",
                            },
                            {
                                "id": "3p-5h",
                                "name": "Five Hour Limit Remaining",
                                "window": "5h",
                                "remaining_fraction": 1,
                                "reset_time": "1970-01-01T00:00:00Z",
                            },
                        ],
                    },
                ],
            },
        },
    }


def make_antigravity_home(tmp_path: Path) -> Path:
    home = tmp_path / ".gemini" / "antigravity-cli"
    home.mkdir(parents=True, exist_ok=True)
    return home


# -------------------------------------------------------------------- parsing


def test_parse_usage_payload_converts_all_four_buckets_with_gemini_first() -> None:
    windows = parse_usage_payload(gemini_usage_payload())

    assert len(windows) == 4
    assert [(window.label, window.window_minutes) for window in windows] == [
        ("Session", 300),
        ("Weekly", 10080),
        ("Claude/GPT · Session", 300),
        ("Claude/GPT · Weekly", 10080),
    ]
    assert windows[0].used_percent == pytest.approx(0.0)
    assert windows[0].resets_at == datetime(2026, 12, 5, 17, 32, 22, tzinfo=timezone.utc)
    assert windows[1].used_percent == pytest.approx((1.0 - 0.27261969447135925) * 100.0)
    assert windows[1].payload()["used_percent"] == 72.7
    assert windows[1].resets_at == datetime(2026, 12, 8, 19, 26, 5, tzinfo=timezone.utc)
    assert windows[2].used_percent == pytest.approx(0.0)
    assert windows[3].used_percent == pytest.approx(0.0)
    assert len({window.id for window in windows}) == 4


def test_parse_usage_payload_orders_gemini_group_first_regardless_of_input_order() -> None:
    payload = gemini_usage_payload()
    payload["command"]["data"]["groups"].reverse()

    windows = parse_usage_payload(payload)

    assert [window.label for window in windows[:2]] == ["Session", "Weekly"]
    assert [window.label for window in windows[2:]] == ["Claude/GPT · Session", "Claude/GPT · Weekly"]


def test_epoch_zero_reset_time_becomes_none_and_stays_open() -> None:
    windows = parse_usage_payload(gemini_usage_payload())
    third_party = windows[2:]

    assert all(window.resets_at is None for window in third_party)
    assert all(window.is_open(NOW) for window in third_party)


def test_invalid_remaining_fraction_discards_only_that_bucket() -> None:
    payload = {
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {"id": "missing", "window": "5h"},
                            {"id": "none-val", "window": "5h", "remaining_fraction": None},
                            {"id": "string-val", "window": "5h", "remaining_fraction": "0.5"},
                            {"id": "bool-true", "window": "5h", "remaining_fraction": True},
                            {"id": "bool-false", "window": "5h", "remaining_fraction": False},
                            {"id": "nan-val", "window": "5h", "remaining_fraction": float("nan")},
                            {"id": "inf-val", "window": "5h", "remaining_fraction": float("inf")},
                            {"id": "negative", "window": "5h", "remaining_fraction": -0.01},
                            {"id": "above-one", "window": "5h", "remaining_fraction": 1.01},
                            {"id": "zero-left", "window": "5h", "remaining_fraction": 0},
                            {"id": "full-left", "window": "weekly", "remaining_fraction": 1.0},
                        ],
                    }
                ]
            },
        },
    }

    windows = parse_usage_payload(payload)

    assert [(window.label, window.used_percent) for window in windows] == [
        ("Session", 100.0),
        ("Weekly", 0.0),
    ]


def test_unknown_window_produces_none_window_minutes() -> None:
    payload = {
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {"id": "gemini-daily", "window": "daily", "remaining_fraction": 0.4},
                            {"id": "gemini-none", "window": None, "remaining_fraction": 0.75},
                        ],
                    }
                ]
            },
        },
    }

    windows = parse_usage_payload(payload)

    assert len(windows) == 2
    assert all(window.window_minutes is None for window in windows)
    assert all(window.label == "Limit" for window in windows)
    assert [window.used_percent for window in windows] == [pytest.approx(60.0), pytest.approx(25.0)]


def test_duplicate_bucket_ids_across_groups_produce_distinct_window_ids() -> None:
    payload = {
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [{"id": "weekly", "window": "weekly", "remaining_fraction": 0.5}],
                    },
                    {
                        "name": "Claude and GPT models",
                        "buckets": [{"id": "weekly", "window": "weekly", "remaining_fraction": 0.8}],
                    },
                    {
                        "name": "Claude and GPT models",
                        "buckets": [{"id": "weekly", "window": "weekly", "remaining_fraction": 0.9}],
                    },
                ]
            },
        },
    }

    windows = parse_usage_payload(payload)

    assert len(windows) == 3
    assert len({window.id for window in windows}) == 3


# ------------------------------------------------------------------ discovery


def test_discover_homes_returns_empty_when_antigravity_dir_is_missing(tmp_path: Path) -> None:
    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={})

    assert adapter.discover_homes() == []


def test_discover_homes_finds_antigravity_dir_when_present(tmp_path: Path) -> None:
    antigravity_dir = make_antigravity_home(tmp_path)
    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={})

    homes = adapter.discover_homes()

    assert len(homes) == 1
    assert homes[0].provider == "gemini"
    assert homes[0].path == antigravity_dir.resolve()
    assert homes[0].label == "default"
    assert homes[0].source == "default"

    identity = adapter.read_identity(homes[0])
    assert identity.provider == "gemini"
    assert identity.stable_id is None
    assert identity.credential_state == "ok"


# ---------------------------------------------------------------------- probe


def test_probe_reports_unavailable_when_executable_is_missing(tmp_path: Path) -> None:
    make_antigravity_home(tmp_path)
    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={"PATH": ""}, executable="nonexistent-agy-cli")
    (home,) = adapter.discover_homes()

    result = adapter.probe(home, adapter.read_identity(home))

    assert not result.ok
    assert result.error_kind == "unavailable"


def test_probe_reports_timeout_via_injected_runner(tmp_path: Path) -> None:
    make_antigravity_home(tmp_path)

    def slow_runner(argv: list[str], env: dict[str, str], timeout: float) -> CommandResult:
        raise subprocess.TimeoutExpired(argv, timeout)

    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={}, runner=slow_runner)
    (home,) = adapter.discover_homes()

    result = adapter.probe(home, adapter.read_identity(home))

    assert not result.ok
    assert result.error_kind == "timeout"


def test_probe_kills_child_process_on_timeout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    make_antigravity_home(tmp_path)
    script = tmp_path / "hang.py"
    script.write_text("import time\ntime.sleep(60)\n", encoding="utf-8")
    spawned: list[subprocess.Popen[str]] = []
    spawn_kwargs: list[dict[str, Any]] = []
    real_popen = subprocess.Popen

    def tracking_popen(*args: Any, **kwargs: Any) -> subprocess.Popen[str]:
        proc = real_popen(*args, **kwargs)
        cmd = args[0] if args else kwargs.get("args")
        if isinstance(cmd, list) and str(script) in cmd:
            spawn_kwargs.append(kwargs)
            spawned.append(proc)
        return proc

    monkeypatch.setattr(subprocess, "Popen", tracking_popen)
    adapter = GeminiUsageAdapter(home_dir=tmp_path, executable=sys.executable, timeout_seconds=0.3)
    adapter._runner = lambda argv, env, timeout: adapter._run_command([sys.executable, str(script)], env, timeout)
    (home,) = adapter.discover_homes()

    started = time.monotonic()
    result = adapter.probe(home, adapter.read_identity(home))

    assert not result.ok
    assert result.error_kind == "timeout"
    assert time.monotonic() - started < 5.0
    assert len(spawned) == 1
    assert spawned[0].poll() is not None
    if sys.platform == "win32":
        assert spawn_kwargs[0]["creationflags"] & getattr(subprocess, "CREATE_NO_WINDOW", 0)


@pytest.mark.parametrize(
    ("result_obj", "expected_kind"),
    [
        (CommandResult(0, "not json at all"), "protocol"),
        (CommandResult(0, ""), "protocol"),
        (CommandResult(0, "[]"), "protocol"),
        (CommandResult(0, json.dumps({"status": "SUCCESS"})), "protocol"),
        (
            CommandResult(0, json.dumps({"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": []}}})),
            "unavailable",
        ),
        (
            CommandResult(1, json.dumps({"status": "ERROR", "error": "authentication required"})),
            "auth",
        ),
        (
            CommandResult(
                1,
                json.dumps({"status": "ERROR", "error": {"code": "UNAUTHENTICATED", "message": "Invalid credentials"}}),
            ),
            "auth",
        ),
        (
            CommandResult(1, "", "Error: authentication required; run agy interactively to sign in."),
            "auth",
        ),
        (
            CommandResult(1, json.dumps({"status": "ERROR", "error": "backend temporarily unavailable"})),
            "unavailable",
        ),
        (
            CommandResult(0, json.dumps({"status": "CANCELED"})),
            "unavailable",
        ),
    ],
)
def test_probe_classifies_cli_errors_and_malformed_output(
    tmp_path: Path,
    result_obj: CommandResult,
    expected_kind: str,
) -> None:
    make_antigravity_home(tmp_path)
    seen_argv: list[list[str]] = []

    def fake_runner(argv: list[str], env: dict[str, str], timeout: float) -> CommandResult:
        seen_argv.append(argv)
        return result_obj

    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={}, runner=fake_runner)
    (home,) = adapter.discover_homes()

    result = adapter.probe(home, adapter.read_identity(home))

    assert seen_argv == [["agy", "--log-file", os.devnull, "usage", "--json"]]
    assert not result.ok
    assert result.error_kind == expected_kind


def test_probe_never_raises_and_respects_close(tmp_path: Path) -> None:
    make_antigravity_home(tmp_path)

    def exploding_runner(argv: list[str], env: dict[str, str], timeout: float) -> CommandResult:
        raise RuntimeError("boom")

    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={}, runner=exploding_runner)
    (home,) = adapter.discover_homes()

    failed = adapter.probe(home, adapter.read_identity(home))
    assert not failed.ok
    assert failed.error_kind == "unavailable"

    called = False

    def should_not_run(argv: list[str], env: dict[str, str], timeout: float) -> CommandResult:
        nonlocal called
        called = True
        return CommandResult(0, json.dumps(gemini_usage_payload()))

    closed_adapter = GeminiUsageAdapter(home_dir=tmp_path, env={}, runner=should_not_run)
    closed_adapter.close()
    after_close = closed_adapter.probe(home, closed_adapter.read_identity(home))
    assert not after_close.ok
    assert not called


def test_close_reaps_an_inflight_child_process(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    make_antigravity_home(tmp_path)
    script = tmp_path / "hang.py"
    script.write_text("import time\ntime.sleep(60)\n", encoding="utf-8")
    started_event = threading.Event()
    spawned: list[subprocess.Popen[str]] = []
    real_popen = subprocess.Popen

    def tracking_popen(*args: Any, **kwargs: Any) -> subprocess.Popen[str]:
        proc = real_popen(*args, **kwargs)
        cmd = args[0] if args else kwargs.get("args")
        if isinstance(cmd, list) and str(script) in cmd:
            spawned.append(proc)
            started_event.set()
        return proc

    monkeypatch.setattr(subprocess, "Popen", tracking_popen)
    adapter = GeminiUsageAdapter(home_dir=tmp_path, executable=sys.executable, timeout_seconds=30.0)
    adapter._runner = lambda argv, env, timeout: adapter._run_command([sys.executable, str(script)], env, timeout)
    (home,) = adapter.discover_homes()
    identity = adapter.read_identity(home)

    results: list[Any] = []
    thread = threading.Thread(target=lambda: results.append(adapter.probe(home, identity)))
    thread.start()
    try:
        assert started_event.wait(5.0)
        # Give _run_command a moment to register the process under the lock.
        deadline = time.monotonic() + 2.0
        while not adapter._processes and time.monotonic() < deadline:
            time.sleep(0.01)

        started = time.monotonic()
        adapter.close()
        thread.join(5.0)
    finally:
        adapter.close()
        thread.join(2.0)

    assert not thread.is_alive()
    assert time.monotonic() - started < 5.0
    assert len(spawned) == 1
    assert spawned[0].poll() is not None
    assert len(results) == 1
    assert not results[0].ok
    assert results[0].error_kind == "unavailable"


# -------------------------------------------------------------------- service


def test_usage_service_exposes_gemini_account_and_open_windows_after_refresh(tmp_path: Path) -> None:
    make_antigravity_home(tmp_path)
    adapter = GeminiUsageAdapter(
        home_dir=tmp_path,
        env={},
        runner=lambda argv, env, timeout: CommandResult(0, json.dumps(gemini_usage_payload())),
    )
    service = UsageService(
        [adapter],
        refresh_interval_seconds=300,
        clock=lambda: NOW.timestamp(),
        discovery_ttl_seconds=0,
    )
    try:
        refreshed = service.refresh(wait_seconds=5.0)
        assert len(refreshed["accounts"]) == 1
        record = refreshed["accounts"][0]
        assert record["provider"] == "gemini"
        assert record["provider_name"] == "Gemini"
        assert record["status"] == "ok"
        assert record["stale"] is False
        assert record["account"]["identified"] is False
        assert len(record["windows"]) == 4
        assert [window["label"] for window in record["windows"]] == [
            "Session",
            "Weekly",
            "Claude/GPT · Session",
            "Claude/GPT · Weekly",
        ]
        # Epoch-zero buckets stay open with resets_at=None in the service snapshot.
        assert record["windows"][2]["resets_at"] is None
        assert record["windows"][3]["resets_at"] is None

        snap = service.snapshot(schedule=False)
        assert snap["accounts"][0]["provider"] == "gemini"
        assert len(snap["accounts"][0]["windows"]) == 4
    finally:
        service.shutdown()


def test_create_default_usage_service_registers_gemini_after_claude_and_codex() -> None:
    service = create_default_usage_service(codex_executable="/bin/codex", gemini_executable="/bin/agy")
    try:
        assert [adapter.provider for adapter in service._adapters] == ["claude", "codex", "gemini"]
        gemini_adapter = service._adapters[2]
        assert isinstance(gemini_adapter, GeminiUsageAdapter)
        assert gemini_adapter._executable == "/bin/agy"
    finally:
        service.shutdown()


def test_hints_are_concise_english_sentences(tmp_path: Path) -> None:
    home = ProviderHome("gemini", tmp_path / ".gemini" / "antigravity-cli", "default", "default")
    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={})

    assert "agy" in adapter.signed_out_hint(home)
    assert "agy" in adapter.expired_hint(home)


# ------------------------------------------------- side effects on the CLI


def test_probe_keeps_its_cli_log_out_of_the_antigravity_log_folder(tmp_path: Path) -> None:
    # agy writes a log file per run under ~/.gemini/antigravity-cli/log and never prunes
    # it; a probe every few minutes would fill that folder. --log-file is a global flag:
    # agy rejects it after the subcommand.
    make_antigravity_home(tmp_path)
    seen: list[list[str]] = []

    def runner(argv: list[str], env: dict[str, str], timeout: float) -> CommandResult:
        seen.append(argv)
        return CommandResult(0, json.dumps(gemini_usage_payload()))

    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={}, runner=runner, executable="agy")
    home = adapter.discover_homes()[0]

    assert adapter.probe(home, adapter.read_identity(home)).ok
    assert seen == [["agy", "--log-file", os.devnull, "usage", "--json"]]


def _settle(service: UsageService) -> dict[str, Any]:
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        snapshot = service.snapshot(schedule=False)
        if not any(record["refreshing"] for record in snapshot["accounts"]):
            return snapshot
        time.sleep(0.01)
    raise AssertionError("usage probes did not settle")


def test_a_rejected_sign_in_is_probed_again_later_without_a_credential_file(tmp_path: Path) -> None:
    # The other adapters hold a rejected login until the CLI rewrites its credential
    # file. agy keeps its login in the OS keyring, so there is no file to watch: the
    # rejection has to expire on its own, or the gauge stays broken after signing in.
    make_antigravity_home(tmp_path)
    now = [NOW.timestamp()]
    calls: list[float] = []

    def runner(argv: list[str], env: dict[str, str], timeout: float) -> CommandResult:
        calls.append(now[0])
        if len(calls) == 1:
            return CommandResult(1, "", "authentication required")
        return CommandResult(0, json.dumps(gemini_usage_payload()))

    adapter = GeminiUsageAdapter(home_dir=tmp_path, env={}, runner=runner, clock=lambda: now[0])
    service = UsageService([adapter], refresh_interval_seconds=300, clock=lambda: now[0], discovery_ttl_seconds=0)
    try:
        assert service.refresh(wait_seconds=5.0)["accounts"][0]["status"] == "expired"

        now[0] += 60  # moments later the rejection still holds: no probe storm
        service.snapshot()
        _settle(service)
        assert len(calls) == 1

        now[0] += 20 * 60  # later it is probed again, and by now the user has signed in
        service.snapshot()
        record = _settle(service)["accounts"][0]
        assert len(calls) == 2
        assert record["status"] == "ok"
        assert len(record["windows"]) == 4
    finally:
        service.shutdown()
