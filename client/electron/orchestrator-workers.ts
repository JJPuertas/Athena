import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { OrchestratorPane } from "./orchestrator.js";
import type { AgentEffort } from "./terminal-launch.js";

// A mailbox owns a role. A new process taking over that role gets a new attempt.
// Restoring the same attempt may change the terminal id, never its conversation.
export type WorkerBinding = { role: string; attempt: string };
export type WorkerSettings = { model: string; effort: AgentEffort };
export type WorkerLease = WorkerSettings & {
  attempt: string;
  paneId: string | null;
  sessionId: string | null;
  closing?: string;
};

export function newBinding(role: string): WorkerBinding {
  return { role, attempt: randomBytes(12).toString("hex") };
}

// Only the marker on its own line in the launch turn identifies an attempt.
export function matchesLaunchAttempt(text: string, attempt: string): boolean {
  const markers = text.match(/^ATHENA attempt [a-f0-9]{24}\r?$/gm);
  return markers?.length === 1 && markers[0].trimEnd() === "ATHENA attempt " + attempt;
}

export function validBinding(value: unknown, kind: string): value is WorkerBinding {
  const b = value as Partial<WorkerBinding> | null;
  return !!b && typeof b.role === "string" && /^(codex|claude|gemini)-[a-z0-9][a-z0-9-]{0,39}$/.test(b.role)
    && b.role.startsWith(kind + "-") && typeof b.attempt === "string" && /^[a-f0-9]{24}$/.test(b.attempt);
}

export function projectKey(dir: string): string {
  let key = path.resolve(dir);
  try { key = realpathSync.native(key); } catch { /* An offline project keeps its original path. */ }
  return process.platform === "win32" ? key.toLowerCase() : key;
}

export function ownedPanes(
  panes: OrchestratorPane[], owner: string, workspace: string, coordinator: string,
): OrchestratorPane[] {
  return panes.filter(p => p.workerOf === owner && p.id !== coordinator
    && (p.workspace === workspace || projectKey(p.workspace) === projectKey(workspace)));
}

// Older panes have only their mailbox and the id from the restore plan. No
// title fallback. Reject ambiguous attempts and contradictory session evidence.
export function matchWorker(panes: OrchestratorPane[], role: string, lease: WorkerLease | undefined): OrchestratorPane | null {
  if (!lease) return null;
  const matches = panes.filter(p => {
    if (!role.startsWith(p.kind + "-")) return false;
    if (p.binding) return p.binding.role === role;
    return p.id === lease.paneId || p.restoredFrom === lease.paneId
      || (!!lease.sessionId && p.providerSessionId === lease.sessionId);
  });
  if (matches.length !== 1) return null;
  const p = matches[0];
  if (p.binding && p.binding.attempt !== lease.attempt) return null;
  if (lease.sessionId && p.providerSessionId && lease.sessionId !== p.providerSessionId) return null;
  return p;
}

export function reservedFor(panes: OrchestratorPane[], role: string, lease: WorkerLease | undefined): boolean {
  return panes.some(p => p.binding ? p.binding.role === role :
    role.startsWith(p.kind + "-") && (!lease?.paneId || p.id === lease.paneId || p.restoredFrom === lease.paneId));
}

type ExitListener = (event: { id: string }) => void;
type WorkerProcess = {
  on(event: "exit", listener: ExitListener): unknown;
  removeListener(event: "exit", listener: ExitListener): unknown;
  kill(id: string): Promise<unknown>;
};

// The kill request acknowledges a signal, not the process exit. Leave the
// terminal registered for the normal exit listener, even if this wait expires.
export function closeWorkerProcess(pty: WorkerProcess, id: string, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      pty.removeListener("exit", onExit);
      if (error) reject(error);
      else resolve();
    };
    const onExit = (event: { id: string }) => { if (event.id === id) finish(); };
    const timer = setTimeout(() => finish(new Error("Worker exit is unconfirmed.")), timeoutMs);
    pty.on("exit", onExit);
    try { void pty.kill(id).catch(finish); } catch (error) { finish(error); }
  });
}
