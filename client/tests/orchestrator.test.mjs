import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  ORCHESTRATOR_LONG_TASK_MS,
  ORCHESTRATOR_MAX_WORKERS,
  ORCHESTRATOR_MISSING_WORKER_GRACE_MS,
  ORCHESTRATOR_POLL_MS,
  ORCHESTRATOR_STALL_MS,
  ORCHESTRATOR_UNSUPPORTED_MESSAGE,
  OrchestratorEngine,
  isOrchestratorId,
  newOrchestratorId,
  orchestratorMailboxPaths,
  orchestratorWorkerTitle,
  parseTaskContent,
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

const TITLES = { codex: "Codex", claude: "Claude", gemini: "Gemini" };
let messageCount = 0;

function fakeHost(workspace, overrides = {}, orchestratorKind = "claude") {
  const host = {
    clock: START,
    panes: [],
    spawned: [],
    closed: [],
    messages: [],
    installed: new Set(["codex", "claude", "gemini"]),
    geminiModels: ["gemini-4-neon-high\tGemini 4 Neon (High)", "gemini-4-carbon-low\tGemini 4 Carbon (Low)"],
    messageStates: new Map(),
    spawnError: null,
    // Whether a new worker's provider session id is known (Claude assigns one at launch; Codex and Gemini later).
    sessionIds: true,
    nextWorker: 1,
    listPanes: () => host.panes.map((pane) => ({ ...pane })),
    agentInstalled: async (kind) => host.installed.has(kind),
    listAgentModels: async (kind) => {
      if (kind !== "gemini") return null;
      if (host.geminiModels instanceof Error) throw host.geminiModels;
      return host.geminiModels;
    },
    spawnWorker: async (spawnWorkspace, request) => {
      if (host.spawnError) throw new Error(host.spawnError);
      const number = host.nextWorker++;
      const pane = {
        id: `worker-${number}`,
        kind: request.kind,
        title: request.title,
        workspace: spawnWorkspace,
        createdAt: new Date(host.clock).toISOString(),
        providerSessionId: request.resumeSessionId ?? (host.sessionIds ? `session-${number}` : null),
        // As ATHENA does: a worker's pane remembers the mailbox whose replies folder it was launched with.
        workerOf: request.repliesPath.split("/")[2],
        binding: request.binding,
      };
      host.spawned.push({ workspace: spawnWorkspace, ...request });
      host.panes.push(pane);
      return { ...pane };
    },
    closeWorker: async (paneId) => {
      host.closed.push(paneId);
      host.panes = host.panes.filter((pane) => pane.id !== paneId);
    },
    sendMessage: async (paneId, text) => {
      messageCount += 1;
      const id = `msg-${messageCount}`;
      host.messages.push({ id, paneId, text });
      return id;
    },
    messageState: (id) => host.messageStates.get(id) ?? "delivered",
    now: () => host.clock,
    ...overrides,
  };
  host.orchestrator = {
    id: "orch-1",
    kind: orchestratorKind,
    title: TITLES[orchestratorKind],
    workspace,
    createdAt: new Date(START - 60_000).toISOString(),
    providerSessionId: null,
  };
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

const PROMPT = "Review the parser module and list any bugs you find.";

/** A task file: the header lines, a `---` line, then the prompt. */
function taskText(prompt = PROMPT, header = {}) {
  const fields = { model: "default", effort: "medium", ...header };
  const lines = Object.entries(fields).filter(([, value]) => value != null).map(([key, value]) => `${key}: ${value}`);
  return [...lines, "---", prompt].join("\n");
}

function writeTask(paths, name, text = taskText()) {
  fs.writeFileSync(path.join(paths.tasksDir, name), text, "utf8");
}

function workerPane(host, title) {
  return host.panes.find((pane) => pane.title === title);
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
  assert.ok(readme.split("\n").length <= 66, `README has ${readme.split("\n").length} lines`);
  for (const text of [paths.tasksDir, paths.repliesDir, "NN-<agent>-<name>.md", "self-contained", "same worker", "At most 8",
    "permission", "model: ", "effort: ", "---", "low|medium|high|xhigh|max", "cheap, fast model", "strongest model",
    "fresh: true", "context-from:", "stop: true", "`fable`", "user's Codex configuration", "Not installed now: gemini"]) {
    assert.ok(readme.includes(text), `README lacks ${text}`);
  }
  assert.doesNotMatch(readme, /agy models/, "no Gemini model list when Gemini is not installed");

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

  writeTask(paths, "01-codex-review.md", taskText("Review the parser"));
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
  writeTask(paths, "01-codex-review.md", taskText("UNIQUE-PROMPT-BODY: review the parser."));
  await scans(engine, host);

  assert.equal(host.spawned.length, 1);
  const [spawn] = host.spawned;
  assert.equal(spawn.workspace, workspace);
  assert.equal(spawn.kind, "codex");
  assert.equal(spawn.title, "Codex · review");
  // The mailbox's replies folder, as the worker sees it from the workspace it runs in.
  assert.equal(spawn.repliesPath, `.athena/orchestrator/${path.basename(paths.dir)}/replies`);
  assert.equal(path.resolve(workspace, spawn.repliesPath), paths.repliesDir);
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
  writeReply(paths, "01-claude-tests.md");

  writeTask(paths, "02-CLAUDE-Tests.md", taskText("Now add a test for the empty input case."));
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

test("a task that would need a ninth worker gets a reply written by ATHENA", async () => {
  const { engine, host, paths } = await setup();
  const names = ["review", "tests", "docs", "lint", "bench", "types", "build", "perf", "audit"];
  names.forEach((name, index) => writeTask(paths, `0${index + 1}-codex-${name}.md`));
  await scans(engine, host, 14);

  assert.equal(ORCHESTRATOR_MAX_WORKERS, 8);
  assert.deepEqual(host.spawned.map((spawn) => spawn.title), names.slice(0, 8).map((name) => `Codex · ${name}`));
  const reply = fs.readFileSync(path.join(paths.repliesDir, "09-codex-audit.md"), "utf8");
  assert.match(reply, /ATHENA/);
  assert.match(reply, /8/);
  assert.equal(readState(paths).tasks["09-codex-audit.md"].state, "not-dispatched");

  // That reply is announced like any other.
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes(path.join(paths.repliesDir, "09-codex-audit.md")));

  // A worker that exits frees its slot.
  host.panes = host.panes.filter((pane) => pane.title !== "Codex · docs");
  writeTask(paths, "10-gemini-bench.md");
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

test("a worker that stops to ask the user something is announced once, as a question only the user can answer", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  const worker = host.panes.find((pane) => pane.title === "Codex · review");

  engine.noteAttention({ id: worker.id, kind: "action", reason: "trust", message: "Asking to trust this folder" });
  await scans(engine, host, 1);
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("Codex · review"), notices[0].text);
  assert.match(notices[0].text, /asking the user/);
  assert.match(notices[0].text, /01-codex-review\.md/);
  assert.doesNotMatch(notices[0].text, /finished a turn/);

  engine.noteAttention({ id: worker.id, kind: "action", reason: "approval", message: "Waiting for your approval" });
  engine.noteAttention({ id: worker.id, kind: "update", reason: "turn-complete", message: null });
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 1, "one notice per task");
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
    { id: "worker-21", workerOf: MAILBOX_ID, restoredFrom: "worker-1", kind: "codex", title: "Codex · review", workspace, createdAt: new Date(START).toISOString() },
    { id: "worker-22", workerOf: MAILBOX_ID, restoredFrom: "worker-2", kind: "claude", title: "Claude · tests", workspace, createdAt: new Date(START).toISOString() },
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
  first.host.messageState = () => "pending"; // Both messages below really do enter the queue before the restart.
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
  host.panes.push({ id: "worker-31", workerOf: MAILBOX_ID, restoredFrom: "worker-1", kind: "codex", title: "Codex · review", workspace, createdAt: new Date(START - 60_000).toISOString() });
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

test("after ATHENA restarts, a worker that had not answered is told once to go on", async () => {
  const workspace = newWorkspace();
  const first = await setup({ workspace });
  writeTask(first.paths, "01-codex-review.md");
  writeTask(first.paths, "02-claude-tests.md");
  await scans(first.engine, first.host, 3);
  writeReply(first.paths, "02-claude-tests.md");
  await scans(first.engine, first.host, 2);

  // ATHENA restarts with the Codex worker in the middle of its task: its pane comes back on the same conversation.
  const host = fakeHost(workspace);
  host.orchestrator.id = "orch-2";
  host.panes.push(
    { id: "worker-41", workerOf: MAILBOX_ID, restoredFrom: "worker-1", kind: "codex", title: "Codex · review", workspace, createdAt: new Date(START).toISOString() },
    { id: "worker-42", workerOf: MAILBOX_ID, restoredFrom: "worker-2", kind: "claude", title: "Claude · tests", workspace, createdAt: new Date(START).toISOString() },
  );
  const second = await setup({ workspace, host, restored: true, keepMessages: true });
  await scans(second.engine, host, 2);
  assert.deepEqual(host.messages, [], "not while the restored pane is still starting");
  host.clock += 30_000;
  await scans(second.engine, host, 3);
  const reminders = messagesTo(host, "worker-41");
  assert.equal(reminders.length, 1);
  assert.ok(reminders[0].text.includes(path.join(second.paths.tasksDir, "01-codex-review.md")), reminders[0].text);
  assert.ok(reminders[0].text.includes(path.join(second.paths.repliesDir, "01-codex-review.md")), reminders[0].text);
  assert.deepEqual(messagesTo(host, "worker-42"), [], "a worker that had answered is left alone");
  assert.deepEqual(host.spawned, []);

  // A turn that ended before the reminder reached it is not a turn without a reply.
  host.messageStates.set(reminders[0].id, "pending");
  second.engine.noteAttention({ id: "worker-41", kind: "update", reason: "turn-complete", message: null });
  await scans(second.engine, host, 2);
  assert.deepEqual(messagesTo(host, "orch-2"), []);

  writeReply(second.paths, "01-codex-review.md");
  await scans(second.engine, host, 2);
  assert.equal(messagesTo(host, "orch-2").length, 1);
  assert.equal(messagesTo(host, "worker-41").length, 1);
});

test("a task answered while ATHENA was closed needs no reminder, and turning the mode off and on sends none", async () => {
  const workspace = newWorkspace();
  const first = await setup({ workspace });
  writeTask(first.paths, "01-codex-review.md");
  await scans(first.engine, first.host, 2);
  writeReply(first.paths, "01-codex-review.md");

  const host = fakeHost(workspace);
  host.panes.push({ id: "worker-51", workerOf: MAILBOX_ID, restoredFrom: "worker-1", kind: "codex", title: "Codex · review", workspace, createdAt: new Date(START - 60_000).toISOString() });
  const second = await setup({ workspace, host, restored: true, keepMessages: true });
  await scans(second.engine, host, 3);
  assert.deepEqual(messagesTo(host, "worker-51"), []);
  assert.equal(messagesTo(host, "orch-1").length, 1, "the reply is announced");

  const third = await setup();
  writeTask(third.paths, "01-codex-review.md");
  await scans(third.engine, third.host, 2);
  await third.engine.disable("orch-1");
  await third.engine.enable(third.host.orchestrator, MAILBOX_ID);
  third.host.clock += 30_000;
  await scans(third.engine, third.host, 3);
  assert.deepEqual(messagesTo(third.host, workerPane(third.host, "Codex · review").id), []);
});

test("a second task for a worker waits until it has answered the task it was opened with", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  writeTask(paths, "02-codex-review.md", taskText("Then check the tests."));
  await scans(engine, host, 2);
  assert.equal(host.spawned.length, 1);
  const worker = workerPane(host, "Codex · review");
  // The pane may still be starting, or busy with its first task: nothing is typed into it yet.
  host.clock += 60_000;
  await scans(engine, host, 3);
  assert.deepEqual(messagesTo(host, worker.id), []);
  assert.match(fs.readFileSync(paths.statusPath, "utf8"), /02-codex-review\.md \| Codex · review \| waiting to be handed over/);

  writeReply(paths, "01-codex-review.md");
  await scans(engine, host, 3);
  const handoffs = messagesTo(host, worker.id);
  assert.equal(handoffs.length, 1);
  assert.ok(handoffs[0].text.includes(path.join(paths.tasksDir, "02-codex-review.md")));
  assert.equal(host.spawned.length, 1);
});

test("a finished turn without evidence keeps the role occupied until its result arrives", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  writeTask(paths, "02-codex-review.md", taskText("Then check the tests."));
  await scans(engine, host, 2);
  const worker = workerPane(host, "Codex · review");
  host.clock += 60_000;
  engine.noteAttention({ id: worker.id, kind: "update", reason: "turn-complete", message: null });
  await scans(engine, host, 3);
  assert.equal(messagesTo(host, "orch-1").length, 1, "the orchestrator is told about the turn without a reply");
  assert.equal(messagesTo(host, worker.id).length, 0);
  writeReply(paths, "01-codex-review.md");
  await scans(engine, host, 3);
  assert.equal(messagesTo(host, worker.id).length, 1);
});

test("two orchestrators in one folder that use the same worker name get a worker each", async () => {
  const { engine, host, paths, workspace } = await setup();
  const other = { id: "orch-9", kind: "codex", title: "Codex", workspace, createdAt: new Date(START - 60_000).toISOString(), providerSessionId: null };
  host.panes.push(other);
  await engine.enable(other, "1b2c3d4e", { restored: true });
  const otherPaths = orchestratorMailboxPaths(workspace, "1b2c3d4e");

  writeTask(paths, "01-gemini-docs.md");
  await scans(engine, host, 2);
  writeTask(otherPaths, "01-gemini-docs.md");
  host.clock += 30_000;
  await scans(engine, host, 3);
  assert.equal(host.spawned.length, 2, "the second orchestrator does not borrow the first one's worker");
  const [mine, theirs] = host.panes.filter((pane) => pane.title === "Gemini · docs");
  assert.deepEqual([mine.workerOf, theirs.workerOf], [MAILBOX_ID, "1b2c3d4e"]);

  // Each follow-up and each stop reaches the orchestrator's own worker.
  writeReply(paths, "01-gemini-docs.md");
  writeReply(otherPaths, "01-gemini-docs.md");
  await scans(engine, host, 2);
  host.clock += 30_000;
  writeTask(otherPaths, "02-gemini-docs.md", taskText("Now the API section."));
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, theirs.id).length, 1);
  assert.deepEqual(messagesTo(host, mine.id), []);
  writeTask(paths, "02-gemini-docs.md", "stop: true\n");
  await scans(engine, host, 2);
  assert.deepEqual(host.closed, [mine.id]);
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

test("task headers: model, effort and the --- line, CRLF and a BOM accepted", () => {
  assert.deepEqual(parseTaskContent("model: opus\neffort: high\n---\nFix the bug."), {
    content: { kind: "work", model: "opus", effort: "high", fresh: false, contextFrom: [], prompt: "Fix the bug." },
  });
  const crlf = parseTaskContent("﻿Model: Default\r\nEFFORT: XHigh\r\n\r\n---\r\nLine one\r\n---\r\nLine two\r\n");
  assert.equal(crlf.content.model, "default");
  assert.equal(crlf.content.effort, "xhigh");
  assert.match(crlf.content.prompt, /Line one\n---\nLine two/, "only the first --- line ends the header");
  assert.equal(parseTaskContent("model: claude-opus-5-5:beta/x.y_z\neffort: low\n---\nGo.").content.model, "claude-opus-5-5:beta/x.y_z");
  assert.equal(parseTaskContent(`model: ${"m".repeat(80)}\neffort: low\n---\nGo.`).content.model, "m".repeat(80));
});

test("task headers: each missing line and each bad value is named", () => {
  const errors = (text) => parseTaskContent(text).errors?.join(" | ") ?? "";
  assert.match(errors("effort: high\n---\nGo."), /model:/);
  assert.doesNotMatch(errors("effort: high\n---\nGo."), /effort:/);
  assert.match(errors("model: opus\n---\nGo."), /effort:/);
  assert.match(errors("model: opus\neffort: high\nGo."), /---/);
  assert.match(errors("Just do the review, please."), /---/);
  assert.match(errors("model: two words\neffort: high\n---\nGo."), /model/);
  assert.match(errors(`model: ${"m".repeat(81)}\neffort: high\n---\nGo.`), /model/);
  assert.match(errors("model: -opus\neffort: high\n---\nGo."), /model/);
  assert.match(errors("model: opus\neffort: extreme\n---\nGo."), /low, medium, high, xhigh or max/);
  assert.match(errors("model: opus\neffort: high\n---\n   \n"), /prompt/);
  assert.match(errors("model: opus\neffort: high\ntemperature: 0\n---\nGo."), /temperature/);
  assert.match(errors("model: opus\nmodel: sonnet\neffort: high\n---\nGo."), /twice/);
  assert.match(errors("# Review\nmodel: opus\neffort: high\n---\nGo."), /# Review/);
  assert.match(errors("model: opus\neffort: high\nfresh: maybe\n---\nGo."), /fresh/);
  assert.match(errors("model: opus\neffort: high\ncontext-from: grok-review\n---\nGo."), /grok-review/);
});

test("task headers: fresh, context-from and stop", () => {
  const fresh = parseTaskContent("model: opus\neffort: high\nfresh: TRUE\ncontext-from: codex-review, Gemini-Docs\n---\nTake over.").content;
  assert.equal(fresh.fresh, true);
  assert.deepEqual(fresh.contextFrom, ["codex-review", "gemini-docs"]);
  assert.deepEqual(parseTaskContent("stop: true\n").content, { kind: "stop" });
  assert.deepEqual(parseTaskContent("stop: true\n---\n").content, { kind: "stop" });
  assert.deepEqual(parseTaskContent("model: opus\nstop: true\n").content, { kind: "stop" });
  assert.equal(parseTaskContent("model: opus\neffort: low\nstop: false\n---\nGo.").content.kind, "work");
});

test("a task whose header is missing a line gets a reply naming it, and no worker", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md", "effort: high\n---\nReview the parser.");
  writeTask(paths, "02-gemini-docs.md", "model: gemini-4-neon-high\n---\nWrite the docs.");
  await scans(engine, host, 3);
  assert.deepEqual(host.spawned, []);
  assert.match(fs.readFileSync(path.join(paths.repliesDir, "01-codex-review.md"), "utf8"), /model:/);
  assert.match(fs.readFileSync(path.join(paths.repliesDir, "02-gemini-docs.md"), "utf8"), /effort:/);
  assert.equal(readState(paths).tasks["01-codex-review.md"].state, "not-dispatched");
  assert.equal(messagesTo(host, "orch-1").length, 2, "both replies are announced");
});

test("a new worker launches with the chosen model and effort, shown on its pane", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-claude-design.md", taskText(PROMPT, { model: "fable", effort: "xhigh" }));
  writeTask(paths, "02-codex-rename.md", taskText(PROMPT, { model: "default", effort: "low" }));
  await scans(engine, host, 3);
  assert.deepEqual(host.spawned.map(({ kind, model, effort, sessionLabel, resumeSessionId }) => ({ kind, model, effort, sessionLabel, resumeSessionId })), [
    { kind: "claude", model: "fable", effort: "xhigh", sessionLabel: "fable · xhigh", resumeSessionId: null },
    { kind: "codex", model: null, effort: "low", sessionLabel: "default · low", resumeSessionId: null },
  ]);
});

test("a changed model or effort restarts the worker on its own conversation, with the task given at launch", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md", taskText(PROMPT, { model: "default", effort: "low" }));
  await scans(engine, host, 2);
  const first = workerPane(host, "Codex · review");
  host.clock += 30_000;
  writeTask(paths, "02-codex-review.md", taskText("Look again, harder.", { model: "gpt-x", effort: "xhigh" }));
  await scans(engine, host, 2);

  assert.deepEqual(host.closed, [first.id]);
  assert.equal(host.spawned.length, 2);
  const { task, binding, ...restart } = host.spawned[1];
  assert.equal(binding.role, "codex-review");
  assert.notEqual(binding.attempt, host.spawned[0].binding.attempt);
  assert.deepEqual({ ...restart, workspace: undefined }, {
    workspace: undefined, kind: "codex", title: "Codex · review", model: "gpt-x", effort: "xhigh",
    sessionLabel: "gpt-x · xhigh", resumeSessionId: first.providerSessionId,
    repliesPath: host.spawned[0].repliesPath,
  });
  // The task goes in with the launch: nothing is typed into a pane that is still starting.
  assert.ok(task.includes(path.join(paths.tasksDir, "02-codex-review.md")), task);
  assert.ok(task.includes(path.join(paths.repliesDir, "02-codex-review.md")), task);
  // ATHENA closed it: no "closed before replying" reply for the task it had not answered.
  await engine.paneExited(first.id);
  assert.equal(fs.existsSync(path.join(paths.repliesDir, "01-codex-review.md")), false);
  assert.equal(readState(paths).tasks["01-codex-review.md"].state, "superseded");

  const second = workerPane(host, "Codex · review");
  const record = readState(paths).tasks["02-codex-review.md"];
  assert.deepEqual([record.state, record.workerPaneId, record.model, record.effort], ["dispatched", second.id, "gpt-x", "xhigh"]);
  host.clock += 30_000;
  await scans(engine, host, 3);
  assert.deepEqual(messagesTo(host, second.id), [], "the reopened pane is sent no message");
  assert.equal(host.spawned.length, 2);
  assert.deepEqual(messagesTo(host, "orch-1"), [], "nothing was reported as a failure");
});

test("a restarted worker that takes over other workers' context is told to read it at launch", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-gemini-docs.md");
  writeTask(paths, "02-codex-review.md", taskText(PROMPT, { model: "default", effort: "low" }));
  await scans(engine, host, 3);
  writeReply(paths, "01-gemini-docs.md");
  host.clock += 30_000;
  writeTask(paths, "03-codex-review.md", taskText("Check these findings.", { model: "default", effort: "high", "context-from": "gemini-docs" }));
  await scans(engine, host, 2);

  const restart = host.spawned.at(-1);
  assert.equal(restart.resumeSessionId, workerPane(host, "Codex · review").providerSessionId);
  const order = [
    path.join(paths.tasksDir, "01-gemini-docs.md"),
    path.join(paths.repliesDir, "01-gemini-docs.md"),
    path.join(paths.tasksDir, "03-codex-review.md"),
  ].map((file) => restart.task.indexOf(file));
  assert.ok(order.every((index) => index >= 0), restart.task);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "the context first, then the task");
});

test("a later task for a worker whose pane is gone opens a successor that reads the earlier work", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  writeReply(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  const first = workerPane(host, "Codex · review");
  // Its agent ended, or the user closed the pane.
  host.panes = host.panes.filter((pane) => pane.id !== first.id);
  await engine.paneExited(first.id);
  host.clock += 30_000;
  writeTask(paths, "02-codex-review.md", taskText("Now fix what you found."));
  await scans(engine, host, 2);

  assert.equal(host.spawned.length, 2);
  const successor = host.spawned[1];
  assert.equal(successor.resumeSessionId, null);
  const order = [
    path.join(paths.tasksDir, "01-codex-review.md"),
    path.join(paths.repliesDir, "01-codex-review.md"),
    path.join(paths.tasksDir, "02-codex-review.md"),
  ].map((file) => successor.task.indexOf(file));
  assert.ok(order.every((index) => index >= 0), successor.task);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "earlier work first, then the task");
});

test("a changed setting waits for a missing conversation id and resumes the same session when known", async () => {
  const { engine, host, paths } = await setup();
  host.sessionIds = false;
  writeTask(paths, "01-gemini-docs.md", taskText(PROMPT, { model: "gemini-4-carbon-low", effort: "low" }));
  await scans(engine, host, 2);
  writeReply(paths, "01-gemini-docs.md");
  await scans(engine, host, 2);
  const first = workerPane(host, "Gemini · docs");
  host.clock += 30_000;
  writeTask(paths, "02-gemini-docs.md", taskText("Now the API section.", { model: "gemini-4-neon-high", effort: "high" }));
  await scans(engine, host, 2);

  assert.deepEqual(host.closed, []);
  assert.equal(host.spawned.length, 1, "the current session is reserved");
  first.providerSessionId = "late-session";
  await scans(engine, host, 2);
  assert.deepEqual(host.closed, [first.id]);
  const successor = host.spawned[1];
  assert.equal(successor.resumeSessionId, "late-session");
  assert.equal(successor.sessionLabel, "gemini-4-neon-high · high");
  assert.ok(successor.task.includes(path.join(paths.tasksDir, "02-gemini-docs.md")));
  assert.ok(successor.task.includes(path.join(paths.repliesDir, "02-gemini-docs.md")));
});

test("fresh: true replaces a running worker; the successor reads the earlier tasks and replies in order", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  writeReply(paths, "01-codex-review.md");
  host.clock += 30_000;
  writeTask(paths, "02-codex-review.md");
  await scans(engine, host, 3);
  writeReply(paths, "02-codex-review.md");
  await scans(engine, host, 2);
  const first = workerPane(host, "Codex · review");
  writeTask(paths, "03-codex-review.md", taskText("Start over from the replies.", { model: "default", effort: "medium", fresh: "true" }));
  await scans(engine, host, 2);

  assert.deepEqual(host.closed, [first.id]);
  const successor = host.spawned.at(-1);
  assert.equal(successor.resumeSessionId, null, "a fresh conversation");
  const files = [
    path.join(paths.tasksDir, "01-codex-review.md"), path.join(paths.repliesDir, "01-codex-review.md"),
    path.join(paths.tasksDir, "02-codex-review.md"), path.join(paths.repliesDir, "02-codex-review.md"),
    path.join(paths.tasksDir, "03-codex-review.md"),
  ].map((file) => successor.task.indexOf(file));
  assert.ok(files.every((index) => index >= 0), successor.task);
  assert.deepEqual([...files].sort((a, b) => a - b), files);
  await engine.paneExited(first.id);
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 2, "only the two real replies were announced");
});

test("context-from lists another worker's files first, so another agent can take over", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  writeReply(paths, "01-codex-review.md");
  writeTask(paths, "02-claude-fix.md", taskText("Fix what the review found.", { model: "opus", effort: "high", "context-from": "codex-review" }));
  writeTask(paths, "03-gemini-docs.md", taskText(PROMPT, { model: "default", effort: "low", "context-from": "codex-nobody" }));
  await scans(engine, host, 4);

  const claude = host.spawned.find((spawn) => spawn.kind === "claude");
  const files = [
    path.join(paths.tasksDir, "01-codex-review.md"), path.join(paths.repliesDir, "01-codex-review.md"),
    path.join(paths.tasksDir, "02-claude-fix.md"),
  ].map((file) => claude.task.indexOf(file));
  assert.ok(files.every((index) => index >= 0), claude.task);
  assert.deepEqual([...files].sort((a, b) => a - b), files);
  assert.equal(host.spawned.some((spawn) => spawn.kind === "gemini"), false);
  assert.match(fs.readFileSync(path.join(paths.repliesDir, "03-gemini-docs.md"), "utf8"), /codex-nobody/);
});

test("stop: true closes the worker, confirms it in the reply and frees its slot", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  const worker = workerPane(host, "Codex · review");
  writeTask(paths, "02-codex-review.md", "stop: true\n");
  writeTask(paths, "03-gemini-docs.md", "stop: true\n");
  await scans(engine, host, 2);

  assert.deepEqual(host.closed, [worker.id]);
  await engine.paneExited(worker.id);
  assert.equal(fs.existsSync(path.join(paths.repliesDir, "01-codex-review.md")), false, "no reply for the dropped task");
  assert.match(fs.readFileSync(path.join(paths.repliesDir, "02-codex-review.md"), "utf8"), /closed/);
  assert.match(fs.readFileSync(path.join(paths.repliesDir, "03-gemini-docs.md"), "utf8"), /not running/);
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 2, "both stop replies are announced");
  assert.equal(readState(paths).tasks["02-codex-review.md"].state, "stopped");
});

for (const [orchestratorKind, others] of [["codex", ["claude", "gemini"]], ["claude", ["codex", "gemini"]], ["gemini", ["codex", "claude"]]]) {
  test(`a ${orchestratorKind} orchestrator calls ${others.join(" and ")}`, async () => {
    const workspace = newWorkspace();
    const { engine, host, paths } = await setup({ workspace, host: fakeHost(workspace, {}, orchestratorKind) });
    writeTask(paths, `01-${others[0]}-review.md`);
    writeTask(paths, `02-${others[1]}-tests.md`);
    await scans(engine, host, 3);
    assert.deepEqual(host.spawned.map((spawn) => spawn.kind), others);
    assert.ok(host.spawned[0].task.includes(`the ${TITLES[orchestratorKind]} pane "${TITLES[orchestratorKind]}"`));
    const readme = fs.readFileSync(paths.readmePath, "utf8");
    assert.ok(readme.includes(`You can call ${others[0]} and ${others[1]}, and also ${orchestratorKind} (your own kind).`), readme);
    const choiceOrder = [...others, orchestratorKind].map((kind) => readme.indexOf(`\n- ${kind}: `));
    assert.ok(choiceOrder.every((index) => index >= 0), readme);
    assert.deepEqual([...choiceOrder].sort((a, b) => a - b), choiceOrder, "what each agent can run: the other two first");
  });
}

test("the README lists what each installed agent can run, Gemini's models included", async () => {
  const { paths } = await setup();
  const readme = fs.readFileSync(paths.readmePath, "utf8");
  assert.match(readme, /`gemini-4-neon-high` \(Gemini 4 Neon \(High\)\)/);
  assert.match(readme, /`gemini-4-carbon-low` \(Gemini 4 Carbon \(Low\)\)/);
  assert.match(readme, /`fable`, `opus`, `sonnet`/);
  assert.ok(readme.split("\n").length <= 66, `README has ${readme.split("\n").length} lines`);

  const workspace = newWorkspace();
  const host = fakeHost(workspace);
  host.geminiModels = new Error("agy timed out");
  const failed = await setup({ workspace, host });
  const withoutList = fs.readFileSync(failed.paths.readmePath, "utf8");
  assert.doesNotMatch(withoutList, /gemini-4-neon-high/);
  assert.match(withoutList, /- gemini: /);
});

test("a worker whose pane stays still for five minutes is reported once, and again only after it moved", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  const worker = workerPane(host, "Codex · review");
  worker.lastOutputAt = host.clock;

  await scans(engine, host, 1, ORCHESTRATOR_STALL_MS - 5_000);
  assert.deepEqual(messagesTo(host, "orch-1"), [], "not before the five minutes are over");
  await scans(engine, host, 1, 5_000);
  let notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("Codex · review"), notices[0].text);
  assert.ok(notices[0].text.includes("01-codex-review.md"), notices[0].text);
  assert.match(notices[0].text, /nothing has moved in its pane for 5 minutes/);
  assert.match(notices[0].text, /only the user can answer/);
  assert.match(notices[0].text, /do not stop or replace it on your own/);
  assert.doesNotMatch(notices[0].text, /fresh: true|stop: true/, "the notice does not teach how to close a worker that may be working");
  assert.match(fs.readFileSync(paths.statusPath, "utf8"), /01-codex-review\.md \| Codex · review \| working; nothing moves in its pane/);
  assert.equal(messagesTo(host, worker.id).length, 0, "the worker itself is not written to");

  await scans(engine, host, 3, ORCHESTRATOR_STALL_MS);
  assert.equal(messagesTo(host, "orch-1").length, 1, "one notice for one silence");

  // It moves again: the status forgets the silence, and a new one is reported.
  worker.lastOutputAt = host.clock;
  await scans(engine, host, 1);
  assert.doesNotMatch(fs.readFileSync(paths.statusPath, "utf8"), /nothing moves/);
  await scans(engine, host, 1, ORCHESTRATOR_STALL_MS);
  notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 2);
  assert.match(notices[1].text, /nothing has moved in its pane for 5 minutes/);

  writeReply(paths, "01-codex-review.md");
  await scans(engine, host, 2);
  assert.equal(messagesTo(host, "orch-1").length, 3);
  assert.match(messagesTo(host, "orch-1")[2].text, /is ready/);
  await scans(engine, host, 2, ORCHESTRATOR_STALL_MS);
  assert.equal(messagesTo(host, "orch-1").length, 3, "an answered task is no longer watched");
});

test("a worker that keeps moving is told about once, when its task has taken an hour", async () => {
  const { engine, host, paths } = await setup();
  writeTask(paths, "01-codex-review.md");
  await scans(engine, host);
  const worker = workerPane(host, "Codex · review");
  const step = 9 * 60_000;
  const busyPass = async () => {
    host.clock += step;
    worker.lastOutputAt = host.clock - 1_000;
    await engine.scan();
  };

  for (let pass = 0; pass < Math.floor(ORCHESTRATOR_LONG_TASK_MS / step); pass += 1) await busyPass();
  assert.deepEqual(messagesTo(host, "orch-1"), [], "a pane that moves is not reported as still");
  await busyPass();
  const notices = messagesTo(host, "orch-1");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("Codex · review"), notices[0].text);
  assert.ok(notices[0].text.includes("01-codex-review.md"), notices[0].text);
  assert.match(notices[0].text, /for 60 minutes without replying/);
  assert.match(notices[0].text, /still moving/);
  assert.match(notices[0].text, /do not stop or replace it on your own/);

  for (let pass = 0; pass < 10; pass += 1) await busyPass();
  assert.equal(messagesTo(host, "orch-1").length, 1, "said once");
});

test("the time ATHENA was closed does not count as a still pane or a long task", async () => {
  const workspace = newWorkspace();
  const first = await setup({ workspace });
  writeTask(first.paths, "01-codex-review.md");
  await scans(first.engine, first.host, 2);

  const host = fakeHost(workspace);
  host.orchestrator.id = "orch-2";
  host.clock = START + 3 * ORCHESTRATOR_LONG_TASK_MS;
  host.panes.push({ id: "worker-41", workerOf: MAILBOX_ID, restoredFrom: "worker-1", kind: "codex", title: "Codex · review", workspace, createdAt: new Date(host.clock).toISOString() });
  const second = await setup({ workspace, host, restored: true, keepMessages: true });
  await scans(second.engine, host, 2);
  assert.deepEqual(messagesTo(host, "orch-2"), []);

  await scans(second.engine, host, 1, ORCHESTRATOR_STALL_MS);
  const notices = messagesTo(host, "orch-2");
  assert.equal(notices.length, 1, "five still minutes after it reopened are reported");
  assert.match(notices[0].text, /nothing has moved in its pane for 5 minutes/);

  // The notice is remembered across a restart: the same silence is not reported twice.
  const third = await setup({ workspace, host, restored: true, keepMessages: true });
  assert.ok(third.engine !== second.engine);
  second.engine.shutdown();
  await scans(third.engine, host, 1, ORCHESTRATOR_STALL_MS);
  assert.equal(messagesTo(host, "orch-2").length, 1);
});
