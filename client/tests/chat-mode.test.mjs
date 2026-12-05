import assert from "node:assert/strict";
import test from "node:test";

import {
  CODEX_PROMPT_SUBMIT_DELAY_MS,
  promptWritesForKind,
  writePromptSequence,
} from "../src/chat-mode.ts";

test("all agent prompts use bracketed paste followed by a separate enter", () => {
  for (const kind of ["codex", "claude", "opencode", "hermes", "grok"]) {
    assert.deepEqual(promptWritesForKind(kind, "review the diff\nkeep the formatting"), ["\x1b[200~review the diff\nkeep the formatting\x1b[201~", "\r"]);
  }
});

test("shell prompts submit with a trailing carriage return", () => {
  assert.deepEqual(promptWritesForKind("shell", "status"), ["status\r"]);
});

test("prompt write sequence preserves codex delay before enter", async () => {
  const writes = [];
  const delays = [];
  await writePromptSequence(
    "codex",
    "hello",
    async (data) => { writes.push(data); },
    async (ms) => { delays.push(ms); },
  );

  assert.deepEqual(writes, ["\x1b[200~hello\x1b[201~", "\r"]);
  assert.deepEqual(delays, [CODEX_PROMPT_SUBMIT_DELAY_MS]);
});

test("prompt write sequence gives Codex on Windows the longer delay its paste needs", async () => {
  const delays = [];
  await writePromptSequence("codex", "hello", async () => {}, async (ms) => { delays.push(ms); }, "win32");

  assert.equal(delays.length, 1);
  assert.ok(delays[0] > CODEX_PROMPT_SUBMIT_DELAY_MS, `${delays[0]} ms`);
});

test("failed writes propagate and never submit a partial message", async () => {
  const writes = [];
  await assert.rejects(writePromptSequence("claude", "hello", async (data) => {
    writes.push(data);
    throw new Error("PTY disconnected");
  }, async () => {}), /PTY disconnected/);
  assert.equal(writes.length, 1);
});
