import type { EmbeddedTerminalKind, EmbeddedTerminalSession } from "./embedded-terminal.js";
import { terminalInputWritesForKind, type TerminalInputWrite } from "./input-sequencing.js";

// Dictated text reaches an agent only through here. Kept free of any `electron` import (and of every runtime import
// of embedded-terminal) so it can be unit tested in plain Node.

export type DictationSubmitPlan =
  | { ok: true; writes: TerminalInputWrite[] }
  | { ok: false; reason: "asking" | "not-running" | "empty" };

export type DictationWritesResult = "sent" | "held-before-paste" | "held-before-enter" | "failed" | "failed-after-paste";

export function planDictationSubmit(input: {
  kind: EmbeddedTerminalKind;
  status: EmbeddedTerminalSession["status"];
  awaitsUser: boolean;
  text: string;
  platform: string;
}): DictationSubmitPlan {
  if (input.status !== "running" || !["claude", "codex", "gemini"].includes(input.kind)) {
    return { ok: false, reason: "not-running" };
  }
  if (!input.text.trim()) return { ok: false, reason: "empty" };
  // The Enter that ends a prompt is an answer when the agent is asking something.
  if (input.awaitsUser) return { ok: false, reason: "asking" };
  return { ok: true, writes: terminalInputWritesForKind(input.kind, input.text, input.platform) };
}

/**
 * Performs the writes, asking `asking()` before every one of them: Codex on Windows can wait seconds between the
 * paste and its Enter, and a question may appear in between.
 */
export async function runDictationWrites(
  writes: TerminalInputWrite[],
  deps: { asking(): boolean; write(data: string): void | Promise<void>; delay(ms: number): Promise<void> },
): Promise<DictationWritesResult> {
  for (let index = 0; index < writes.length; index += 1) {
    if (deps.asking()) return index === 0 ? "held-before-paste" : "held-before-enter";
    const write = writes[index];
    // The wait before the next write starts only once this one has really been written, and a write that fails
    // (the pane is gone, the pty refused it) stops the rest: an Enter must never follow a paste that did not land.
    try {
      await deps.write(write.data);
    } catch {
      return index === 0 ? "failed" : "failed-after-paste";
    }
    if (write.delayAfterMs) await deps.delay(write.delayAfterMs);
  }
  return "sent";
}

/** The text shown to the user for a refusal. Never includes what was dictated. */
export function dictationSubmitError(
  reason: "asking" | "not-running" | "empty" | "held-before-paste" | "held-before-enter" | "failed" | "failed-after-paste",
  title: string,
): string {
  switch (reason) {
    case "asking":
    case "held-before-paste":
      return `${title} is asking you something in its pane. Answer it first; your text stays here.`;
    case "held-before-enter":
      return `${title} started asking something before the text was sent. The text may already be in its input box; check it before answering.`;
    case "failed-after-paste":
      return `${title} did not confirm Enter. Check its input box before sending again.`;
    case "not-running":
    case "failed":
      return `${title} is not running.`;
    case "empty":
      return "Nothing to send.";
  }
}
