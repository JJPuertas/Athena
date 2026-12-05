import assert from "node:assert/strict";
import test from "node:test";

import {
  CODEX_WINDOWS_SUBMIT_BASE_DELAY_MS,
  CODEX_WINDOWS_SUBMIT_DELAY_PER_CHAR_MS,
  INPUT_SUBMIT_DELAY_MS,
  terminalInputWritesForKind,
} from "../dist-electron/input-sequencing.js";

test("Codex on Windows gets its Enter later the longer the pasted text is", () => {
  const body = `line one\nline two ${"x".repeat(300)}`;
  assert.deepEqual(terminalInputWritesForKind("codex", body, "win32"), [
    {
      data: `\x1b[200~${body}\x1b[201~`,
      delayAfterMs: CODEX_WINDOWS_SUBMIT_BASE_DELAY_MS + body.length * CODEX_WINDOWS_SUBMIT_DELAY_PER_CHAR_MS,
    },
    { data: "\r" },
  ]);
});

test("the wait leaves Codex on Windows twice the time it was measured to need", () => {
  // Codex 0.174 under ConPTY takes a paste in as keystrokes: it was done about 100 ms + 1.2 ms per character after
  // the paste was written, and for 120 ms more it reads an Enter as one more line of the paste.
  for (const chars of [1, 30, 330, 1_600, 4_000, 20_000]) {
    const needed = 100 + 1.2 * chars + 120;
    const [paste] = terminalInputWritesForKind("codex", "x".repeat(chars), "win32");
    assert.ok(paste.delayAfterMs >= 2 * needed, `${chars} characters: ${paste.delayAfterMs} ms`);
  }
});

test("Codex keeps the fixed delay where the terminal hands it a paste whole", () => {
  const body = "x".repeat(2_000);
  for (const platform of ["darwin", "linux", undefined]) {
    assert.deepEqual(terminalInputWritesForKind("codex", body, platform), [
      { data: `\x1b[200~${body}\x1b[201~`, delayAfterMs: INPUT_SUBMIT_DELAY_MS },
      { data: "\r" },
    ]);
  }
});

test("the other agents keep the fixed delay on Windows", () => {
  const body = "x".repeat(2_000);
  for (const kind of ["claude", "opencode", "hermes", "grok", "gemini"]) {
    assert.deepEqual(terminalInputWritesForKind(kind, body, "win32"), [
      { data: `\x1b[200~${body}\x1b[201~`, delayAfterMs: INPUT_SUBMIT_DELAY_MS },
      { data: "\r" },
    ]);
  }
});

test("a bare submit to Codex on Windows stays a single Enter", () => {
  assert.deepEqual(terminalInputWritesForKind("codex", "\r", "win32"), [{ data: "\r" }]);
});

const PASTE_SUBMIT_KINDS = ["codex", "claude", "opencode", "hermes", "gemini"];

test("agent TUI injection uses bracketed paste before submit", () => {
  for (const kind of PASTE_SUBMIT_KINDS) {
    assert.deepEqual(terminalInputWritesForKind(kind, "review the diff"), [
      { data: "\x1b[200~review the diff\x1b[201~", delayAfterMs: INPUT_SUBMIT_DELAY_MS },
      { data: "\r" },
    ]);
  }
});

test("agent TUI injection strips caller-provided submit newlines", () => {
  for (const kind of PASTE_SUBMIT_KINDS) {
    assert.deepEqual(terminalInputWritesForKind(kind, "review the diff\r\n"), [
      { data: "\x1b[200~review the diff\x1b[201~", delayAfterMs: INPUT_SUBMIT_DELAY_MS },
      { data: "\r" },
    ]);
  }
});

test("agent TUI injection keeps a multi-line body intact inside the paste", () => {
  const body = "[athena-msg id=1]\nMessage:\nline one\nline two";
  for (const kind of PASTE_SUBMIT_KINDS) {
    assert.deepEqual(terminalInputWritesForKind(kind, body), [
      { data: `\x1b[200~${body}\x1b[201~`, delayAfterMs: INPUT_SUBMIT_DELAY_MS },
      { data: "\r" },
    ]);
  }
});

test("agent TUI injection can submit an existing prompt", () => {
  for (const kind of PASTE_SUBMIT_KINDS) {
    assert.deepEqual(terminalInputWritesForKind(kind, "\r"), [{ data: "\r" }]);
  }
});

test("shell injection submits input with Enter in a single write", () => {
  assert.deepEqual(terminalInputWritesForKind("shell", "status\r"), [{ data: "status\r" }]);
});

test("shell injection adds submit when caller omits it", () => {
  assert.deepEqual(terminalInputWritesForKind("shell", "status"), [{ data: "status\r" }]);
});

test("shell injection of a bare submit stays a single Enter", () => {
  assert.deepEqual(terminalInputWritesForKind("shell", "\r"), [{ data: "\r" }]);
});
