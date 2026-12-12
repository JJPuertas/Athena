type TerminalActivity = {
  lastInputAt: number | null;
  lastOutputAt: number | null;
  outputAfterInput: boolean;
};

export const TERMINAL_IDLE_SETTLE_MS = 5_000;
export const TERMINAL_INPUT_TIMEOUT_MS = 120_000;

const activity = new Map<string, TerminalActivity>();

export function recordTerminalInputActivity(terminalId: string, at = Date.now()): void {
  const current = activity.get(terminalId);
  activity.set(terminalId, {
    lastInputAt: at,
    lastOutputAt: current?.lastOutputAt ?? null,
    outputAfterInput: false,
  });
}

/** Hot path (every PTY batch): mutates the existing record in place. */
export function recordTerminalOutputActivity(terminalId: string, at = Date.now()): void {
  const current = activity.get(terminalId);
  if (!current) {
    activity.set(terminalId, { lastInputAt: null, lastOutputAt: at, outputAfterInput: false });
    return;
  }
  current.lastOutputAt = at;
  if (current.lastInputAt != null) current.outputAfterInput = true;
}

export function isTerminalActive(terminalId: string, at = Date.now()): boolean {
  const current = activity.get(terminalId);
  if (!current) return false;
  if (current.lastOutputAt != null && at - current.lastOutputAt < TERMINAL_IDLE_SETTLE_MS) return true;
  return current.lastInputAt != null
    && !current.outputAfterInput
    && at - current.lastInputAt < TERMINAL_INPUT_TIMEOUT_MS;
}

/** When the terminal last printed anything (epoch ms), or null when it has printed nothing yet. */
export function terminalLastOutputAt(terminalId: string): number | null {
  return activity.get(terminalId)?.lastOutputAt ?? null;
}

export function clearTerminalActivity(terminalId: string): void {
  activity.delete(terminalId);
}

export function resetTerminalActivityForTests(): void {
  activity.clear();
}

/** Recognize a submitted task without retaining any prompt text. A bracketed paste
 * can span PTY writes and contain line breaks before the actual submit key. */
export class PromptSubmission {
  private size = 0;
  private pasting = false;
  private answering = false;

  accept(data: string, answering: boolean): boolean {
    let submitted = false;
    this.answering ||= answering;
    for (const [part] of data.matchAll(/\x1b\[[0-?]*[ -/]*[@-~]|[^\x00-\x1f\x7f]+|[\x00-\x1f\x7f]/g)) {
      if (part === "\x1b[200~") this.pasting = true;
      else if (part === "\x1b[201~") this.pasting = false;
      else if (!this.pasting && (part === "\r" || part === "\x1b[13u")) {
        submitted ||= this.size > 0 && !this.answering;
        this.size = 0;
        this.answering = false;
      } else if (part === "\x03" || part === "\x15") {
        this.size = 0;
        this.answering = false;
      } else if (part === "\x7f" || part === "\b") this.size = Math.max(0, this.size - 1);
      else if (part[0] >= " " && (this.size || part.trim())) this.size += part.length;
    }
    return submitted;
  }
}
