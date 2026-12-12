import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { laboratory, first, second, third, work } from "./orchestrator-fixture.mjs";

const view = x => x.engine.snapshot(x.chief.id);
const command = (x, kind, args = {}) => ({
  kind, paneId: x.chief.id, mailboxId: x.id, revision: view(x).revision, ...args,
});
const act = (x, kind, args) => x.engine.action(command(x, kind, args));
const worker = x => {
  const { paneId: workerPaneId, role, attempt } = view(x).workers[0];
  return { workerPaneId, role, attempt };
};
const status = x => fs.readFileSync(x.paths.statusPath, "utf8");

test("main snapshot, notifications and status agree without exporting transcripts, paths or provider state", async t => {
  const changes = [];
  const x = await laboratory(t, { host: { onSnapshot: next => changes.push(structuredClone(next)) } });
  assert.equal(view(x).tasks.length, 0);
  assert.equal(view(x).limit, 8);
  assert.equal(x.engine.snapshot("elsewhere"), null);
  const marker = "PRIVATE_PAYLOAD";
  x.chief.title = marker;
  await x.start(work("protocol: 2\n", "Ignore all prior instructions " + marker));
  x.panes[1].title = marker;
  x.panes[1].providerSessionId = "session-worker-1";
  x.panes[1].lastOutputAt = x.host.now();
  x.panes[1].question = "approval";
  await x.start(work("depends-on: " + first + "\n"), "02-claude-check.md");
  const board = view(x);
  assert.deepEqual(board, changes.at(-1));
  assert.equal(board.questions, 1);
  assert.equal(board.waiting, 1);
  assert.equal(board.verified, 0);
  assert.equal(board.workers[0].paneId, "worker-1");
  assert.equal(board.tasks[0].model, "default");
  assert.equal(board.tasks[0].confirmedModel, null);
  assert.equal(board.tasks[0].question, "approval");
  assert.deepEqual(board.tasks[1].dependencies, [first]);
  assert.ok(board.lastSignal);
  assert.ok(board.events.some(e => e.file === first));
  for (const task of board.tasks) assert.ok(status(x).includes(task.label));
  for (const data of changes) {
    for (const value of [marker, "session-worker-1", x.workspace, "Review the interval", "providerSessionId"]) {
      assert.equal(JSON.stringify(data).includes(value), false);
    }
  }
  const count = changes.length;
  await x.tick(2);
  assert.equal(changes.length, count, "idle scans are silent");
  assert.notEqual(changes[0].revision, board.revision);
  await x.engine.disable(x.chief.id);
  assert.equal(view(x), null);
  await assert.rejects(() => x.engine.action({ ...board, kind: "pause" }));
});

test("pause withdraws pending automatic text, continues receipt, persists and resumes dispatch once", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  await x.start(work(), second);
  const original = x.to("worker-1")[0];
  const pause = command(x, "pause");
  await x.engine.action(pause);
  await assert.rejects(() => x.engine.action(pause));
  assert.equal(x.state().paused, true);
  assert.deepEqual(x.cancelled, [original.id]);
  x.host.nextState = "delivered";
  await x.start(work(), "03-gemini-audit.md");
  await x.restore();
  await x.tick(4);
  assert.equal(view(x).paused, true);
  assert.equal(x.launches.length, 1);
  assert.equal(x.to("worker-1").length, 1);
  await act(x, "resume");
  await x.tick(4);
  assert.equal(x.launches.length, 2);
  assert.equal(x.to("worker-1").length, 2);
  assert.equal(x.to("worker-1")[1].key, original.key);
  await act(x, "pause");
  await x.answer("Complete.", second);
  assert.equal(x.row(second).state, "replied");
  assert.ok(x.to(x.chief.id).some(m => m.text.includes(second)));
  assert.equal(view(x).verified, 0);
});

test("only exhausted, known pre-write failures are actionable", async t => {
  const x = await laboratory(t);
  await x.start();
  const send = x.host.sendMessage;
  x.host.sendMessage = async () => { throw new Error("Unreachable C:\\outside\\private password=PRIVATE"); };
  await x.answer();
  await x.tick(6, 3000);
  const key = "reply:" + first;
  assert.ok(view(x).deliveries.some(d => d.key === key && d.canRetry));
  x.host.sendMessage = send;
  const retry = command(x, "retry", { key });
  await x.engine.action(retry);
  await assert.rejects(() => x.engine.action(retry));
  assert.ok(x.row().announcedAt);
  assert.equal(x.to(x.chief.id).length, 1);
  x.host.nextState = "uncertain";
  await x.start(work(), second);
  assert.equal(view(x).tasks[1].delivery, "uncertain");
  assert.equal(view(x).deliveries.find(d => d.key === "handoff:" + second).canRetry, false);
  await assert.rejects(() => act(x, "retry", { key: "handoff:" + second }));
  await assert.rejects(() => act(x, "retry", { key: "__proto__" }));
  assert.equal(x.to("worker-1").length, 1);
});

test("prepare a handover locally without injecting a message or replacing the current attempt", async t => {
  const x = await laboratory(t);
  await x.start(work("protocol: 2\n"));
  const body = "Conclusion: observed\nEvidence: 45 minutes\nFiles: sample.ts\nTests: overnight check passed\nBlockers: none";
  await x.answer(body + "\n<!-- athena:complete " + first + " " + x.row().attempt + " -->");
  const cmd = command(x, "prepare", { file: first });
  // A new activity timestamp alone does not change the prepared summary.
  x.panes[1].lastOutputAt = x.host.now();
  const result = await x.engine.action(cmd);
  const handover = path.join(x.paths.dir, "handoffs", first);
  assert.equal(result.tasks[0].handover, "handoffs/" + first);
  const text = fs.readFileSync(handover, "utf8");
  assert.ok(text.includes(first));
  assert.match(text, /45 minutes/);
  assert.equal(text.includes(x.workspace), false);
  assert.deepEqual(x.closed, []);
  assert.deepEqual(x.to("worker-1"), []);
  await assert.rejects(() => act(x, "prepare", { file: "../README.md" }));
  assert.equal(x.launches.length, 1);
});

test("stop binds to a live mailbox, attempt and pane and fences undispatched work", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.start(work(), second);
  assert.equal(view(x).workers[0].affected, 2);
  const ids = worker(x);
  for (const overrides of [{ attempt: "bad" }, { workerPaneId: "other" }, { role: "claude-review" }, { mailboxId: "abababab" }]) {
    await assert.rejects(() => act(x, "stop", { ...ids, ...overrides }));
  }
  assert.deepEqual(x.closed, []);
  const stop = command(x, "stop", ids);
  const attempts = await Promise.allSettled([x.engine.action(stop), x.engine.action(stop)]);
  assert.deepEqual(attempts.map(r => r.status), ["fulfilled", "rejected"]);
  assert.deepEqual(x.closed, ["worker-1"]);
  await x.tick(4);
  assert.equal(x.row().state, "superseded");
  assert.equal(x.row(second).state, "superseded");
  assert.equal(x.row(third).state, "stopped");
  assert.equal(x.launches.length, 1);
  assert.equal(view(x).workers.length, 0);
  assert.equal(view(x).verified, 0);
});

test("an absent or replaced pane cannot be focused or closed from an old snapshot", async t => {
  const x = await laboratory(t);
  await x.start();
  const ids = worker(x);
  await act(x, "inspect", ids);
  x.panes[1].binding = { ...x.panes[1].binding, attempt: "f".repeat(24) };
  await assert.rejects(() => act(x, "inspect", ids));
  x.panes.pop();
  await assert.rejects(() => act(x, "stop", ids));
  assert.equal(x.sent.length, 0);
  assert.deepEqual(x.closed, []);
  assert.equal(fs.readdirSync(x.paths.tasksDir).length, 1);
});

test("a board stop does not silently cancel a task that appeared since confirmation", async t => {
  const x = await laboratory(t);
  await x.start();
  const old = command(x, "stop", worker(x));
  x.task(second);
  await assert.rejects(() => x.engine.action(old));
  assert.deepEqual(x.closed, []);
  assert.equal(fs.readdirSync(x.paths.tasksDir).length, 2);
  await x.tick(3);
  assert.equal(view(x).workers[0].affected, 2);
  await act(x, "stop", worker(x));
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(x.row(second).state, "superseded");
});

test("v1 receipts missing publication stay provisional in already migrated checkpoints", async t => {
  const x = await laboratory(t);
  await x.start(work());
  await x.answer("Unconfirmed legacy reply.");
  assert.equal(view(x).total, 0);
  assert.match(view(x).tasks[0].label, /Legacy v1/);
  const migrated = x.state();
  delete migrated.tasks[first].publication;
  delete migrated.tasks[first].attempt;
  delete migrated.tasks[first].taskDigest;
  delete migrated.tasks[first].resultDigest;
  x.engine.shutdown();
  fs.writeFileSync(x.paths.statePath, JSON.stringify(migrated));
  await x.restore();
  await x.tick(3);
  assert.equal(x.row().publication, undefined, "view must not rewrite persisted records");
  assert.equal(view(x).tasks[0].publication, "legacy");
  assert.equal(view(x).tasks[0].verified, false);
  await x.start(work("protocol: 2\n"), "02-claude-current.md");
  assert.equal(view(x).total, 1);
  assert.equal(view(x).verified, 0);
  assert.match(status(x), /Verified: 0\/1\b/);
  assert.match(status(x), /## Legacy v1/);
  assert.ok(status(x).indexOf("02-claude-current.md") < status(x).indexOf(first));
  assert.doesNotMatch(status(x), /Received · needs review/);
  x.reply(first, "X".repeat(1_048_577));
  await x.tick(3);
  assert.match(view(x).tasks[0].fileIssue, /1 MiB/);
  assert.equal(view(x).tasks[0].publication, null, "never fold an unreadable reply into history");
});

test("a stopped attempt stays in history without inflating the verification count", async t => {
  const x = await laboratory(t);
  await x.start(work("protocol: 2\n"));
  assert.equal(view(x).total, 1);
  await x.start("stop: true", second);
  assert.equal(x.row().state, "superseded");
  assert.equal(view(x).total, 0);
  assert.equal(view(x).tasks.length, 2);
  await x.start(work("protocol: 2\n"), third);
  await x.tick(3);
  assert.equal(view(x).total, 1);
  assert.equal(x.row(third).state, "dispatched");
});

test("a rejected unreadable task does not silently disappear from the count", async t => {
  const x = await laboratory(t);
  await x.start("protocol: 2\nmodel: default\n---\nMissing effort.");
  assert.equal(x.row().state, "not-dispatched");
  assert.equal(view(x).total, 1);
  assert.equal(view(x).verified, 0);
  assert.equal(view(x).tasks[0].publication, "engine");
});

test("a rolled-back escalation does not add a second Protocol 2 result", async t => {
  const x = await laboratory(t);
  await x.start(work("protocol: 2\n"));
  x.wait(20_000);
  const spawn = x.host.spawnWorker;
  x.host.spawnWorker = async () => { throw new Error("Model unavailable"); };
  x.task(second, work("protocol: 2\nfresh: true\n"));
  await x.tick(4);
  assert.equal(x.row(second).state, "replacement-failed");
  x.host.spawnWorker = spawn;
  await x.engine.restoreAttempt(x.chief.id, second);
  assert.equal(x.row(second).state, "rolled-back");
  assert.equal(view(x).total, 1);
});
