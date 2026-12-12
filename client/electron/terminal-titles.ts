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

// Display only. The original pane name still identifies orchestrator roles and control API targets.
export type PaneHeader = { title?: string; completedAt?: number; renamed?: boolean };

export function isDefaultTitle(kind: EmbeddedTerminalKind, title: string): boolean {
  const agent = defaultTerminalTitle(kind);
  return title === agent || (title.startsWith(kind + "-") && /^\d+$/.test(title.slice(kind.length + 1)))
    || ["Builder", "Reviewer", "Scout", "Fixer", "Resume"].some(role => title === agent + " " + role);
}

const opener = /^(?:(?:hola|hi|hey|oye|por favor|please|puedes|podrías|quiero que|necesito que|me gustaría que|ayúdame a|can you|could you|i want you to)[,!.¿¡\s]+)+/i;
const trailingWord = /^(?:el|la|los|las|un|una|de|del|en|con|para|que|y|a|the|of|to|an|in|for|and|with)$/i;

/** Local, one-time extract. Drop terminal commands, launch boilerplate and private paths. */
export function taskTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.slice(0, 8192).trim();
  const task = text.match(/^(?:Current task|Task):[ \t]*(.+)$/im)?.[1]?.trim() ?? text;
  if (/^(?:[/#<]|You are (?:running|working) (?:in|inside)|Context Workspace|ATHENA (?:context|handoff)|(?:codex|claude|grok|gemini|opencode) session$)/i.test(task)) return;
  // Keep the task, not a pasted value or fragments of a quoted path containing spaces.
  const safe = task
    .replace(/(?:^|\s)(?:--?)?(?:api[_ -]?key|(?:access[_ -]?)?token|password|contraseña|secret|authorization)\s*[:=][\s\S]*$/i, "")
    .replace(/(["'\x60])(?:[a-z]:[\\/]|[\\/]|~[\\/])[^"'\x60\r\n]*\1/gi, " ");
  const words = safe.replace(/^[¿¡]+/, "").replace(opener, "").split(/\r?\n|[.!?;](?:\s|$)/, 1)[0]
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069*`]+/g, " ")
    .trim().split(/\s+/)
    .filter(word => word.length <= 46 && !/[:=\\/@]|^sk-|^gh[pousr]_/i.test(word)).slice(0, 7);
  while (words.length && trailingWord.test(words.at(-1)!)) words.pop();
  const short = words.join(" ").replace(/[,:-]+$/, "");
  return short ? short.charAt(0).toUpperCase() + short.slice(1) : undefined;
}

// The control API also supplies agent tool results. Only the renderer needs the caption.
export function omitPaneHeader(this: object, key: string, value: unknown): unknown {
  if ((key === "header" || key === "working" || key === "orchestratorWorker")
    && "providerSessionId" in this && "sessionLabel" in this) return undefined;
  return value;
}
