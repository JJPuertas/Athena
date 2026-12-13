import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSessionClosure, createClosedSessionsRecorder, lastClosedAgentIds } from "../dist-electron/closed-sessions.js";

const closedAt = "2026-12-05T14:03:11.512Z";
const empty = { closedAt, sessions: [] };
const registry = { claude: { label: "Claude Code" } };
const workspace = "D:\\proyecto";

function pane(kind, status = "running", title = "Revisión") {
  return {
    session: { kind, status, workspace, title },
    restore: { resumeSessionId: null, providerSessionId: null },
  };
}

function historyFile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "athena-closed-sessions-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, "state", "closed-sessions.json");
}

function record(file, closure) {
  createClosedSessionsRecorder(() => closure, () => file)();
}

function read(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("the first shutdown creates a readable UTF-8 history even without sessions", (t) => {
  const file = historyFile(t);
  record(file, empty);
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ version: 1, closures: [empty] }, null, 2) + "\n");
});

test("the last shutdown selects only its running agents, including a pane awaiting a native id", (t) => {
  const file = historyFile(t);
  const active = pane("claude");
  active.restore.id = "active";
  const closure = buildSessionClosure([active, pane("shell"), pane("claude", "exited")], closedAt, registry);
  assert.equal(closure.sessions[0].paneId, "active");
  const entries = ["dormant", "active"].map(id => ({ ...active.session, ...active.restore, id }));
  record(file, closure);
  assert.deepEqual([...lastClosedAgentIds(entries, null, file)], ["active"]);
  record(file, empty);
  assert.deepEqual([...lastClosedAgentIds(entries, null, file)], []);
});

test("legacy shutdown matches only the same native conversation, provider and project", t => {
  const file = historyFile(t);
  const active = pane("claude");
  active.restore.providerSessionId = "native";
  record(file, buildSessionClosure([active], closedAt, registry));
  const entry = { ...active.session, ...active.restore, id: "original" };
  const entries = [
    { ...entry, id: "older", providerSessionId: "different" },
    { ...entry, id: "another-folder", workspace: workspace + "-other" },
    { ...entry, id: "other-kind", kind: "codex" },
    entry,
  ];
  assert.deepEqual([...lastClosedAgentIds(entries, null, file)], ["original"]);
  assert.deepEqual([...lastClosedAgentIds(entries.slice(0, -1), null, file)], []);
});

test("a later shutdown prepends its snapshot and preserves manual edits", (t) => {
  const file = historyFile(t);
  record(file, empty);
  const previous = read(file);
  previous.closures[0].note = { text: "Revisión mañana", priority: 2 };
  previous.closures.push({ historical: "other fields" });
  previous.owner = "someone";
  fs.writeFileSync(file, JSON.stringify(previous));
  const next = { closedAt: "2026-12-06T09:00:00.000Z", sessions: [] };
  record(file, next);
  assert.deepEqual(read(file), { ...previous, closures: [next, ...previous.closures] });
});

test("only the oldest closure drops when a full history is updated", (t) => {
  const file = historyFile(t);
  const previous = Array.from({ length: 50 }, (_, index) => ({ index }));
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ version: 1, closures: previous }));
  record(file, empty);
  assert.deepEqual(read(file).closures, [empty, ...previous.slice(0, 49)]);
});

for (const [description, contents] of [
  ["broken JSON", "{incomplete"],
  ["a top-level list", "[]"],
  ["a non-list closures field", '{"version":1,"closures":{}}'],
  ["an unknown format version", '{"version":2,"closures":[]}'],
]) {
  test(description + " is preserved verbatim beside the new history", (t) => {
    const file = historyFile(t);
    const directory = path.dirname(file);
    fs.mkdirSync(directory);
    fs.writeFileSync(file, contents);
    const errors = t.mock.method(console, "error", () => {});
    record(file, empty);
    const backups = fs.readdirSync(directory).filter((name) => /^closed-sessions\.invalid-.+\.json$/.test(name));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(directory, backups[0]), "utf8"), contents);
    assert.deepEqual(read(file), { version: 1, closures: [empty] });
    assert.ok(errors.mock.callCount() > 0);
  });
}

test("only running conversations are captured with their preferred restore identity", () => {
  const active = pane("claude");
  active.restore = { resumeSessionId: "resume-id", providerSessionId: "provider-id" };
  const closure = buildSessionClosure([
    pane("shell"), pane("shell", "running", "Install Claude Code"),
    pane("claude", "exited"), pane("claude", "failed"), active,
  ], closedAt, registry);
  assert.deepEqual(closure, {
    closedAt, sessions: [{ cli: "Claude Code", kind: "claude", sessionId: "resume-id", workspace, title: "Revisión" }],
  });
});

test("the provider id is used when there is no explicit resume id, and an unknown id stays null", () => {
  const known = pane("claude");
  known.restore.providerSessionId = "discovered";
  const { sessions } = buildSessionClosure([known, pane("claude")], closedAt, registry);
  assert.deepEqual(sessions.map((session) => session.sessionId), ["discovered", null]);
});

test("a newly registered agent is recorded with its registry label", () => {
  const { sessions } = buildSessionClosure([pane("future")], closedAt, { future: { label: "Future CLI" } });
  assert.deepEqual(sessions, [{ cli: "Future CLI", kind: "future", sessionId: null, workspace, title: "Revisión" }]);
});

test("two shutdown notifications capture and persist the running terminals only once", (t) => {
  const file = historyFile(t);
  const snapshot = t.mock.fn(() => empty);
  const onShutdown = createClosedSessionsRecorder(snapshot, () => file);
  onShutdown();
  onShutdown();
  assert.equal(snapshot.mock.callCount(), 1);
  assert.deepEqual(read(file).closures, [empty]);
});

test("a directory at the log path is left in place and the error cannot interrupt shutdown", (t) => {
  const file = historyFile(t);
  fs.mkdirSync(file, { recursive: true });
  const errors = t.mock.method(console, "error", () => {});
  assert.doesNotThrow(() => record(file, empty));
  assert.ok(fs.statSync(file).isDirectory());
  assert.ok(errors.mock.callCount() > 0);
});

test("a failed atomic replacement keeps the old file and cleans up the temporary file", (t) => {
  const file = historyFile(t);
  record(file, empty);
  const original = fs.readFileSync(file);
  const errors = t.mock.method(console, "error", () => {});
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("rename failed"); });
  assert.doesNotThrow(() => record(file, { closedAt: "2026-12-06T09:00:00.000Z", sessions: [] }));
  assert.equal(rename.mock.callCount(), 1);
  const [temporary, destination] = rename.mock.calls[0].arguments;
  assert.equal(path.dirname(temporary), path.dirname(file));
  assert.notEqual(temporary, file);
  assert.equal(destination, file);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.ok(errors.mock.callCount() > 0);
});
