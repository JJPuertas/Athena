import assert from "node:assert/strict";
import test from "node:test";
import { findTerminalUrls, terminalLinkTarget } from "../src/terminal-links.ts";

// A terminal buffer of the given width: each string is one row, and a row that starts with ">" continues the
// row above it (the terminal wrapped it). "W" cells are double width: one character over two cells.
function buffer(cols, rows) {
  const lines = rows.map((row) => {
    const isWrapped = row.startsWith(">");
    const cells = [];
    for (const char of isWrapped ? row.slice(1) : row) {
      if (char === "W") cells.push({ chars: "世", width: 2 }, { chars: "", width: 0 });
      else cells.push({ chars: char, width: 1 });
    }
    while (cells.length < cols) cells.push({ chars: "", width: 1 });
    return {
      isWrapped,
      length: cols,
      getCell: (x) => (cells[x] ? { getChars: () => cells[x].chars, getWidth: () => cells[x].width } : undefined),
    };
  });
  return { getLine: (y) => lines[y] };
}

test("an address on one row is found where it sits, without the punctuation after it", () => {
  const found = findTerminalUrls(buffer(60, ["See https://example.com/docs/start. Then go on."]), 1);
  assert.deepEqual(found, [{ url: "https://example.com/docs/start", start: { x: 5, y: 1 }, end: { x: 34, y: 1 } }]);
  assert.deepEqual(findTerminalUrls(buffer(60, ["nothing to see here"]), 1), []);
  assert.deepEqual(findTerminalUrls(buffer(60, ["one row"]), 5), []);
});

test("an address wrapped over several rows is one link, found from any of its rows", () => {
  const rows = ["Sign in: https://exam", ">ple.com/authorize?sta", ">te=abc123 and wait"];
  const whole = { url: "https://example.com/authorize?state=abc123", start: { x: 10, y: 1 }, end: { x: 9, y: 3 } };
  for (const line of [1, 2, 3]) assert.deepEqual(findTerminalUrls(buffer(21, rows), line), [whole]);
});

test("rows the terminal did not wrap are separate: an address does not run into the next line", () => {
  const rows = ["go to https://example.c", "om/next is not part of it"];
  assert.deepEqual(findTerminalUrls(buffer(23, rows), 1).map((match) => match.url), ["https://example.c"]);
  assert.deepEqual(findTerminalUrls(buffer(25, rows), 2), []);
});

test("only the addresses that touch the row asked about are returned", () => {
  const rows = ["first https://a.example/one", "plain row", "https://b.example/two and https://c.example/3"];
  assert.deepEqual(findTerminalUrls(buffer(50, rows), 3).map((match) => match.url), ["https://b.example/two", "https://c.example/3"]);
  assert.deepEqual(findTerminalUrls(buffer(50, rows), 2), []);
});

test("double-width characters before an address do not shift where it is", () => {
  const [found] = findTerminalUrls(buffer(40, ["WW https://example.com/x"]), 1);
  assert.deepEqual(found, { url: "https://example.com/x", start: { x: 6, y: 1 }, end: { x: 26, y: 1 } });
});

test("closing brackets belong to an address only when it opened them", () => {
  const urls = (row) => findTerminalUrls(buffer(80, [row]), 1).map((match) => match.url);
  assert.deepEqual(urls("(see https://example.com/a)"), ["https://example.com/a"]);
  assert.deepEqual(urls("https://example.com/wiki/Thing_(disambiguation)"), ["https://example.com/wiki/Thing_(disambiguation)"]);
});

test("a link is opened as a web address, shown as a file, or not at all", () => {
  assert.deepEqual(terminalLinkTarget(" https://example.com/a "), { kind: "web", url: "https://example.com/a" });
  assert.deepEqual(terminalLinkTarget("http://localhost:5173/"), { kind: "web", url: "http://localhost:5173/" });
  assert.deepEqual(terminalLinkTarget("file:///D:/work/notes.md"), { kind: "file", url: "file:///D:/work/notes.md" });
  for (const refused of ["javascript:alert(1)", "vscode://file/x", "mailto:someone@example.com", "not a link", ""]) {
    assert.equal(terminalLinkTarget(refused), null, refused);
  }
});
