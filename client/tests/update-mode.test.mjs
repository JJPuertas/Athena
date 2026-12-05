import assert from "node:assert/strict";
import test from "node:test";

import { resolveUpdateMode } from "../dist-electron/update-mode.js";

test("resolveUpdateMode disables updates in dev builds on every platform", () => {
  assert.equal(resolveUpdateMode("linux", false), "disabled");
  assert.equal(resolveUpdateMode("win32", false), "disabled");
  assert.equal(resolveUpdateMode("darwin", false), "disabled");
});

test("resolveUpdateMode disables updates in packaged builds on every platform (independent version)", () => {
  assert.equal(resolveUpdateMode("linux", true), "disabled");
  assert.equal(resolveUpdateMode("win32", true), "disabled");
  assert.equal(resolveUpdateMode("darwin", true), "disabled");
});
