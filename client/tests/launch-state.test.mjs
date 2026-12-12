import assert from "node:assert/strict";
import test from "node:test";

import { matchesProfileHelper, nextAthenaLaunchState } from "../dist-electron/launch-state.js";

test("Linux cleanup requires an exact profile argument and a Chromium helper role", () => {
  const profile = "/home/alex/Athena Profile";
  const helper = ["electron", "--type=renderer"];
  assert.ok(matchesProfileHelper(20, [...helper, "--user-data-dir=" + profile], profile, null));
  for (const other of [profile + "-dev", "/home/alex/.config/context-workspace-client", ""]) {
    assert.equal(matchesProfileHelper(20, [...helper, "--user-data-dir=" + other], profile, null), false);
  }
  assert.equal(matchesProfileHelper(20, ["electron", "--user-data-dir=" + profile], profile, null), false);
  assert.equal(matchesProfileHelper(20, ["/tmp/.mount_ATHENA/app"], profile, null), false);
});

test("Linux cleanup matches only the recorded backend PID, port and launch arguments", () => {
  const backend = { pid: 24, port: 4321 };
  const options = ["--host", "127.0.0.1", "--port", "4321", "--no-access-log"];
  const python = ["python3", "-m", "uvicorn", "backend.app:app", ...options];
  assert.ok(matchesProfileHelper(24, python, undefined, backend));
  assert.ok(matchesProfileHelper(24, ["/opt/athena-backend", ...options], undefined, backend));
  assert.equal(matchesProfileHelper(24, python, undefined, null), false);
  assert.equal(matchesProfileHelper(25, python, undefined, backend), false);
  assert.equal(matchesProfileHelper(24, python, undefined, { ...backend, port: 9999 }), false);
  assert.equal(matchesProfileHelper(24, ["python3", "other.py", ...options], undefined, backend), false);
});

test("clean previous launch keeps terminal restore enabled", () => {
  const next = nextAthenaLaunchState({
    pid: 1,
    startedAt: "2026-05-25T00:00:00.000Z",
    cleanExit: true,
    terminalRestorePaused: false,
    previousCrashAt: null,
  }, 2, "2026-05-25T01:00:00.000Z");

  assert.equal(next.cleanExit, false);
  assert.equal(next.terminalRestorePaused, false);
  assert.equal(next.previousCrashAt, null);
});

test("unclean previous launch with a pending restore attempt pauses terminal restore", () => {
  const next = nextAthenaLaunchState({
    pid: 1,
    startedAt: "2026-05-25T00:00:00.000Z",
    cleanExit: false,
    terminalRestorePaused: false,
    previousCrashAt: null,
  }, 2, "2026-05-25T01:00:00.000Z", true);

  assert.equal(next.terminalRestorePaused, true);
  assert.equal(next.previousCrashAt, "2026-05-25T00:00:00.000Z");
});

test("unclean previous launch without a pending restore attempt keeps restore enabled", () => {
  const next = nextAthenaLaunchState({
    pid: 1,
    startedAt: "2026-05-25T00:00:00.000Z",
    cleanExit: false,
    terminalRestorePaused: false,
    previousCrashAt: null,
  }, 2, "2026-05-25T01:00:00.000Z", false);

  assert.equal(next.terminalRestorePaused, false);
  assert.equal(next.previousCrashAt, "2026-05-25T00:00:00.000Z");
});

test("pending restore attempt after a clean exit keeps restore enabled", () => {
  const next = nextAthenaLaunchState({
    pid: 1,
    startedAt: "2026-05-25T00:00:00.000Z",
    cleanExit: true,
    terminalRestorePaused: false,
    previousCrashAt: null,
  }, 2, "2026-05-25T01:00:00.000Z", true);

  assert.equal(next.terminalRestorePaused, false);
  assert.equal(next.previousCrashAt, null);
});

test("terminal restore pause persists until explicitly cleared", () => {
  const next = nextAthenaLaunchState({
    pid: 1,
    startedAt: "2026-05-25T00:00:00.000Z",
    cleanExit: true,
    terminalRestorePaused: true,
    previousCrashAt: "2026-05-24T00:00:00.000Z",
  }, 2, "2026-05-25T01:00:00.000Z");

  assert.equal(next.terminalRestorePaused, true);
  assert.equal(next.previousCrashAt, "2026-05-24T00:00:00.000Z");
});
