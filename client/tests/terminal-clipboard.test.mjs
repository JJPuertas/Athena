import assert from "node:assert/strict";
import test from "node:test";
import { clipboardTextFromOsc52, terminalClipboardKey } from "../src/terminal-clipboard.ts";

const key = (name, modifiers = {}) => ({ key: name, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...modifiers });
const ctrl = { ctrlKey: true };
const ctrlShift = { ctrlKey: true, shiftKey: true };

test("Ctrl+C copies only when something is selected; otherwise it is left to interrupt the program", () => {
  assert.equal(terminalClipboardKey(key("c", ctrl), true, false), "copy");
  assert.equal(terminalClipboardKey(key("c", ctrl), false, false), null);
  assert.equal(terminalClipboardKey(key("C", ctrlShift), false, false), "copy");
  assert.equal(terminalClipboardKey(key("Insert", ctrl), true, false), "copy");
  assert.equal(terminalClipboardKey(key("Insert", ctrl), false, false), null);
});

test("Ctrl+V, Ctrl+Shift+V and Shift+Insert paste", () => {
  assert.equal(terminalClipboardKey(key("v", ctrl), false, false), "paste");
  assert.equal(terminalClipboardKey(key("V", ctrlShift), false, false), "paste");
  assert.equal(terminalClipboardKey(key("Insert", { shiftKey: true }), false, false), "paste");
});

test("other keys, and the same letters with Alt or without Ctrl, stay with the program", () => {
  assert.equal(terminalClipboardKey(key("c"), true, false), null);
  assert.equal(terminalClipboardKey(key("v"), false, false), null);
  assert.equal(terminalClipboardKey(key("v", { ctrlKey: true, altKey: true }), false, false), null);
  assert.equal(terminalClipboardKey(key("x", ctrl), true, false), null);
  assert.equal(terminalClipboardKey(key("Insert"), true, false), null);
});

test("on macOS nothing is taken: the Edit menu owns Cmd+C and Cmd+V, and Ctrl+C is the interrupt", () => {
  assert.equal(terminalClipboardKey(key("c", ctrl), true, true), null);
  assert.equal(terminalClipboardKey(key("v", ctrl), false, true), null);
  assert.equal(terminalClipboardKey(key("c", { metaKey: true }), true, true), null);
});

const osc52 = (text, targets = "c") => `${targets};${Buffer.from(text, "utf8").toString("base64")}`;

test("a program's copy request carries its text, whatever the target it names", () => {
  assert.equal(clipboardTextFromOsc52(osc52("plain text")), "plain text");
  assert.equal(clipboardTextFromOsc52(osc52("año ✓ \u{1f680}", "")), "año ✓ \u{1f680}");
  assert.equal(clipboardTextFromOsc52(osc52("two\nlines", "pc")), "two\nlines");
});

test("a request to read the clipboard, an empty one or a malformed one copies nothing", () => {
  for (const refused of ["c;?", "c;", "c", "", "c;not base64!", "c;%%%"]) {
    assert.equal(clipboardTextFromOsc52(refused), null, JSON.stringify(refused));
  }
});

test("copied text loses the padding a program painted at the end of each line, and nothing else", async () => {
  const { tidyCopiedText } = await import("../src/terminal-clipboard.ts");
  assert.equal(tidyCopiedText("first row      \r\nsecond row \t \nthird"), "first row\r\nsecond row\nthird");
  assert.equal(tidyCopiedText("  indented stays\n\n  blank line above stays   "), "  indented stays\n\n  blank line above stays");
  assert.equal(tidyCopiedText("   "), "");
});

test("keys of the view: find, the two ends of the conversation and the size of the text", async () => {
  const { terminalViewKey } = await import("../src/terminal-clipboard.ts");
  assert.equal(terminalViewKey(key("f", ctrl), false, false), "find");
  assert.equal(terminalViewKey(key("F", ctrlShift), true, false), "find");
  assert.equal(terminalViewKey(key("Home", ctrl), true, false), "top");
  assert.equal(terminalViewKey(key("End", ctrl), true, false), "bottom");
  assert.equal(terminalViewKey(key("=", ctrl), false, false), "zoomIn");
  assert.equal(terminalViewKey(key("+", ctrlShift), false, false), "zoomIn");
  assert.equal(terminalViewKey(key("-", ctrl), false, false), "zoomOut");
  assert.equal(terminalViewKey(key("0", ctrl), false, false), "zoomReset");
});

test("Ctrl+Home and Ctrl+End stay with a program that has no conversation above it; plain keys are never taken", async () => {
  const { terminalViewKey } = await import("../src/terminal-clipboard.ts");
  assert.equal(terminalViewKey(key("Home", ctrl), false, false), null);
  assert.equal(terminalViewKey(key("End", ctrl), false, false), null);
  assert.equal(terminalViewKey(key("f"), true, false), null);
  assert.equal(terminalViewKey(key("Home"), true, false), null);
  assert.equal(terminalViewKey(key("f", { ctrlKey: true, altKey: true }), true, false), null);
  // On macOS the command key does it, and Ctrl+F stays with the program.
  assert.equal(terminalViewKey(key("f", { metaKey: true }), true, true), "find");
  assert.equal(terminalViewKey(key("f", ctrl), true, true), null);
});

test("a paste is confirmed first only where each line would run: a shell, not a program that takes it as text", async () => {
  const { pasteNeedsConfirmation } = await import("../src/terminal-clipboard.ts");
  assert.equal(pasteNeedsConfirmation("git status", false), 0);
  assert.equal(pasteNeedsConfirmation("one\ntwo\nthree", false), 3);
  assert.equal(pasteNeedsConfirmation("one\r\ntwo\r\n", false), 2);
  // One line that ends in a line break runs without Enter.
  assert.equal(pasteNeedsConfirmation("rm -rf build\n", false), 1);
  assert.equal(pasteNeedsConfirmation("one\ntwo\nthree", true), 0);
});
