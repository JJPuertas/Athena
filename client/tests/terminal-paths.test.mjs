import assert from "node:assert/strict";
import test from "node:test";
import { findTerminalPaths } from "../src/terminal-links.ts";

// One row of a terminal as wide as its text.
function row(text) {
  const cells = Array.from(text, (char) => ({ getChars: () => char, getWidth: () => 1 }));
  const line = { isWrapped: false, length: cells.length, getCell: (x) => cells[x] };
  return { getLine: (y) => (y === 0 ? line : undefined) };
}
const paths = (text) => findTerminalPaths(row(text), 1).map((match) => match.path);

test("texts that may be files: with a folder in them, or on a drive", () => {
  assert.deepEqual(paths("Edited src/components/App.tsx and ..\\lib\\util.py today"), ["src/components/App.tsx", "..\\lib\\util.py"]);
  assert.deepEqual(paths("Saved D:\\work\\notes.md, then C:/tools/run.cmd"), ["D:\\work\\notes.md", "C:/tools/run.cmd"]);
  assert.deepEqual(paths("see D:\\notes.md"), ["D:\\notes.md"]);
  assert.deepEqual(paths("no path here, just words."), []);
});

test("the line and column after a file belong to the link, not to the path", () => {
  const [match] = findTerminalPaths(row("at src/app.ts:42:7 in main"), 1);
  assert.deepEqual(match, { path: "src/app.ts", start: { x: 4, y: 1 }, end: { x: 18, y: 1 } });
  assert.deepEqual(paths("src/app.ts:42."), ["src/app.ts"]);
});

test("the full stop that ends a sentence is not part of the name, and web addresses are left to their own links", () => {
  assert.deepEqual(paths("It is in docs/guide.md."), ["docs/guide.md"]);
  assert.deepEqual(paths("Read https://example.com/docs/start and docs/start.md"), ["docs/start.md"]);
});
