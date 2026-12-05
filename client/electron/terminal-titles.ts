import type { EmbeddedTerminalKind } from "./embedded-terminal.js";

/** The title a new pane of this kind gets when its launch names none. */
export function defaultTerminalTitle(kind: EmbeddedTerminalKind): string {
  if (kind === "hermes") return "Hermes";
  if (kind === "codex") return "Codex";
  if (kind === "opencode") return "OpenCode";
  if (kind === "claude") return "Claude";
  if (kind === "grok") return "Grok";
  if (kind === "gemini") return "Gemini";
  return "Shell";
}
