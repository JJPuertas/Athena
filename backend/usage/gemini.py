"""Gemini subscription usage from the Antigravity CLI (``agy``).

Each probe runs ``agy usage --json`` as a short-lived non-interactive child
process (``stdin=DEVNULL``) and converts each reported quota bucket from
``remaining_fraction`` (0..1) into Athena's ``used_percent`` (0..100). The
CLI's own log for that run is sent to the null device.

Antigravity CLI stores Google OAuth tokens in the operating system's native
keyring (Windows Credential Manager, macOS Keychain, or Linux Secret Service)
rather than in a plain-text file under ``~/.gemini/antigravity-cli/``. This
adapter therefore never reads credentials directly: ``read_identity`` returns
an unidentified record keyed by the CLI home directory and leaves auth status
reporting to the CLI probe.
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from ..hermes import _terminate_process_tree
from .base import (
    AccountIdentity,
    ProbeResult,
    ProviderHome,
    UsageWindow,
    parse_percent,
    parse_timestamp,
    resolved,
    window_label,
)

DEFAULT_EXECUTABLE = "agy"
PROBE_TIMEOUT_SECONDS = 15.0
# A rejected sign-in is held until the identity fingerprint changes. The other CLIs
# rewrite a credential file when the user signs in again; agy's login lives in the
# OS keyring, so the fingerprint changes with time instead and the rejection expires.
AUTH_RETRY_SECONDS = 900.0
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
WINDOW_MINUTES: dict[str, int] = {
    "5h": 300,
    "weekly": 10080,
}
# Phrases documented for unauthenticated headless runs of `agy` (and common
# equivalents); anything else falls back to `unavailable`.
AUTH_ERROR_PHRASES: tuple[str, ...] = (
    "authentication required",
    "unauthenticated",
    "not authenticated",
    "not signed in",
    "not logged in",
    "login required",
    "sign in required",
)


@dataclass(frozen=True)
class CommandResult:
    """Output captured from a single ``agy usage --json`` invocation."""

    returncode: int
    stdout: str
    stderr: str = ""


CommandRunner = Callable[[list[str], dict[str, str], float], CommandResult]


class GeminiUsageAdapter:
    provider = "gemini"
    display_name = "Gemini"

    def __init__(
        self,
        *,
        home_dir: Path | None = None,
        env: dict[str, str] | None = None,
        runner: CommandRunner | None = None,
        executable: str | None = None,
        timeout_seconds: float = PROBE_TIMEOUT_SECONDS,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._home_dir = home_dir
        self._env = env
        self._runner = runner or self._run_command
        self._executable = executable
        self._timeout_seconds = timeout_seconds
        self._clock = clock
        self._processes: set[subprocess.Popen[str]] = set()
        self._processes_lock = threading.Lock()
        self._closed = False

    # ------------------------------------------------------------- discovery

    def discover_homes(self) -> list[ProviderHome]:
        home_dir = self._home_dir or Path.home()
        candidate = resolved(home_dir / ".gemini" / "antigravity-cli")
        if not candidate.is_dir():
            return []
        return [ProviderHome(provider=self.provider, path=candidate, label="default", source="default")]

    # -------------------------------------------------------------- identity

    def read_identity(self, home: ProviderHome) -> AccountIdentity:
        # Antigravity CLI keeps credentials in the OS keyring rather than in a
        # local file, so there is no reliable disk source for email, plan, or
        # credential fingerprint. Key the record by its home path and let the
        # probe report sign-in errors.
        return AccountIdentity(
            provider=self.provider,
            stable_id=None,
            credential_state="ok",
            credential_fingerprint=f"keyring:{int(self._clock() // AUTH_RETRY_SECONDS)}",
        )

    def signed_out_hint(self, home: ProviderHome) -> str:
        return "Run `agy` in a terminal to sign in with your Google account."

    def expired_hint(self, home: ProviderHome) -> str:
        return "Your Antigravity CLI sign-in has expired. Run `agy` in a terminal to sign in again."

    # ----------------------------------------------------------------- probe

    def probe(self, home: ProviderHome, identity: AccountIdentity) -> ProbeResult:
        with self._processes_lock:
            if self._closed:
                return ProbeResult.failure("unavailable", "Athena is shutting down.")

        # agy writes a log file per run into its own log folder and never prunes it, so a
        # probe every few minutes would fill it. --log-file must come before the subcommand.
        argv = [self._executable or DEFAULT_EXECUTABLE, "--log-file", os.devnull, "usage", "--json"]
        env = dict(self._env if self._env is not None else os.environ)
        try:
            result = self._runner(argv, env, self._timeout_seconds)
        except FileNotFoundError:
            return ProbeResult.failure("unavailable", "The agy CLI was not found on PATH.")
        except (TimeoutError, subprocess.TimeoutExpired):
            return ProbeResult.failure("timeout", "Antigravity CLI did not report usage in time.")
        except OSError as error:
            return ProbeResult.failure("unavailable", f"Couldn't run agy usage: {error}")
        except Exception as error:
            return ProbeResult.failure("unavailable", f"Antigravity CLI usage check failed ({type(error).__name__}).")

        with self._processes_lock:
            if self._closed:
                return ProbeResult.failure("unavailable", "Athena is shutting down.")

        return _parse_command_result(result)

    def close(self) -> None:
        """Reap any ``agy`` child still running when the backend shuts down."""
        with self._processes_lock:
            self._closed = True
            processes = list(self._processes)
            self._processes.clear()
        for process in processes:
            _reap_process(process)

    def _run_command(self, argv: list[str], env: dict[str, str], timeout: float) -> CommandResult:
        target = argv[0]
        if self._env is not None and "PATH" in self._env:
            executable = shutil.which(target, path=self._env["PATH"])
        else:
            executable = shutil.which(target)
        if not executable:
            raise FileNotFoundError(target)

        kwargs: dict[str, Any] = {}
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(
                subprocess, "CREATE_NO_WINDOW", 0
            )
        else:
            kwargs["start_new_session"] = True

        process = subprocess.Popen(
            [executable, *argv[1:]],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
            encoding="utf-8",
            errors="replace",
            **kwargs,
        )

        with self._processes_lock:
            closed = self._closed
            if not closed:
                self._processes.add(process)
        if closed:
            _reap_process(process)
            return CommandResult(returncode=-1, stdout="", stderr="")

        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            _reap_process(process)
            raise
        finally:
            with self._processes_lock:
                self._processes.discard(process)
            if process.poll() is None:
                _reap_process(process)
            _close_pipes(process)

        returncode = process.returncode if process.returncode is not None else -1
        return CommandResult(returncode=returncode, stdout=stdout or "", stderr=stderr or "")


def parse_usage_payload(payload: dict[str, Any]) -> list[UsageWindow]:
    """Convert an ``agy usage --json`` payload into ordered ``UsageWindow``s."""
    command = payload.get("command")
    data = command.get("data") if isinstance(command, dict) else None
    raw_groups = data.get("groups") if isinstance(data, dict) else None
    if not isinstance(raw_groups, list):
        return []

    valid_groups = [group for group in raw_groups if isinstance(group, dict)]
    ordered_groups = sorted(
        enumerate(valid_groups),
        key=lambda item: (not _is_gemini_group(_text(item[1].get("name"))), item[0]),
    )

    windows: list[UsageWindow] = []
    seen_ids: set[str] = set()
    for group_index, group in ordered_groups:
        group_name = _text(group.get("name"))
        is_gemini = _is_gemini_group(group_name)
        group_slug = _slug(group_name) if group_name else f"group-{group_index}"
        prefix = None if is_gemini else _group_prefix(group_name)

        raw_buckets = group.get("buckets")
        if not isinstance(raw_buckets, list):
            continue

        parsed_buckets: list[tuple[tuple[bool, int, int], UsageWindow]] = []
        for bucket_index, bucket in enumerate(raw_buckets):
            if not isinstance(bucket, dict):
                continue
            used_percent = _used_percent_from_remaining(bucket.get("remaining_fraction"))
            if used_percent is None:
                continue
            window_raw = _text(bucket.get("window"))
            window_key = window_raw.lower() if window_raw else None
            minutes = WINDOW_MINUTES.get(window_key) if window_key else None
            resets_at = _parse_reset_time(bucket.get("reset_time"))
            base_label = window_label(minutes)
            label = base_label if prefix is None else f"{prefix} · {base_label}"
            bucket_id = _text(bucket.get("id"))
            bucket_slug = (
                _slug(bucket_id)
                if bucket_id
                else _slug(window_key or _text(bucket.get("name")) or f"bucket-{bucket_index}")
            )
            window_id = _unique_id(f"{group_slug}:{bucket_slug}", seen_ids)
            sort_key = (minutes is None, minutes or 0, bucket_index)
            parsed_buckets.append(
                (
                    sort_key,
                    UsageWindow(
                        id=window_id,
                        label=label,
                        used_percent=used_percent,
                        resets_at=resets_at,
                        window_minutes=minutes,
                    ),
                )
            )

        parsed_buckets.sort(key=lambda item: item[0])
        windows.extend(window for _, window in parsed_buckets)

    return windows


def _parse_command_result(result: CommandResult) -> ProbeResult:
    stdout = result.stdout.strip()
    stderr = result.stderr.strip()

    payload: Any = None
    json_valid = False
    if stdout:
        try:
            payload = json.loads(stdout)
            json_valid = True
        except ValueError:
            json_valid = False

    if json_valid and isinstance(payload, dict):
        status = _text(payload.get("status"))
        if status is None:
            if result.returncode != 0:
                return _classify_cli_error(stderr or stdout, returncode=result.returncode)
            return ProbeResult.failure("protocol", "Antigravity CLI returned an unexpected usage payload.")
        if status != "SUCCESS":
            detail = _extract_error_message(payload) or stderr
            return _classify_cli_error(detail, status=status, returncode=result.returncode)
        if result.returncode != 0:
            detail = _extract_error_message(payload) or stderr
            return _classify_cli_error(detail, status=status, returncode=result.returncode)
        if not _has_usage_groups(payload):
            return ProbeResult.failure("protocol", "Antigravity CLI returned an unexpected usage payload.")
        windows = parse_usage_payload(payload)
        if not windows:
            return ProbeResult.failure("unavailable", "Antigravity CLI reported no quota windows for this account.")
        return ProbeResult(ok=True, windows=windows)

    if result.returncode != 0:
        return _classify_cli_error(stderr or stdout, returncode=result.returncode)

    return ProbeResult.failure("protocol", "Antigravity CLI returned invalid JSON.")


def _has_usage_groups(payload: dict[str, Any]) -> bool:
    command = payload.get("command")
    if not isinstance(command, dict):
        return False
    name = command.get("name")
    if name is not None and name != "usage":
        return False
    data = command.get("data")
    return isinstance(data, dict) and isinstance(data.get("groups"), list)


def _extract_error_message(payload: dict[str, Any]) -> str | None:
    error = payload.get("error")
    if isinstance(error, str):
        return _text(error)
    if isinstance(error, dict):
        parts = [_text(error.get("code")), _text(error.get("message"))]
        combined = ": ".join(part for part in parts if part)
        return combined or None
    return None


def _classify_cli_error(detail: str | None, *, status: str | None = None, returncode: int | None = None) -> ProbeResult:
    cleaned = _first_line(detail)
    lowered = (detail or "").lower()
    if any(phrase in lowered for phrase in AUTH_ERROR_PHRASES):
        return ProbeResult.failure("auth", "Antigravity CLI requires a Google sign-in.")
    if status and cleaned:
        return ProbeResult.failure("unavailable", f"Antigravity CLI usage failed ({status}): {cleaned[:200]}")
    if status:
        return ProbeResult.failure("unavailable", f"Antigravity CLI usage failed with status {status}.")
    if cleaned:
        return ProbeResult.failure("unavailable", f"Antigravity CLI usage failed: {cleaned[:200]}")
    if returncode is not None and returncode != 0:
        return ProbeResult.failure("unavailable", f"Antigravity CLI exited with status {returncode}.")
    return ProbeResult.failure("unavailable", "Antigravity CLI usage is unavailable.")


def _used_percent_from_remaining(value: Any) -> float | None:
    """Convert a 0..1 remaining fraction into a 0..100 used percentage."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    fraction = float(value)
    if not math.isfinite(fraction) or fraction < 0.0 or fraction > 1.0:
        return None
    return parse_percent((1.0 - fraction) * 100.0)


def _parse_reset_time(value: Any) -> datetime | None:
    parsed = parse_timestamp(value)
    if parsed is None or parsed <= EPOCH:
        return None
    return parsed


def _is_gemini_group(name: str | None) -> bool:
    return bool(name and "gemini" in name.lower())


def _group_prefix(group_name: str | None) -> str:
    if not group_name:
        return "Other"
    short = re.sub(r"\s+models?$", "", group_name.strip(), flags=re.IGNORECASE)
    short = re.sub(r"\s+and\s+", "/", short, flags=re.IGNORECASE)
    return short or "Other"


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-") or "bucket"


def _unique_id(candidate: str, seen: set[str]) -> str:
    if candidate not in seen:
        seen.add(candidate)
        return candidate
    suffix = 2
    while f"{candidate}:{suffix}" in seen:
        suffix += 1
    unique = f"{candidate}:{suffix}"
    seen.add(unique)
    return unique


def _reap_process(process: subprocess.Popen[str]) -> None:
    if process.poll() is None:
        _terminate_process_tree(process)
        try:
            process.communicate(timeout=2)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                pass
    _close_pipes(process)


def _close_pipes(process: subprocess.Popen[str]) -> None:
    for stream in (process.stdout, process.stderr):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass


def _first_line(value: str | None) -> str | None:
    if not value:
        return None
    for line in value.splitlines():
        stripped = line.strip()
        if stripped:
            return stripped
    return None


def _text(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None
