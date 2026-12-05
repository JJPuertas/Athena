import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  ORCHESTRATOR_MAX_WORKERS,
  ORCHESTRATOR_MISSING_WORKER_GRACE_MS,
  ORCHESTRATOR_POLL_MS,
  ORCHESTRATOR_UNSUPPORTED_MESSAGE,
  OrchestratorEngine,
  isOrchestratorId,
  newOrchestratorId,
  orchestratorMailboxPaths,
  orchestratorWorkerTitle,
  parseTaskFileName,
  supportsOrchestrator,
} from "../dist-electron/orchestrator.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "athena-orchestrator-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const MAILBOX_ID = "0a1b2c3d";
const START = Date.parse("2026-01-10T10:00:00.000Z");
let workspaceCount = 0;

function newWorkspace() {
  workspaceCount += 1;
  const workspace = path.join(root, `demo-${workspaceCount}`);
  fs.mkdirSync(workspace, { recursive: true });
  return workspace;
}

function fakeHost(workspace, overrides = {}) {
  const host = {
    clock: START,
    panes: [],
    spawned: [],
    messages: [],
    installed: new Set(["codex", "claude", "gemini"]),
    messageStates: new Map(),
    spawnError: null,
    nextWorker: 1,
    listPanes: () => host.panes.map((pane) => ({ ...pane })),
    agentInstalled: async (kind) => host.installed.has(kind),
    spawnWorker: async (spawnWorkspace, request) => {
      if (host.spawnError) throw new Error(host.spawnError);
      const pane = {
        id: `worker-${host.nextWorker++}`,
        kind: request.kind,
        title: request.title,
        workspace: spawnWorkspace,
        createdAt: new Date(host.clock).toISOString(),
      };
      host.spawned.push({ workspace: spawnWorkspace, ...request });
      host.panes.push(pane);
      return { ...pane };
    },
    sendMessage: async (paneId, text) => {
      const id = `msg-${host.messages.length + 1}`;
      host.messages.push({ id, paneId, text });
      return id;
    },
    messageState: (id) => host.messageStates.get(id) ?? "unknown",
    now: () => host.clock,
    ...overrides,
  };
  host.orchestrator = { id: "orch-1", kind: "claude", title: "Claude", workspace, createdAt: new Date(START - 60_000).toISOString() };
  host.panes.push(host.orchestrator);
  return host;
}

function fakeTimers() {
  const pending = new Set();
  return {
    pending,
    setTimer: (callback, delayMs) => {
      const handle = { callback, delayMs };
      pending.add(handle);
      return handle;
    },
    clearTimer: (handle) => pending.delete(handle),
  };
}

async function setup(options = {}) {
  const workspace = options.workspace ?? newWorkspace();
  const host = options.host ?? fakeHost(workspace);
  const timers = fakeTimers();
  const engine = new OrchestratorEngine(host, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const paths = orchestratorMailboxPaths(workspace, MAILBOX_ID);
  if (options.enable !== false) await engine.enable(host.orchestrator, MAILBOX_ID, { restored: options.restored ?? false });
  host.messages.length = options.keepMessages ? host.messages.length : 0;
  return { workspace, host, engine, paths, timers };
}

/** Runs `count` polling passes, `stepMs` apart on the fake clock. */
async function scans(engine, host, count = 2, stepMs = ORCHESTRATOR_POLL_MS) {
  for (let index = 0; index < count; index += 1) {
    host.clock += stepMs;
    await engine.scan();
  }
}

function writeTask(paths, name, text = "Review the parser module and list any bugs you find.") {
  fs.writeFileSync(path.join(paths.tasksDir, name), text, "utf8");
}

function writeReply(paths, name, text = "No bugs found.") {
  fs.writeFileSync(path.join(paths.repliesDir, name), text, "utf8");
}

function messagesTo(host, paneId) {
  return host.messages.filter((message) => message.paneId === paneId);
}

function readState(paths) {
  return JSON.parse(fs.readFileSync(paths.statePath, "utf8"));
}

test("task file names: number, agent and worker name, nothing guessed", () => {
  assert.deepEqual(parseTaskFileName("01-codex-review.md"), { file: "01-codex-review.md", number: 1, agent: "codex", name: "review" });
  assert.deepEqual(parseTaskFileName("117-gemini-code-review.md"), { file: "117-gemini-code-review.md", number: 117, agent: "gemini", name: "code-review" });
  assert.deepEqual(parseTaskFileName("02-claude-tests2.md"), { file: "02-claude-tests2.md", number: 2, agent: "claude", name: "tests2" });
  assert.deepEqual(parseTaskFileName(`03-codex-${"a".repeat(40)}.md`)?.name, "a".repeat(40));
  for (const invalid of [
    "1-codex-review.md",
    "01-grok-review.md",
    "01-codex-.md",
    "01-codex--review.md",
    "01-codex-review.txt",
    "01-codex-review.md.tmp",
    "01-codex-re_view.md",
    "01-codex-re view.md",
    `01-codex-${"a".repeat(41)}.md`,
    "codex-review.md",
    "notes.md",
  ]) {
    assert.equal(parseTaskFileName(invalid), null, invalid);
  }
});

test("upper case task names are accepted and normalized", () => {
  assert.deepEqual(parseTaskFileName("04-CLAUDE-Tests.MD"), { file: "04-CLAUDE-Tests.MD", number: 4, agent: "claude", name: "tests" });
  assert.deepEqual(parseTaskFileName("05-Gemini-Docs-Check.md"), { file: "05-Gemini-Docs-Check.md", number: 5, agent: "gemini", name: "docs-check" });
});

test("only Codex, Claude and Gemini panes can orchestrate", async () => {
  assert.equal(supportsOrchestrator("codex"), true);
  assert.equal(supportsOrchestrator("claude"), true);
  assert.equal(supportsOrchestrator("gemini"), true);
  for (const kind of ["shell", "hermes", "opencode", "grok"]) assert.equal(supportsOrchestrator(kind), false, kind);
  assert.equal(ORCHESTRATOR_UNSUPPORTED_MESSAGE, "Orchestrator mode is available for Codex, Claude and Gemini panes.");

  const { engine, host, workspace } = await setup({ enable: false });
  const shell = { id: "shell-1", kind: "shell", title: "Shell", workspace, createdAt: new Date(START).toISOString() };
  await assert.rejects(engine.enable(shell, MAILBOX_ID), { message: ORCHESTRATOR_UNSUPPORTED_MESSAGE });
  assert.equal(fs.existsSync(path.join(workspace, ".athena")), false);
  assert.deepEqual(host.messages, []);
});

test("mailbox ids are 8 hex characters", () => {
  const id = newOrchestratorId();
  assert.match(id, /^[0-9a-f]{8}$/);
  assert.notEqual(newOrchestratorId(), id);
  assert.equal(isOrchestratorId(id), true);
  for (const invalid of ["0A1B2C3D", "0a1b2c3", "0a1b2c3d4", "../x", null, 12345678]) assert.equal(isOrchestratorId(invalid), false, String(invalid));
});

test("worker titles follow the pane default title", () => {
  assert.equal(orchestratorWorkerTitle("codex", "review"), "Codex · review");
  assert.equal(orchestratorWorkerTitle("claude", "tests"), "Claude · tests");
  assert.equal(orchestratorWorkerTitle("gemini", "docs"), "Gemini · docs");
});

test("enabling creates the mailbox, its README and one activation message", async () => {
  const workspace = newWorkspace();
  const host = fakeHost(workspace);
  host.installed = new Set(["codex", "claude"]);
  const { engine, paths } = await setup({ workspace, host, keepMessages: true });

  for (const target of [paths.tasksDir, paths.repliesDir]) assert.ok(fs.statSync(target).isDirectory(), target);
  for (const target of [paths.readmePath, paths.statusPath, paths.statePath]) assert.ok(fs.statSync(target).isFile(), target);
  assert.equal(paths.dir, path.join(workspace, ".athena", "orchestrator", MAILBOX_ID));
  assert.equal(readState(paths).id, MAILBOX_ID);

  const readme = fs.readFileSync(paths.readmePath, "utf8");
  assert.ok(readme.split("\n").length <= 42, `README has ${readme.split("\n").length} lines`);
  assert.ok(readme.includes(paths.tasksDir));
  assert.ok(readme.includes(paths.repliesDir));
  assert.match(readme, /NN-<agent>-<name>\.md/);
  assert.match(readme, /self-contained/);
  assert.match(readme, /same worker/);
  assert.match(readme, /At most 4/);
  assert.match(readme, /permission/);
  assert.match(readme, /Installed now: codex, claude\./);
  assert.match(readme, /Not installed: gemini\./);

  const sent = messagesTo(host, "orch-1");
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(paths.readmePath), sent[0].text);
  assert.match(sent[0].text, /Orchestrator mode is on/);

  // Already on: nothing changes and nothing is sent.
  assert.equal(await engine.enable(host.orchestrator, MAILBOX_ID), false);
  assert.equal(messagesTo(host, "orch-1").length, 1);
});

test("disabling sends one message and stops dispatching; disabling again does nothing", async () => {
  const { engine, host, paths, timers } = await setup();
  assert.equal(timers.pending.size, 1);
  assert.equal(await engine.disable("orch-1"), true);
  assert.equal(timers.pending.size, 0);
  const sent = messagesTo(host, "orch-1");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Orchestrator mode is off/);
  assert.match(sent[0].text, /no longer dispatch/);

  writeTask(paths, "01-codex-review.md");
  await scans(engine, host, 3);
  assert.deepEqual(host.spawned, []);
  assert.equal(await engine.disable("orch-1"), false);
  assert.equal(host.messages.length, 1);
});

test("the workspace .athena/.gitignore is created once and never overwritten", async () => {
  const fresh = await setup();
  assert.equal(fs.readFileSync(path.join(fresh.workspace, ".athena", ".gitignore"), "utf8"), "*\n");

  const workspace = newWorkspace();
  fs.mkdirSync(path.join(workspace, ".athena"));
  fs.writeFileSync(path.join(workspace, ".athena", ".gitignore"), "cache/\n", "utf8");
  await setup({ workspace });
  assert.equal(fs.readFileSync(path.join(workspace, ".athena", ".gitignore"), "utf8"), "cache/\n");
});

test("a task counts only when non-empty and unchanged across two passes", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md", "");
  await scans(engine, host, 3);
  assert.equal(host.spawned.length, 0, "an empty task is never dispatched");

  writeTask(paths, "01-codex-review.md", "Review the parser");
  await scans(engine, host, 1);
  assert.equal(host.spawned.length, 0, "first sight is not enough");
  fs.appendFileSync(path.join(paths.tasksDir, "01-codex-review.md"), " module and list any bugs.");
  await scans(engine, host, 1);
  assert.equal(host.spawned.length, 0, "the agent is still writing");
  await scans(engine, host, 1);
  assert.equal(host.spawned.length, 1);
});

test("a new task opens a worker with the right kind, title and a handoff that points at files", async () => {
  const { engine, host, paths, workspace } = await setup();
  writeTask(paths, "01-codex-review.md", "UNIQUE-PROMPT-BODY: review the parser.");
  await scans(engine, host);

  assert.equal(host.spawned.length, 1);
  const [spawn] = host.spawned;
  assert.equal(spawn.workspace, workspace);
  assert.equal(spawn.kind, "codex");
  assert.equal(spawn.title, "Codex · review");
  const taskPath = path.join(paths.tasksDir, "01-codex-review.md");
  const replyPath = path.join(paths.repliesDir, "01-codex-review.md");
  assert.ok(spawn.task.includes(taskPath), spawn.task);
  assert.ok(spawn.task.includes(replyPath), spawn.task);
  assert.ok(spawn.task.includes("\"Claude\""), "the handoff names the orchestrator pane");
  assert.match(spawn.task, /reads only/);
  assert.match(spawn.task, /cannot finish/);
  assert.equal(spawn.task.includes("UNIQUE-PROMPT-BODY"), false, "the task is never inlined");

  // Once per task file.
  await scans(engine, host, 3);
  assert.equal(host.spawned.length, 1);
  assert.equal(readState(paths).tasks["01-codex-review.md"].state, "dispatched");
  const status = fs.readFileSync(paths.statusPath, "utf8");
  assert.ok(status.includes("01-codex-review.md"));
  assert.ok(status.includes("Codex · review"));
  assert.ok(status.includes(replyPath));
});

test("a later task for the same worker goes to its running pane as a message", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-claude-tests.md");
  await scans(engine, host);
  assert.equal(host.spawned.length, 1);
  const worker = host.panes.find((pane) => pane.title === "Claude · tests");

  writeTask(paths, "02-CLAUDE-Tests.md", "Now add a test for the empty input case.");
  // A pane that has only just opened is still starting its agent: wait before typing into it.
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, worker.id).length, 0);
  host.clock += 30_000;
  await scans(engine, host, 1);

  assert.equal(host.spawned.length, 1, "no second worker");
  const sent = messagesTo(host, worker.id);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(path.join(paths.tasksDir, "02-CLAUDE-Tests.md")), sent[0].text);
  assert.ok(sent[0].text.includes(path.join(paths.repliesDir, "02-CLAUDE-Tests.md")), sent[0].text);
  await scans(engine, host, 3);
  assert.equal(messagesTo(host, worker.id).length, 1);
});

test("a task that would need a fifth worker gets a reply written by ATHENA", async () => {
  const { engine, host, paths } = await setup();
  const names = ["review", "tests", "docs", "lint", "bench"];
  names.forEach((name, index) => writeTask(paths, `0${index + 1}-codex-${name}.md`));
  await scans(engine, host, 12);

  assert.equal(ORCHESTRATOR_MAX_WORKERS, 4);
  assert.deepEqual(host.spawned.map((spawn) => spawn.title), ["Codex · review", "Codex · tests", "Codex · docs", "Codex · lint"]);
  const reply = fs.readFileSync(path.join(paths.repliesDir, "05-codex-bench.md"), "utf8");
  assert.match(reply, /ATHENA/);
  assert.match(reply, /4/);
  assert.equal(readState(paths).tasks["05-codex-bench.md"].state, "not-dispatched");

  // That reply is announced like any other.
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes(path.join(paths.repliesDir, "05-codex-bench.md")));

  // A worker that exits frees its slot.
  host.panes = host.panes.filter((pane) => pane.title !== "Codex · docs");
  writeTask(paths, "06-gemini-bench.md");
  await scans(engine, host, 3);
  assert.equal(host.spawned.at(-1).title, "Gemini · bench");
});

test("a missing agent CLI or a failed spawn gets a reply written by ATHENA", async () => {
  const { engine, host, paths } = await setup();
  host.installed.delete("gemini");
  writeTask(paths, "01-gemini-docs.md");
  await scans(engine, host);
  assert.equal(host.spawned.length, 0);
  assert.match(fs.readFileSync(path.join(paths.repliesDir, "01-gemini-docs.md"), "utf8"), /not installed/);

  host.spawnError = "PTY host unavailable";
  writeTask(paths, "02-codex-review.md");
  await scans(engine, host);
  assert.equal(host.spawned.length, 0);
  assert.match(fs.readFileSync(path.join(paths.repliesDir, "02-codex-review.md"), "utf8"), /PTY host unavailable/);
  assert.equal(readState(paths).tasks["02-codex-review.md"].state, "not-dispatched");

  await scans(engine, host, 3);
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 2, notices.map((notice) => notice.text).join("\n"));
});

test("a reply is announced once, with the worker title and the absolute reply path", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  writeReply(paths, "01-codex-review.md", "Partial");
  await scans(engine, host, 1);
  assert.equal(messagesTo(host, "orch-1").length, 0, "a reply being written is not announced");
  fs.appendFileSync(path.join(paths.repliesDir, "01-codex-review.md"), " and complete.");
  await scans(engine, host, 1);
  assert.equal(messagesTo(host, "orch-1").length, 0);
  await scans(engine, host, 1);

  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("Codex · review"), notices[0].text);
  assert.ok(notices[0].text.includes(path.join(paths.repliesDir, "01-codex-review.md")), notices[0].text);
  await scans(engine, host, 4);
  assert.equal(messagesTo(host, "orch-1").length, 1);
  assert.equal(readState(paths).tasks["01-codex-review.md"].state, "replied");
});

test("a worker turn that ends without a reply is announced once", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  const worker = host.panes.find((pane) => pane.title === "Codex · review");

  engine.noteAttention({ id: worker.id, kind: "update", reason: "bell", message: null });
  await scans(engine, host, 1);
  assert.equal(messagesTo(host, "orch-1").length, 0, "only a finished turn counts");

  engine.noteAttention({ id: worker.id, kind: "update", reason: "turn-complete", message: null });
  await scans(engine, host, 1);
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("Codex · review"), notices[0].text);
  assert.match(notices[0].text, /without/);
  assert.match(notices[0].text, /waiting for input/);

  engine.noteAttention({ id: worker.id, kind: "update", reason: "turn-complete", message: null });
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 1);

  // A later reply is still announced.
  writeReply(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 2);
});

test("a finished turn whose reply is already on disk is not reported as missing", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  const worker = host.panes.find((pane) => pane.title === "Codex · review");
  writeReply(paths, "01-codex-review.md");
  engine.noteAttention({ id: worker.id, kind: "update", reason: "turn-complete", message: null });
  await scans(engine, host, 3);
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0].text, /without/);
});

test("a turn that ended before a queued follow-up reached the worker does not count", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  const worker = host.panes.find((pane) => pane.title === "Codex · review");
  writeReply(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 1);

  host.clock += 30_000;
  writeTask(paths, "02-codex-review.md");
  await scans(engine, host, 2);
  const handoff = messagesTo(host, worker.id)[0];
  assert.ok(handoff);
  host.messageStates.set(handoff.id, "pending");
  engine.noteAttention({ id: worker.id, kind: "update", reason: "turn-complete", message: null });
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 1, "that turn was the previous task");

  host.messageStates.set(handoff.id, "delivered");
  engine.noteAttention({ id: worker.id, kind: "update", reason: "turn-complete", message: null });
  await scans(engine, host, 1);
  assert.equal(messagesTo(host, "orch-1").length, 2);
});

test("a worker that exits with a task unanswered gets its reply written by ATHENA", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  writeTask(paths, "02-claude-tests.md");
  await scans(engine, host, 3);
  const codex = host.panes.find((pane) => pane.title === "Codex · review");
  const claude = host.panes.find((pane) => pane.title === "Claude · tests");
  writeReply(paths, "02-claude-tests.md", "All tests pass.");
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 1);

  host.panes = host.panes.filter((pane) => pane.id !== codex.id && pane.id !== claude.id);
  await engine.paneExited(codex.id);
  await engine.paneExited(claude.id);
  const reply = fs.readFileSync(path.join(paths.repliesDir, "01-codex-review.md"), "utf8");
  assert.match(reply, /ATHENA/);
  assert.ok(reply.includes("Codex · review"));
  assert.equal(fs.readFileSync(path.join(paths.repliesDir, "02-claude-tests.md"), "utf8"), "All tests pass.", "an answered task keeps its reply");
  assert.equal(readState(paths).tasks["01-codex-review.md"].state, "worker-exited");

  await scans(engine, host, 2);
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 2);
  assert.ok(notices[1].text.includes(path.join(paths.repliesDir, "01-codex-review.md")));
});

test("after a restart nothing is dispatched or announced twice, and a restored pane gets no activation message", async () => {
  const workspace = newWorkspace();
  const first = await setup({ workspace });
  writeTask(first.paths, "01-codex-review.md");
  writeTask(first.paths, "02-claude-tests.md");
  await scans(first.engine, first.host, 3);
  writeReply(first.paths, "01-codex-review.md");
  await scans(first.engine, first.host, 2);
  assert.equal(first.host.spawned.length, 2);
  assert.equal(messagesTo(first.host, "orch-1").length, 1);

  // ATHENA restarts: every pane comes back under a new id.
  const host = fakeHost(workspace);
  host.orchestrator.id = "orch-2";
  host.panes.push(
    { id: "worker-21", kind: "codex", title: "Codex · review", workspace, createdAt: new Date(START).toISOString() },
    { id: "worker-22", kind: "claude", title: "Claude · tests", workspace, createdAt: new Date(START).toISOString() },
  );
  const second = await setup({ workspace, host, restored: true, keepMessages: true });
  assert.deepEqual(host.messages, [], "no activation message for a restored pane");
  await scans(second.engine, host, 4);
  assert.deepEqual(host.spawned, []);
  assert.deepEqual(host.messages, []);

  writeReply(second.paths, "02-claude-tests.md");
  await scans(second.engine, host, 2);
  assert.equal(host.messages.length, 1);
  assert.equal(host.messages[0].paneId, "orch-2");
  assert.ok(host.messages[0].text.includes("Claude · tests"));

  // A worker closed while ATHENA runs opens again for its next task.
  host.panes = host.panes.filter((pane) => pane.id !== "worker-21");
  writeTask(second.paths, "03-codex-review.md");
  await scans(second.engine, host, 2);
  assert.equal(host.spawned.length, 1, "the closed worker is opened again");
});

test("a notice or follow-up lost to a restart is sent again after the restore", async () => {
  const workspace = newWorkspace();
  const first = await setup({ workspace });
  writeTask(first.paths, "01-codex-review.md");
  await scans(first.engine, first.host, 2);
  writeReply(first.paths, "01-codex-review.md");
  await scans(first.engine, first.host, 2);
  const lostNotice = messagesTo(first.host, "orch-1")[0];
  first.host.clock += 30_000;
  writeTask(first.paths, "02-codex-review.md");
  await scans(first.engine, first.host, 2);
  const lostHandoff = messagesTo(first.host, "worker-1")[0];
  assert.ok(lostNotice && lostHandoff);

  const host = fakeHost(workspace);
  host.orchestrator.id = "orch-2";
  host.panes.push({ id: "worker-31", kind: "codex", title: "Codex · review", workspace, createdAt: new Date(START - 60_000).toISOString() });
  host.messageStates.set(lostNotice.id, "failed");
  host.messageStates.set(lostHandoff.id, "failed");
  const second = await setup({ workspace, host, restored: true, keepMessages: true });
  await scans(second.engine, host, 3);
  const notices = messagesTo(host, "orch-2");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes(path.join(second.paths.repliesDir, "01-codex-review.md")));
  const handoffs = messagesTo(host, "worker-31");
  assert.equal(handoffs.length, 1);
  assert.ok(handoffs[0].text.includes(path.join(second.paths.tasksDir, "02-codex-review.md")));
  await scans(second.engine, host, 3);
  assert.equal(host.messages.length, 2);
});

test("turning the mode off and on keeps the mailbox and does not dispatch twice", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  await engine.disable("orch-1");
  assert.equal(await engine.enable(host.orchestrator, MAILBOX_ID), true);
  await scans(engine, host, 3);
  assert.equal(host.spawned.length, 1);
});

test("an unknown task whose reply already exists is treated as answered, silently", async () => {
  const workspace = newWorkspace();
  const paths = orchestratorMailboxPaths(workspace, MAILBOX_ID);
  fs.mkdirSync(paths.tasksDir, { recursive: true });
  fs.mkdirSync(paths.repliesDir, { recursive: true });
  writeTask(paths, "01-codex-review.md");
  writeReply(paths, "01-codex-review.md");
  const { engine, host } = await setup({ workspace });
  await scans(engine, host, 4);
  assert.deepEqual(host.spawned, []);
  assert.deepEqual(host.messages, []);
  assert.equal(readState(paths).tasks["01-codex-review.md"].state, "already-answered");
});

test("badly named task files are reported once and listed as ignored", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "review-this.md");
  writeTask(paths, "01-grok-review.md");
  writeTask(paths, ".01-codex-review.md.swp");
  await scans(engine, host, 4);
  assert.deepEqual(host.spawned, []);
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("review-this.md"));
  assert.ok(notices[0].text.includes("01-grok-review.md"));
  assert.equal(notices[0].text.includes(".swp"), false, "hidden temporary files are not tasks");
  const status = fs.readFileSync(paths.statusPath, "utf8");
  assert.match(status, /Ignored/);
  assert.ok(status.includes("review-this.md"));

  // Still reported only once after the mode is turned off and on.
  await engine.disable("orch-1");
  await engine.enable(host.orchestrator, MAILBOX_ID);
  host.messages.length = 0;
  await scans(engine, host, 3);
  assert.deepEqual(host.messages, []);
});

test("one shared timer polls while any pane orchestrates, and an orchestrator that exits stops polling", async () => {
  const workspace = newWorkspace();
  const host = fakeHost(workspace);
  const second = { id: "orch-9", kind: "codex", title: "Codex", workspace, createdAt: new Date(START).toISOString() };
  host.panes.push(second);
  const timers = fakeTimers();
  const engine = new OrchestratorEngine(host, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  await engine.enable(host.orchestrator, MAILBOX_ID);
  await engine.enable(second, "0a1b2c3e");
  assert.equal(timers.pending.size, 1);
  assert.equal([...timers.pending][0].delayMs, ORCHESTRATOR_POLL_MS);

  await engine.paneExited("orch-1");
  assert.equal(timers.pending.size, 1);
  host.messages.length = 0;
  await engine.paneExited("orch-9");
  assert.equal(timers.pending.size, 0);
  assert.deepEqual(host.messages, [], "an exited orchestrator gets no message");

  const paths = orchestratorMailboxPaths(workspace, MAILBOX_ID);
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host, 3);
  assert.deepEqual(host.spawned, []);
});

test("the timer pass reschedules itself and keeps running while a pane orchestrates", async () => {
  const { host, paths, timers } = await setup();
  writeTask(paths, "01-codex-review.md");
  for (let pass = 0; pass < 2; pass += 1) {
    const [handle] = [...timers.pending];
    timers.pending.delete(handle);
    host.clock += ORCHESTRATOR_POLL_MS;
    await handle.callback();
    // The next pass is armed once this one has finished.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timers.pending.size, 1);
  }
  assert.equal(host.spawned.length, 1);
});

test("a worker that never comes back after a restore gets its reply written by ATHENA, after a grace period", async () => {
  const workspace = newWorkspace();
  const first = await setup({ workspace });
  writeTask(first.paths, "01-gemini-docs.md");
  await scans(first.engine, first.host, 2);
  assert.equal(first.host.spawned.length, 1);

  // Restored without its worker (its restore was deferred, or it was closed while the mode was off).
  const host = fakeHost(workspace);
  host.orchestrator.id = "orch-2";
  const second = await setup({ workspace, host, restored: true });
  await scans(second.engine, host, 4);
  assert.equal(fs.existsSync(path.join(second.paths.repliesDir, "01-gemini-docs.md")), false, "workers come back one by one");

  host.clock += ORCHESTRATOR_MISSING_WORKER_GRACE_MS;
  await scans(second.engine, host, 2);
  assert.match(fs.readFileSync(path.join(second.paths.repliesDir, "01-gemini-docs.md"), "utf8"), /no longer open/);
  const notices = messagesTo(host, "orch-2");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("Gemini · docs"));
});
