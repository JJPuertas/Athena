export const INPUT_SUBMIT_DELAY_MS = 250;
// Codex on Windows gets no bracketed paste from the console: the body reaches it as keystrokes, which it gathers
// into a paste of its own, and until it is done (and for 120 ms more) it reads an Enter as one more line of that
// paste instead of submitting. Measured with Codex 0.174 under ConPTY, it is done about 100 ms + 1.2 ms per
// character after the body is written; with the fixed delay a 330-character message stayed in its input box. So
// its Enter waits in proportion to the body, with room to spare.
export const CODEX_WINDOWS_SUBMIT_BASE_DELAY_MS = 500;
export const CODEX_WINDOWS_SUBMIT_DELAY_PER_CHAR_MS = 4;

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

// Interactive raw-mode TUIs whose input editor can swallow a trailing \r when it
// arrives coalesced with the message body (treating it as a literal newline, or
// paste-detecting the burst) instead of submitting. For these we paste the body
// atomically and submit with a separate, isolated Enter. `shell` is line-based and
// submits reliably from a single `text\r`, so it stays on the simple path.
const PASTE_SUBMIT_KINDS = new Set(["codex", "claude", "opencode", "hermes", "grok", "gemini"]);

export type TerminalInputWrite = {
  data: string;
  delayAfterMs?: number;
};

// `platform` is the host's, in Node's naming; callers that leave it out get the delays every platform shares.
export function terminalInputWritesForKind(kind: string, text: string, platform = ""): TerminalInputWrite[] {
  const prompt = stripTrailingSubmit(text);
  if (!prompt) return [{ data: "\r" }];

  if (!PASTE_SUBMIT_KINDS.has(kind)) return [{ data: `${prompt}\r` }];

  const submitDelayMs = kind === "codex" && platform === "win32"
    ? CODEX_WINDOWS_SUBMIT_BASE_DELAY_MS + prompt.length * CODEX_WINDOWS_SUBMIT_DELAY_PER_CHAR_MS
    : INPUT_SUBMIT_DELAY_MS;

  // Send the body as an atomic bracketed paste, let the TUI ingest/render it, then
  // submit with an isolated Enter so a multi-line body can't absorb the \r. This is
  // safe even for a TUI that never enabled bracketed paste: the unrecognized
  // \x1b[200~ escape is ignored, and the body text plus the isolated Enter still land.
  return [
    { data: `${BRACKETED_PASTE_START}${prompt}${BRACKETED_PASTE_END}`, delayAfterMs: submitDelayMs },
    { data: "\r" },
  ];
}

function stripTrailingSubmit(value: string): string {
  return value.replace(/[\r\n]+$/g, "");
}
