import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { laboratory, first, second, third, work } from "./orchestrator-fixture.mjs";
import { TerminalAttentionTracker } from "../dist-electron/terminal-attention.js";

test("approval is distinct from a finished turn, holds later orders, and lets other roles work", async t => {
  const x = await laboratory(t);
  await x.start();
  x.engine.noteAttention({ id: "worker-1", reason: "approval" });
  x.wait(20_000);
  x.task(second);
  x.task("03-claude-check.md");
  await x.tick(5);
  assert.equal(x.row().attention, "approval");
  assert.equal(x.to("worker-1").length, 0);
  assert.equal(x.launches.length, 2);
  assert.equal(x.to(x.chief.id).length, 1);
  x.panes[1].question = null;
  await x.tick();
  assert.equal(x.to("worker-1").length, 0, "still owes a result");
  await x.answer();
  await x.tick();
  assert.equal(x.to("worker-1").length, 1);
});

test("even after a turn ends, follow-ups are handed off in order one active task per role", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.task(second);
  x.task(third);
  await x.tick();
  x.engine.noteAttention({ id: "worker-1", reason: "turn-complete" });
  await x.tick(6);
  assert.equal(x.to("worker-1").length, 1);
  assert.equal(x.row(second).attention, "turn-complete");
  x.reply(second);
  await x.tick(3);
  assert.deepEqual(x.to("worker-1").map(m => [m.text.includes(second), m.text.includes(third)]), [[true, false], [false, true]]);
});

test("queueing a notice is not writing it; a known pre-write failure is retried once in the same session", async t => {
  const x = await laboratory(t);
  await x.start();
  x.host.nextState = "pending";
  await x.answer();
  assert.equal(x.row().announcedAt, null);
  const [notice] = x.to(x.chief.id);
  x.states.set(notice.id, "failed");
  x.host.nextState = "delivered";
  await x.tick(45);
  const messages = x.to(x.chief.id);
  assert.equal(messages.length, 2);
  assert.ok(messages[0].key && messages[0].key === messages[1].key);
  assert.ok(x.row().announcedAt);
  assert.equal(x.row().announceMessageId, messages[1].id);
});

test("a failed queued follow-up can retry but writing and uncertain cannot duplicate work", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  x.task(second);
  await x.tick();
  const [msg] = x.to("worker-1");
  x.states.set(msg.id, "failed");
  x.host.nextState = "writing";
  await x.tick(12);
  assert.equal(x.to("worker-1").length, 2);
  const retry = x.to("worker-1")[1];
  assert.ok(retry.key && retry.key === msg.key);
  assert.equal(x.state().deliveries["handoff:" + second].stage, "writing");
  x.states.set(retry.id, "uncertain");
  x.task(third);
  await x.tick(45);
  await x.restore();
  await x.tick(8);
  assert.equal(x.state().deliveries["handoff:" + second].stage, "uncertain");
  assert.equal(x.to("worker-1").length, 2);
  assert.equal(x.row(third), undefined);
});

test("a lost question notice is retried while the question is open and stops once written", async t => {
  const x = await laboratory(t);
  await x.start();
  const send = x.host.sendMessage;
  x.host.sendMessage = async () => { throw new Error("Offline"); };
  x.engine.noteAttention({ id: "worker-1", reason: "trust" });
  await x.tick(1);
  x.host.sendMessage = send;
  await x.tick(12);
  assert.equal(x.to(x.chief.id).length, 1);
  assert.equal(x.to("worker-1").length, 0);
  assert.ok(x.row().noReplyNoticeAt);
});

test("activation retries are bounded, visible and explicitly repairable", async t => {
  const x = await laboratory(t);
  await x.engine.disable(x.chief.id);
  const send = x.host.sendMessage;
  let attempts = 0;
  x.host.sendMessage = async () => { attempts++; throw new Error("Offline"); };
  await x.engine.enable(x.chief, x.id);
  await x.tick(60);
  assert.equal(attempts, 3);
  assert.equal(x.state().deliveries.activation.stage, "failed");
  assert.match(fs.readFileSync(x.paths.statusPath, "utf8"), /instructions.*failed/i);
  x.host.sendMessage = send;
  await x.engine.repairDelivery(x.chief.id, "activation");
  await x.tick(6);
  assert.equal(x.state().deliveries.activation.stage, "written");
  assert.equal(x.to(x.chief.id).length, 2, "one deactivation and one repaired activation");
});

test("a slow model query does not hold another mailbox's scan", async t => {
  const x = await laboratory(t);
  const other = x.pane("other", "claude", "Second");
  x.panes.push(other);
  const { promise, resolve } = Promise.withResolvers();
  const started = Promise.withResolvers();
  x.host.listAgentModels = async () => { started.resolve(); await promise; return null; };
  const enabled = x.engine.enable(other, "01020304");
  await started.promise;
  x.task();
  let timeout;
  try {
    await Promise.race([x.tick(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Blocked by unrelated mailbox")), 1000);
    })]);
    assert.equal(x.launches.length, 1);
  } finally { clearTimeout(timeout); resolve(); await enabled; }
});

test("the PTY transport checks an unconfirmed prompt between paste and Enter, never pastes twice", async () => {
  const { writeAgentEnvelope } = await import("../dist-electron/agent-message-transport.js");
  for (const kind of ["codex", "claude", "gemini"]) {
    const tracker = new TerminalAttentionTracker(undefined, { now: () => 1 });
    tracker.register("pane", { agent: true });
    tracker.observe("pane", "Working");
    const writes = [];
    const result = await writeAgentEnvelope(kind, "check only", "win32", {
      current: () => true, asking: () => tracker.holdsAutomaticInput("pane"),
      write: async data => { writes.push(data); },
      delay: async () => { tracker.observe("pane", " Yes, I trust this folder"); },
    });
    assert.equal(result, "uncertain");
    assert.equal(writes.length, 1);
    assert.ok(writes[0].includes("check only"));
    assert.ok(!writes[0].includes("\r"));
    assert.equal(await writeAgentEnvelope(kind, "later", "win32", {
      current: () => true, asking: () => tracker.holdsAutomaticInput("pane"),
      write: async data => { writes.push(data); }, delay: async () => {},
    }), "queued");
    assert.equal(writes.length, 1);
    tracker.clear("pane");
  }
});

test("the same PTY must still own the destination at each write", async () => {
  const { writeAgentEnvelope } = await import("../dist-electron/agent-message-transport.js");
  for (const removeBeforePaste of [true, false]) {
    const writes = [];
    let current = !removeBeforePaste;
    const result = await writeAgentEnvelope("codex", "one", "win32", {
      current: () => current, asking: () => false,
      write: async data => { writes.push(data); }, delay: async () => { current = false; },
    });
    assert.equal(result, removeBeforePaste ? "failed" : "uncertain");
    assert.equal(writes.length, removeBeforePaste ? 0 : 1);
  }
});

test("one stalled sender cannot prevent another mailbox from dispatching", async t => {
  const x = await laboratory(t);
  const other = x.pane("other", "claude", "Second");
  x.panes.push(other);
  await x.engine.enable(other, "01020304");
  const { orchestratorMailboxPaths } = await import("../dist-electron/orchestrator.js");
  const path = await import("node:path");
  const target = orchestratorMailboxPaths(x.workspace, "01020304");
  await x.start();
  x.reply();
  await x.tick(1);
  const send = x.host.sendMessage;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  x.host.sendMessage = async (...args) => {
    if (args[0] === x.chief.id) { started.resolve(); await gate.promise; }
    return send(...args);
  };
  const round = x.tick(1);
  try {
    await started.promise;
    fs.writeFileSync(path.join(target.tasksDir, "01-claude-check.md"), "model: default\neffort: low\n---\nCheck it.");
    await x.tick(4);
    assert.equal(x.launches.length, 2);
    assert.ok(x.launches[1].repliesPath.includes("01020304"));
  } finally { gate.resolve(); await round; }
});

test("questions detected before the first byte leave all submissions untouched", async () => {
  const { writeAgentEnvelope } = await import("../dist-electron/agent-message-transport.js");
  const writes = [];
  assert.equal(await writeAgentEnvelope("gemini", "check", "win32", {
    current: () => true, asking: () => true, write: async data => { writes.push(data); }, delay: async () => {},
  }), "queued");
  assert.deepEqual(writes, []);
});

test("a question during a long Windows paste holds every remaining chunk and Enter", async () => {
  const { writeAgentEnvelope } = await import("../dist-electron/agent-message-transport.js");
  const { PTY_WRITE_CHUNK_SIZE } = await import("../dist-electron/pty-write.js");
  const output = [];
  let asking = false;
  const result = await writeAgentEnvelope("codex", "A".repeat(2000) + "NEVER_SENT", "win32", {
    current: () => true, asking: () => asking, write: async data => { output.push(data); asking = true; },
    delay: async () => {},
  });
  assert.equal(result, "uncertain");
  assert.equal(output.length, 1);
  assert.ok(output[0].length <= PTY_WRITE_CHUNK_SIZE);
  assert.ok(!output[0].includes("NEVER_SENT"));
});

test("dictation and automatic envelopes reserve a pane exclusively through the final Enter", async () => {
  const { PaneInputGate } = await import("../dist-electron/agent-message-transport.js");
  const { terminalInputWritesForKind } = await import("../dist-electron/input-sequencing.js");
  for (const dictateFirst of [true, false]) {
    const gate = new PaneInputGate();
    const writes = [];
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    const transport = {
      current: () => true, asking: () => false,
      write: async data => { writes.push(data); }, delay: () => { started.resolve(); return release.promise; },
    };
    const envelope = () => gate.send("codex", "automatic", "win32", transport);
    const dictate = () => gate.dictate(terminalInputWritesForKind("codex", "dictation", "win32"), transport);
    const first = dictateFirst ? dictate() : envelope();
    await started.promise;
    assert.equal(gate.hold, "busy");
    assert.equal(await (dictateFirst ? envelope() : dictate()), dictateFirst ? "queued" : "busy");
    assert.equal(writes.length, 1);
    gate.externalInput(true);
    release.resolve();
    assert.equal(await first, dictateFirst ? "failed-after-paste" : "uncertain");
    assert.equal(writes.length, 1);
    assert.equal(gate.hold, "awaiting-user");
    gate.externalInput(false);
    assert.equal(gate.hold, "awaiting-user");
    gate.externalInput(true);
    assert.equal(gate.hold, null);
    assert.equal(await envelope(), "written");
    assert.equal(writes.filter(data => data === "\r").length, 1);
  }
});

test("a question supersedes a turn notice, even when a partial file exists", async t => {
  const x = await laboratory(t);
  await x.start(work("protocol: 2\n"));
  x.engine.noteAttention({ id: "worker-1", reason: "turn-complete" });
  await x.tick();
  assert.equal(x.to(x.chief.id).length, 1);
  x.reply(first, "Partial");
  x.panes[1].question = "trust";
  x.engine.noteAttention({ id: "worker-1", reason: "trust" });
  await x.tick(4);
  assert.equal(x.to(x.chief.id).length, 2);
  assert.match(x.to(x.chief.id)[1].text, /user/i);
  assert.equal(x.to("worker-1").length, 0);
});

test("receipt withdraws queued turn and stall notices before the inbox is delivered", async t => {
  const x = await laboratory(t);
  await x.start();
  x.host.nextState = "pending";
  x.engine.noteAttention({ id: "worker-1", reason: "turn-complete" });
  await x.tick(2, 400_000);
  const notices = x.sent.map(m => m.id);
  assert.ok(notices.length);
  x.host.nextState = "delivered";
  await x.answer();
  await x.tick();
  for (const id of notices) assert.ok(x.cancelled.includes(id));
  assert.equal(x.row().state, "replied");
});

test("a coordinator closing during enable leaves no live mailbox or stray activation", async t => {
  const x = await laboratory(t);
  const other = x.pane("disappears", "claude", "Other");
  x.panes.push(other);
  const opened = Promise.withResolvers();
  const gate = Promise.withResolvers();
  x.host.listAgentModels = async () => { opened.resolve(); await gate.promise; return null; };
  const enabled = x.engine.enable(other, "abc01020").catch(() => false);
  await opened.promise;
  x.panes.pop();
  const exit = x.engine.paneExited(other.id);
  gate.resolve();
  await Promise.all([exit, enabled]);
  assert.equal(x.engine.isActive(other.id), false);
  assert.deepEqual(x.to(other.id), []);
});

test("a question during transport does not freeze delivery reconciliation in the queued stage", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  await x.start(work(), second);
  const event = x.to("worker-1")[0];
  const status = () => x.engine.snapshot(x.chief.id);
  assert.equal(status().tasks[1].delivery, "queued");
  x.panes[1].question = "trust";
  x.states.set(event.id, "writing");
  await x.tick(1);
  assert.equal(status().tasks[1].delivery, "writing");
  assert.equal(status().workers[0].canStop, false);
  x.states.set(event.id, "uncertain");
  await x.tick(4);
  assert.equal(status().questions, 1);
  assert.equal(status().tasks[1].delivery, "uncertain");
  assert.equal(x.state().deliveries["handoff:" + second].stage, "uncertain");
  assert.equal(status().workers[0].canStop, false);
  assert.equal(x.to("worker-1").length, 1);
  assert.ok(status().deliveries.every(d => !d.canRetry));
});

test("a later stable task cannot overtake an earlier file still being written for the same role", async t => {
  const x = await laboratory(t);
  const independent = "03-claude-check.md";
  x.task(first, "model: default\n");
  x.task(second);
  x.task(independent);
  await x.tick(1);
  x.task(first, work("", "The earlier task is now complete."));
  await x.tick(1);
  assert.equal(x.row(second), undefined);
  assert.equal(x.row(independent).state, "dispatched");
  await x.tick(3);
  assert.equal(x.row().state, "dispatched");
  assert.equal(x.row(second), undefined);
  await x.answer();
  await x.tick(3);
  assert.equal(x.row(second).workerPaneId, x.row().workerPaneId);
  assert.equal(x.to(x.row().workerPaneId).length, 1);
});

test("an earlier order appearing during a provider check runs before the later one", async t => {
  const x = await laboratory(t);
  const check = x.host.agentInstalled;
  x.host.agentInstalled = async () => {
    x.task(first);
    x.host.agentInstalled = check;
    return true;
  };
  await x.start(work(), second);
  await x.tick(4);
  assert.equal(x.row().state, "dispatched");
  assert.equal(x.row(second), undefined);
  assert.equal(x.launches.length, 1);
  assert.ok(x.launches[0].task.includes(first));
  assert.ok(!x.launches[0].task.includes(second));
});
