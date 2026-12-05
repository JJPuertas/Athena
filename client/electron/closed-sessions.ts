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
  sessions: { cli: string; kind: string; sessionId: string | null; workspace: string; title: string }[];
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
    sessions.push({ cli: registry[kind].label, kind, sessionId: savedResumeSessionId(restore), workspace, title });
  }
  return { closedAt, sessions };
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
