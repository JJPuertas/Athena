import type { EmbeddedTerminalKind, EmbeddedTerminalSession } from "./electron";

// Orchestrator mode lets a pane's agent open other agents and hand them tasks. Only these agents
// support it; the main process rejects the request for any other kind.
const orchestratorKinds: ReadonlySet<string> = new Set<EmbeddedTerminalKind>(["claude", "codex", "gemini"]);

export const orchestratorPermissions = "Workers use their own provider accounts. Gemini and Codex can use session trust for this project where supported. " +
  "Claude can edit this mailbox’s replies folder without prompting. You answer any remaining permission requests in the worker pane.";

export function supportsOrchestratorMode(kind: EmbeddedTerminalKind): boolean {
  return orchestratorKinds.has(kind);
}

// A session from a main process that predates the mode has no flag: that counts as off.
export function orchestratorModeOn(session: Pick<EmbeddedTerminalSession, "kind"> & { orchestrator?: unknown }): boolean {
  return session.orchestrator === true && supportsOrchestratorMode(session.kind);
}

// A rejected IPC call arrives as "Error invoking remote method '<channel>': Error: <reason>"; the toast
// keeps only the reason.
export function orchestratorFailureMessage(title: string, enabled: boolean, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const reason = raw.replace(/^Error invoking remote method '[^']*':\s*/, "").replace(/^\w*Error:\s*/, "").trim();
  const action = `Could not turn ${enabled ? "on" : "off"} Orchestrator mode for ${title}`;
  return reason ? `${action}: ${reason}` : action;
}
