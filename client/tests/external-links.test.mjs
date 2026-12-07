import assert from "node:assert/strict";
import test from "node:test";

import { localPathFromFileUrl, normalizeExternalUrl, resolveLocalPath } from "../dist-electron/external-links.js";

test("external URL opener allows http and https links", () => {
  assert.equal(normalizeExternalUrl("https://example.com/docs?q=athena"), "https://example.com/docs?q=athena");
  assert.equal(normalizeExternalUrl(" http://localhost:5173/path "), "http://localhost:5173/path");
});

test("external URL opener rejects local files and custom protocols", () => {
  assert.equal(normalizeExternalUrl("file:///etc/passwd"), null);
  assert.equal(normalizeExternalUrl("vscode://file/home/alan/project"), null);
  assert.equal(normalizeExternalUrl("javascript:alert(1)"), null);
});

test("external URL opener rejects malformed values", () => {
  assert.equal(normalizeExternalUrl("not a url"), null);
  assert.equal(normalizeExternalUrl(""), null);
});

// Agents embed links to the files they touch. They are shown in their folder, never run.
test("a file link becomes the local path it names, on Windows and elsewhere", () => {
  assert.equal(localPathFromFileUrl("file:///D:/work/client%20portal/notes.md", "desk", "win32"), "D:\\work\\client portal\\notes.md");
  assert.equal(localPathFromFileUrl("file:///srv/work/notes.md#L12", "desk", "linux"), "/srv/work/notes.md");
  // The machine's own name, as terminals write it, is this machine.
  assert.equal(localPathFromFileUrl("file://DESK/D:/work/notes.md", "desk", "win32"), "D:\\work\\notes.md");
  assert.equal(localPathFromFileUrl("file://localhost/srv/notes.md", "desk", "linux"), "/srv/notes.md");
});

test("a file link to another machine, a relative one or anything that is not a file is refused", () => {
  assert.equal(localPathFromFileUrl("file://fileserver/share/payload.exe", "desk", "win32"), null);
  assert.equal(localPathFromFileUrl("file:///no/drive/letter.txt", "desk", "win32"), null);
  assert.equal(localPathFromFileUrl("https://example.com/notes.md", "desk", "win32"), null);
  assert.equal(localPathFromFileUrl("notes.md", "desk", "win32"), null);
  assert.equal(localPathFromFileUrl("", "desk", "win32"), null);
});

// The files an agent names in its output: looked for on local drives only.
test("a path a pane names is taken as it is when absolute and inside the pane's workspace when not", () => {
  assert.equal(resolveLocalPath("D:\\work", "src\\app.ts", "win32"), "D:\\work\\src\\app.ts");
  assert.equal(resolveLocalPath("D:\\work", "src/app.ts", "win32"), "D:\\work\\src\\app.ts");
  assert.equal(resolveLocalPath("D:\\work", "..\\other\\notes.md", "win32"), "D:\\other\\notes.md");
  assert.equal(resolveLocalPath("D:\\work", "C:/tools/run.cmd", "win32"), "C:\\tools\\run.cmd");
  assert.equal(resolveLocalPath("/srv/work", "docs/guide.md", "linux"), "/srv/work/docs/guide.md");
  assert.equal(resolveLocalPath("", "/etc/hosts", "linux"), "/etc/hosts");
});

test("a network path is never looked at, whoever names it, and neither is a relative one without a workspace", () => {
  assert.equal(resolveLocalPath("D:\\work", "\\\\server\\share\\payload.exe", "win32"), null);
  assert.equal(resolveLocalPath("D:\\work", "//server/share/file.txt", "win32"), null);
  assert.equal(resolveLocalPath("\\\\server\\share", "notes.md", "win32"), null);
  assert.equal(resolveLocalPath("", "//server/share", "linux"), null);
  assert.equal(resolveLocalPath("", "src/app.ts", "win32"), null);
  assert.equal(resolveLocalPath("D:\\work", "", "win32"), null);
  assert.equal(resolveLocalPath("D:\\work", "x".repeat(500), "win32"), null);
});
