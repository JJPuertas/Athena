import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EmbeddedTerminalSession } from "./embedded-terminal.js";
import { hostStatePath } from "./host-runtime.js";
import { savedResumeSessionId, type RestorableTerminal } from "./terminal-restore-policy.js";

type Terminal = {
  session: Pick<EmbeddedTerminalSession, "kind" | "status" | "workspace" | "title">;
  restore: RestorableTerminal;
};

type SessionClosure = {
  closedAt: string;
  sessions: { paneId?: string; cli: string; kind: string; sessionId: string | null; workspace: string; title: string }[];
};

type ClosureHistory = { version: 1; closures: unknown[] };

export function buildSessionClosure(
  terminals: Iterable<Terminal>,
  closedAt: string,
  registry: Readonly<Record<string, { label: string }>>,
): SessionClosure {
  const sessions: SessionClosure["sessions"] = [];
  for (const { session: { kind, status, workspace, title }, restore } of terminals) {
    // CLI setup panes run as shells too.
    if (status !== "running" || kind === "shell" || !Object.hasOwn(registry, kind)) continue;
    sessions.push({ ...(restore.id ? { paneId: restore.id } : {}), cli: registry[kind].label, kind, sessionId: savedResumeSessionId(restore), workspace, title });
  }
  return { closedAt, sessions };
}

// The history is a selection, never a launch specification. Only restore panes
// still in the live profile. Older records lack paneId, so match their native
// conversation within its own provider and project, never a title alone.
export function lastClosedAgentIds(
  entries: RestorableTerminal[],
  previousCrashAt: string | null,
  file = hostStatePath("closed-sessions.json"),
): Set<string> {
  const ids = new Set<string>();
  let last: SessionClosure | undefined;
  try {
    const history = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (history?.version === 1 && Array.isArray(history.closures?.[0]?.sessions)) last = history.closures[0];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[Athena] Could not read the previous shutdown.", error);
  }
  const interrupted = previousCrashAt && (!last || Date.parse(previousCrashAt) > Date.parse(last.closedAt));
  for (const entry of entries) {
    if (entry.kind === "shell") continue;
    const sessionId = savedResumeSessionId(entry);
    if (last?.sessions.some(row => row?.kind === entry.kind && row.workspace === entry.workspace
      && (row.paneId ? row.paneId === entry.id : sessionId && row.sessionId === sessionId))) {
      ids.add(entry.id);
    }
    // A hard interruption can precede the shutdown hook. A pane written in
    // that run is still recoverable even though it has no closure record.
    if (interrupted && Date.parse(entry.createdAt) >= Date.parse(previousCrashAt)) ids.add(entry.id);
  }
  return ids;
}

const MAX_CLOSURES = 50;

function prependClosure(history: ClosureHistory, closure: SessionClosure): ClosureHistory {
  return { ...history, closures: [closure, ...history.closures.slice(0, MAX_CLOSURES - 1)] };
}

function backUpInvalidHistory(file: string): string {
  const { dir, name, ext } = path.parse(file);
  const stamp = new Date().toISOString().replace(/:/g, "-");
  for (let index = 0; ; index++) {
    const suffix = index === 0 ? "" : `-${index}`;
    const backup = path.join(dir, `${name}.invalid-${stamp}${suffix}${ext}`);
    try {
      // Keep the original in place until the atomic replacement succeeds.
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      return backup;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

function readHistory(file: string): ClosureHistory {
  let contents: string;
  try {
    contents = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, closures: [] };
    throw error;
  }

  try {
    const history = JSON.parse(contents.replace(/^\uFEFF/, ""));
    if (history?.version !== 1 || !Array.isArray(history.closures)) throw new Error("Expected a version 1 closure history.");
    return history;
  } catch (error) {
    const backup = backUpInvalidHistory(file);
    console.error(`Invalid closed session history preserved at ${backup}.`, error);
    return { version: 1, closures: [] };
  }
}

function writeHistory(file: string, history: ClosureHistory): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(history, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function createClosedSessionsRecorder(
  snapshot: () => SessionClosure,
  resolveFile = () => hostStatePath("closed-sessions.json"),
): () => void {
  let attempted = false;
  return () => {
    if (attempted) return;
    attempted = true;
    try {
      const closure = snapshot();
      const file = resolveFile();
      writeHistory(file, prependClosure(readHistory(file), closure));
    } catch (error) {
      console.error("Failed to record sessions at shutdown.", error);
    }
  };
}
