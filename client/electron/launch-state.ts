import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { hostStatePath } from "./host-runtime.js";
import { writeProfileJson } from "./profile-json.js";

export type AthenaLaunchState = {
  pid: number;
  startedAt: string;
  cleanExit: boolean;
  terminalRestorePaused: boolean;
  previousCrashAt: string | null;
};

type ProcessInfo = {
  pid: number;
  ppid: number | null;
  command: string;
};

let currentState: AthenaLaunchState | null = null;

export function launchStateFilePath(): string {
  return hostStatePath("athena-launch.json");
}

export function beginAthenaLaunch(options: { restoreAttemptPending?: boolean; userData?: string } = {}): AthenaLaunchState {
  const previous = readAthenaLaunchState();
  currentState = nextAthenaLaunchState(previous, process.pid, new Date().toISOString(), Boolean(options.restoreAttemptPending));
  if (previous && !previous.cleanExit) cleanupStaleAthenaProcesses(options.userData);
  writeAthenaLaunchState(currentState);
  return currentState;
}

// Restore is auto-paused only on the crash-loop signature: the previous run
// died while a terminal restore attempt was still pending (it crashed during
// or shortly after restoring). A crash hours into a session says nothing about
// restore being dangerous, and pausing there silently stopped sessions from
// ever resuming until the user found the Settings toggle.
export function nextAthenaLaunchState(
  previous: AthenaLaunchState | null,
  pid: number,
  startedAt: string,
  restoreAttemptPending = false,
): AthenaLaunchState {
  const previousCrashed = previous != null && !previous.cleanExit;
  return {
    pid,
    startedAt,
    cleanExit: false,
    terminalRestorePaused: Boolean(previous?.terminalRestorePaused || (previousCrashed && restoreAttemptPending)),
    previousCrashAt: previousCrashed ? previous.startedAt : previous?.previousCrashAt ?? null,
  };
}

export function markAthenaCleanExit(): void {
  if (!currentState) currentState = readAthenaLaunchState();
  if (!currentState) return;
  currentState = {
    ...currentState,
    cleanExit: true,
  };
  writeAthenaLaunchState(currentState);
}

export function isTerminalRestorePaused(): boolean {
  return Boolean(currentState?.terminalRestorePaused ?? readAthenaLaunchState()?.terminalRestorePaused);
}

export function pauseTerminalRestore(): AthenaLaunchState {
  const previous = currentState ?? readAthenaLaunchState();
  currentState = {
    pid: previous?.pid ?? process.pid,
    startedAt: previous?.startedAt ?? new Date().toISOString(),
    cleanExit: previous?.cleanExit ?? false,
    terminalRestorePaused: true,
    previousCrashAt: previous?.previousCrashAt ?? null,
  };
  writeAthenaLaunchState(currentState);
  return currentState;
}

export function clearTerminalRestorePause(): AthenaLaunchState {
  const previous = currentState ?? readAthenaLaunchState();
  currentState = {
    pid: process.pid,
    startedAt: previous?.startedAt ?? new Date().toISOString(),
    cleanExit: previous?.cleanExit ?? false,
    terminalRestorePaused: false,
    previousCrashAt: previous?.previousCrashAt ?? null,
  };
  writeAthenaLaunchState(currentState);
  return currentState;
}

export function readAthenaLaunchState(): AthenaLaunchState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(launchStateFilePath(), "utf8").replace(/^\uFEFF/, ""));
    return isAthenaLaunchState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeAthenaLaunchState(state: AthenaLaunchState): void {
  try {
    writeProfileJson(launchStateFilePath(), state);
  } catch {
    // Launch state is a crash-loop guard; failure to persist must not block app startup.
  }
}

function isAthenaLaunchState(value: unknown): value is AthenaLaunchState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<AthenaLaunchState>;
  return typeof state.pid === "number"
    && typeof state.startedAt === "string"
    && typeof state.cleanExit === "boolean"
    && typeof state.terminalRestorePaused === "boolean"
    && (state.previousCrashAt == null || typeof state.previousCrashAt === "string");
}

type SavedBackend = { pid: number; port: number };

function savedBackend(): SavedBackend | null {
  try {
    const state = JSON.parse(fs.readFileSync(hostStatePath("backend.json"), "utf8"));
    return state?.running === true && Number.isSafeInteger(state.pid) && state.pid > 1
      && Number.isInteger(state.port) && state.port > 0 && state.port <= 65535
      ? { pid: state.pid, port: state.port } : null;
  } catch {
    return null;
  }
}

function cleanupStaleAthenaProcesses(userData?: string): void {
  if (process.platform !== "linux") return;
  const backend = savedBackend();
  for (const item of listProcesses()) {
    if (item.pid === process.pid || item.ppid !== 1) continue;
    if (item.pid !== backend?.pid && !item.command.includes("--user-data-dir=")) continue;
    try {
      // The exact argument boundary matters when profiles have spaces or share a prefix.
      const argv = fs.readFileSync("/proc/" + item.pid + "/cmdline", "utf8").replace(/\0$/, "").split("\0");
      if (!matchesProfileHelper(item.pid, argv, userData, backend)) continue;
      process.kill(item.pid, "SIGTERM");
    } catch {
      // Best effort. The next launch should not fail because cleanup could not kill an orphan.
    }
  }
}

function listProcesses(): ProcessInfo[] {
  try {
    const output = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 2_000_000 });
    return output.split("\n").map((line): ProcessInfo | null => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) return null;
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        command: match[3],
      };
    }).filter((entry): entry is ProcessInfo => Boolean(entry));
  } catch {
    return [];
  }
}

// A program name alone can also belong to the official app, a dev instance
// or an unrelated Python project. Only clean up helpers of this exact profile.
export function matchesProfileHelper(pid: number, argv: string[], userData: string | undefined, backend: SavedBackend | null): boolean {
  if (userData && argv.includes("--user-data-dir=" + userData)
      && argv.some((arg) => /^--type=(renderer|gpu-process|utility|zygote)$/.test(arg))) return true;
  if (!backend || pid !== backend.pid) return false;
  const args = ["--host", "127.0.0.1", "--port", String(backend.port), "--no-access-log"];
  if (path.basename(argv[0] ?? "") !== "athena-backend") args.unshift("-m", "uvicorn", "backend.app:app");
  return argv.length === args.length + 1 && args.every((arg, index) => arg === argv[index + 1]);
}
