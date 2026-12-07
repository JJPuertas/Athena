import assert from "node:assert/strict";
import test from "node:test";
import { terminalClipboardKey } from "../src/terminal-clipboard.ts";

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
