import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const state = fs.mkdtempSync(path.join(os.tmpdir(), "athena-restore-many-"));
test.after(() => fs.rmSync(state, { recursive: true, force: true }));
process.env.CONTEXT_WORKSPACE_STATE_DIRECTORY = state;
const { ptyHost } = await import("../../dist-electron/pty-host-client.js");
const { restoreEmbeddedTerminals, spawnEmbeddedTerminal, forgetEmbeddedTerminalRestores } =
  await import("../../dist-electron/embedded-terminal.js");
const file = path.join(state, "embedded-terminals.json");
const saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
const panes = Array.from({ length: 41 }, (_, i) => ({
  id: "saved-" + i, kind: "shell", title: "Pane " + i, workspace: state,
  createdAt: "2026-12-12T12:00:00Z", resumeSessionId: null, providerSessionId: null, sessionLabel: null,
}));

test("updating another project and deferring a failed launch keep all 41 saved panes for retry", async (t) => {
  const other = path.join(state, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(file, JSON.stringify(panes));
  const spawn = t.mock.method(ptyHost, "spawn", async () => 123);
  const extra = await spawnEmbeddedTerminal(other, { kind: "shell" });
  assert.equal(extra.status, "running");
  assert.equal(saved().length, 42);
  spawn.mock.mockImplementationOnce(async () => { throw new Error("simulated PTY failure"); });
  const failed = await restoreEmbeddedTerminals([state]);
  assert.equal(failed.unrestored.length, 41);
  assert.equal(saved().length, 42);
  const restored = await restoreEmbeddedTerminals([state]);
  assert.deepEqual(restored.sessions.map((session) => session.title), panes.map((pane) => pane.title));
  assert.equal(restored.unrestored.length, 0);
  assert.equal(saved().length, 42);
  assert.ok(saved().some((pane) => pane.id === extra.id));
});

test("a BOM and a malformed row do not lose the valid rows or the original bytes", () => {
  const previous = "\uFEFF" + JSON.stringify([null, ...panes]);
  fs.writeFileSync(file, previous);
  assert.equal(forgetEmbeddedTerminalRestores(["saved-0"]), 1);
  assert.deepEqual(saved(), panes.slice(1));
  const backup = fs.readdirSync(state).find((name) => name.startsWith("embedded-terminals.invalid-"));
  assert.equal(fs.readFileSync(path.join(state, backup), "utf8"), previous);
});

test("a failed replacement keeps the last snapshot intact and reports the failure", (t) => {
  fs.writeFileSync(file, JSON.stringify(panes));
  t.mock.method(fs, "renameSync", () => { throw new Error("simulated storage failure"); });
  assert.throws(() => forgetEmbeddedTerminalRestores(["saved-0"]), /simulated storage failure/);
  assert.deepEqual(saved(), panes);
  assert.ok(fs.readdirSync(state).every((name) => !name.endsWith(".tmp")));
});
