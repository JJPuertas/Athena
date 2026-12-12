import assert from "node:assert/strict";
import test from "node:test";

import {
  PromptSubmission,
  TERMINAL_IDLE_SETTLE_MS,
  TERMINAL_INPUT_TIMEOUT_MS,
  clearTerminalActivity,
  isTerminalActive,
  recordTerminalInputActivity,
  recordTerminalOutputActivity,
  resetTerminalActivityForTests,
  terminalLastOutputAt,
} from "../dist-electron/terminal-activity.js";

test.beforeEach(() => resetTerminalActivityForTests());

test("input keeps a terminal busy while waiting for the first output", () => {
  recordTerminalInputActivity("term-1", 1_000);

  assert.equal(isTerminalActive("term-1", 1_000 + TERMINAL_INPUT_TIMEOUT_MS - 1), true);
  assert.equal(isTerminalActive("term-1", 1_000 + TERMINAL_INPUT_TIMEOUT_MS), false);
});

test("output keeps a terminal busy until the stream settles", () => {
  recordTerminalInputActivity("term-1", 1_000);
  recordTerminalOutputActivity("term-1", 2_000);

  assert.equal(isTerminalActive("term-1", 2_000 + TERMINAL_IDLE_SETTLE_MS - 1), true);
  assert.equal(isTerminalActive("term-1", 2_000 + TERMINAL_IDLE_SETTLE_MS), false);
});

test("later output extends the idle settle window", () => {
  recordTerminalOutputActivity("term-1", 2_000);
  recordTerminalOutputActivity("term-1", 4_000);

  assert.equal(isTerminalActive("term-1", 4_000 + TERMINAL_IDLE_SETTLE_MS - 1), true);
  assert.equal(isTerminalActive("term-1", 4_000 + TERMINAL_IDLE_SETTLE_MS), false);
});

test("clearing terminal activity removes stale busy state", () => {
  recordTerminalInputActivity("term-1", 1_000);
  clearTerminalActivity("term-1");

  assert.equal(isTerminalActive("term-1", 1_001), false);
});

test("the last output time of a terminal is kept until its activity is cleared", () => {
  assert.equal(terminalLastOutputAt("term-1"), null);
  recordTerminalInputActivity("term-1", 1_000);
  assert.equal(terminalLastOutputAt("term-1"), null, "input is not output");
  recordTerminalOutputActivity("term-1", 2_000);
  recordTerminalOutputActivity("term-1", 4_000);
  assert.equal(terminalLastOutputAt("term-1"), 4_000);
  clearTerminalActivity("term-1");
  assert.equal(terminalLastOutputAt("term-1"), null);
});

test("a submitted prompt starts work, typing, redrawing, pasting and answering an approval do not", () => {
  const input = new PromptSubmission();
  for (const data of ["\r", "\x1b[A", "\x1b[<64;1;1M", "\x1b[1;1R", " ", "\r", "h", "i", "\x7f", "\x7f", "\r"]) {
    assert.equal(input.accept(data, false), false);
  }
  assert.equal(input.accept("\x1b[200~first\rsecond", false), false);
  assert.equal(input.accept("\rthird\x1b[201~", false), false);
  assert.equal(input.accept("\r", false), true);
  assert.equal(input.accept("\r", false), false);
  assert.equal(input.accept("new task\r", false), true);
  assert.equal(input.accept("1\r", true), false);
  assert.equal(input.accept("draft", false), false);
  assert.equal(input.accept("\x03", false), false);
  assert.equal(input.accept("\r", false), false);
  assert.equal(input.accept("\x1b[200~dictation\x1b[201~", false), false);
  assert.equal(input.accept("\r", false), true);
});
