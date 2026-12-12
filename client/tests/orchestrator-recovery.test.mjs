import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { laboratory, work, first, second, third } from "./orchestrator-fixture.mjs";

const v2 = (extra = "") => work("protocol: 2\n" + extra);
const body = "Conclusion: Reproduced\nEvidence: Midnight returned a negative duration.\nFiles: none\nTests: interval.test, reproduced -1395\nBlockers: none";
const publish = (x, file = first, result = body) => x.reply(file, result + "\n<!-- athena:complete " + file + " " + x.row(file).attempt + " -->\n");

const large = "PRIVATE_PAYLOAD".padEnd(1_048_577, "x");
const taskView = (x, file) => x.engine.snapshot(x.chief.id).tasks.find(row => row.file === file);
const statusText = x => fs.readFileSync(x.paths.statusPath, "utf8");

test("an oversized task holds dependents but not a stop or independent work, and can be corrected", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  const invalid = "02-claude-check.md";
  const independent = "03-codex-control.md";
  const synthesis = "05-gemini-summary.md";
  x.task(invalid, large);
  x.task(independent, v2());
  x.task(fourth, "stop: true");
  x.task(synthesis, v2("depends-on: " + invalid + "\n"));
  await x.tick(5);
  assert.equal(board(x).recovery, null);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(x.row(fourth).state, "stopped");
  assert.equal(x.row(independent).state, "dispatched");
  assert.match(taskView(x, invalid).label, /task.*1 MiB/i);
  assert.equal(taskView(x, synthesis).state, "waiting");
  assert.ok(statusText(x).includes(taskView(x, invalid).label));
  assert.doesNotMatch(JSON.stringify([board(x), x.sent, x.state(), statusText(x)]), /PRIVATE_PAYLOAD/);
  assert.equal(fs.readFileSync(path.join(x.paths.tasksDir, invalid), "utf8"), large);
  await x.restore();
  await x.tick(4);
  assert.equal(x.launches.length, 2);
  assert.equal(board(x).recovery, null);
  x.task(invalid, v2().padEnd(1_048_576, " "));
  await x.tick(3);
  assert.equal(x.row(invalid).state, "dispatched", "exactly 1 MiB is allowed");
  publish(x, invalid);
  await x.tick(4);
  assert.equal(x.row(synthesis).state, "dispatched");
  assert.equal(x.launches.length, 4);
});

test("a stop during pause fences an oversized task and lets the same role restart at a higher number", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  await x.engine.action({ ...board(x), kind: "pause" });
  x.task(second, large);
  x.task(third, "stop: true");
  x.task(fourth, v2());
  await x.tick(4);
  assert.equal(x.row(third).state, "stopped");
  assert.equal(taskView(x, second).state, "superseded");
  assert.equal(taskView(x, fourth).state, "waiting");
  await x.restore();
  await x.engine.action({ ...board(x), kind: "resume" });
  await x.tick(5);
  assert.equal(x.row(fourth).state, "dispatched");
  assert.equal(x.launches.length, 2);
  assert.ok(!x.launches[1].task.includes(second));
  assert.equal(fs.readFileSync(path.join(x.paths.tasksDir, second), "utf8"), large);
  x.task(second, v2());
  await x.tick(4);
  assert.equal(x.row(second).state, "superseded");
  assert.equal(x.launches.length, 2);
});

test("a reply exceeding the limit during a provider check prevents that launch", async t => {
  const x = await laboratory(t);
  const installed = x.host.agentInstalled;
  x.host.agentInstalled = async () => {
    x.reply(first, large);
    x.host.agentInstalled = installed;
    return true;
  };
  await x.start(v2());
  await x.tick(3);
  assert.equal(x.launches.length, 0);
  assert.equal(board(x).recovery, null);
  assert.match(taskView(x, first).label, /Reply exceeds/);
  x.reply(first, "");
  await x.tick(4);
  assert.equal(x.launches.length, 1);
});

test("a reply growing after the delivery checkpoint holds both follow-ups and receipt notices", async t => {
  for (const receipt of [false, true]) {
    const x = await laboratory(t);
    await x.start();
    if (!receipt) await x.answer();
    const file = receipt ? first : second;
    const target = receipt ? x.chief.id : "worker-1";
    const key = (receipt ? "reply:" : "handoff:") + file;
    let changed = false;
    x.host.onSnapshot = () => {
      if (!changed && x.state().deliveries[key]?.stage === "intent") {
        changed = true;
        x.reply(file, large);
      }
    };
    if (receipt) await x.answer("Valid reply.");
    else await x.start(work(), file);
    assert.ok(changed);
    assert.equal(x.to(target).length, 0, key);
    assert.match(taskView(x, file).label, /Reply exceeds 1 MiB/);
    assert.equal(x.state().deliveries[key].attempts, 0);
    if (receipt) x.reply(file, "Valid reply.");
    else fs.unlinkSync(path.join(x.paths.repliesDir, file));
    await x.tick(5);
    assert.equal(x.to(target).length, 1, key);
    assert.equal(board(x).recovery, null);
  }
});

test("a mailbox path becoming unsafe while saving delivery intent holds the unsent message until repaired", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  const key = "handoff:" + second;
  const unsafe = path.join(x.paths.repliesDir, second);
  let changed = false;
  x.host.onSnapshot = () => {
    if (!changed && x.state().deliveries[key]?.stage === "intent") {
      changed = true;
      fs.mkdirSync(unsafe);
    }
  };
  await x.start(work(), second);
  await x.tick(2);
  assert.ok(board(x).recovery);
  assert.equal(x.to("worker-1").length, 0);
  fs.rmdirSync(unsafe);
  await x.tick(4);
  assert.equal(board(x).recovery, null);
  assert.equal(x.state().deliveries[key].attempts, 1);
  assert.equal(x.to("worker-1").length, 1);
});

test("oversized reply is local through pause, stop, late publication and restart", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  const other = "02-claude-check.md";
  x.reply(first, large);
  await x.tick(3);
  assert.equal(board(x).recovery, null);
  assert.match(taskView(x, first).label, /reply.*1 MiB/i);
  assert.equal(taskView(x, first).verified, false);
  assert.equal(x.to(x.chief.id).length, 0);
  await x.start(v2(), other);
  assert.equal(x.row(other).state, "dispatched");
  await x.engine.action({ ...board(x), kind: "pause" });
  x.task("03-gemini-control.md", v2());
  await x.tick(4);
  assert.equal(board(x).paused, true);
  assert.match(statusText(x), /Dispatch paused/);
  await x.restore();
  await x.tick(4);
  assert.equal(board(x).paused, true);
  assert.equal(x.to("worker-1").length, 0);
  assert.equal(x.launches.length, 2);
  await x.start("stop: true", fourth);
  assert.equal(x.row(fourth).state, "stopped");
  assert.equal(x.row().state, "superseded");
  assert.deepEqual(x.closed, ["worker-1"]);
  await x.engine.action({ ...board(x), kind: "resume" });
  await x.tick(3);
  assert.equal(x.launches.length, 3);
  assert.equal(fs.readFileSync(path.join(x.paths.repliesDir, first), "utf8"), large);
  assert.doesNotMatch(JSON.stringify([board(x), x.sent, x.state(), statusText(x)]), /PRIVATE_PAYLOAD/);
  publish(x);
  await x.tick(4);
  assert.equal(x.row().publication, "late");
  assert.equal(taskView(x, first).verified, false);
});

test("oversized pre-existing replies never become evidence or get overwritten on worker exit", async t => {
  const x = await laboratory(t);
  x.reply(first, large);
  await x.start(v2());
  assert.equal(x.launches.length, 0);
  assert.match(taskView(x, first).label, /reply.*1 MiB/i);
  assert.equal(board(x).recovery, null);
  x.reply(first, "");
  await x.tick(4);
  assert.equal(x.launches.length, 1);
  x.reply(first, large);
  const old = x.panes.pop();
  await x.engine.paneExited(old.id);
  await x.tick(3);
  assert.equal(board(x).recovery, null);
  assert.equal(x.row().state, "worker-exited");
  assert.equal(x.row().publication, "incomplete");
  assert.equal(fs.readFileSync(path.join(x.paths.repliesDir, first), "utf8"), large);
  await x.start(v2(), "02-claude-check.md");
  assert.equal(x.launches.length, 2);
  assert.equal(x.logs.length, 0);
});

test("unsafe file paths and a changed checkpoint actually suspend dispatch, including on later polls", async t => {
  for (const unsafe of ["reply", "task", "review", "state"]) {
    const x = await laboratory(t);
    await x.start(v2());
    const before = fs.readFileSync(x.paths.statePath);
    const unsafePath = unsafe === "reply" ? path.join(x.paths.repliesDir, first)
      : unsafe === "task" ? path.join(x.paths.tasksDir, "03-claude-other.md")
      : path.join(x.paths.dir, "reviews", first + ".json");
    if (unsafe === "state") fs.writeFileSync(x.paths.statePath, "{");
    else fs.mkdirSync(unsafePath);
    const other = "02-claude-check.md";
    await x.tick(1);
    assert.match(board(x).recovery ?? "", /unavailable|recovery/i, unsafe);
    x.task(other, v2());
    x.task(fourth, "stop: true");
    await x.tick(5);
    assert.equal(x.launches.length, 1, unsafe);
    assert.deepEqual(x.closed, []);
    assert.equal(x.sent.length, 0);
    assert.ok(statusText(x).includes(board(x).recovery));
    await assert.rejects(() => x.engine.action({ ...board(x), kind: "resume" }));
    if (unsafe === "state") {
      assert.equal(fs.readFileSync(x.paths.statePath, "utf8"), "{");
      fs.writeFileSync(x.paths.statePath, before);
    } else fs.rmdirSync(unsafePath);
    await x.tick(4);
    assert.equal(board(x).recovery, null);
    assert.match(statusText(x), /Dispatch enabled/);
    assert.equal(x.launches.length, 2);
    assert.deepEqual(x.closed, ["worker-1"]);
  }
});

test("an unsafe entry found on reopen suspends the mailbox until the path is safe again", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  const unsafe = path.join(x.paths.repliesDir, first);
  fs.mkdirSync(unsafe);
  await x.restore();
  x.task("02-gemini-verify.md", v2());
  await x.tick(4, 30_000);
  assert.ok(board(x).recovery);
  assert.equal(x.launches.length, 1);
  assert.equal(x.sent.length, 0);
  fs.rmdirSync(unsafe);
  await x.tick(5);
  assert.equal(board(x).recovery, null);
  assert.equal(x.launches.length, 2);
  assert.equal(x.to("worker-1").length, 1);
});

test("an oversized checkpoint stays intact and suspends the entire mailbox across reopens", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  const size = (32 << 20) + 1;
  fs.truncateSync(x.paths.statePath, size);
  x.task(second, "stop: true");
  x.task("03-gemini-other.md", v2());
  for (let i = 0; i < 2; ++i) {
    await x.restore();
    await x.tick(4, 60_000);
    assert.match(board(x).recovery ?? "", /checkpoint/i);
    assert.ok(statusText(x).includes(board(x).recovery));
    assert.equal(fs.statSync(x.paths.statePath).size, size);
    assert.equal(x.launches.length, 1);
    assert.deepEqual(x.closed, []);
    assert.equal(x.sent.length, 0);
  }
});

test("an empty pre-existing reply cannot claim the task", async t => {
  const x = await laboratory(t);
  x.reply(first, "");
  await x.start();
  assert.equal(x.launches.length, 1);
  assert.equal(x.row().state, "dispatched");
  assert.deepEqual(x.sent, []);
});

test("v2 fragments and mismatched completions are never final, even after long writer pauses", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  assert.equal(x.launches.length, 1);
  const marker = "<!-- athena:complete " + first + " " + x.row().attempt + " -->";
  assert.ok(x.launches[0].task.includes(marker));
  for (const fragment of ["\n", "A paragraph.\n", body, marker, body + "\n" + marker.replace(first, second),
    body + "\n" + marker.replace(x.row().attempt, "0".repeat(24)), body + "\n" + marker + "\nStill writing"]) {
    x.reply(first, fragment);
    await x.tick(18);
    assert.deepEqual(x.to(x.chief.id), []);
    assert.equal(x.row().state, "dispatched");
  }
  publish(x);
  await x.tick(5);
  assert.equal(x.row().state, "replied");
  assert.equal(x.row().publication, "complete");
  assert.equal(x.to(x.chief.id).length, 1);
  assert.ok(!x.row().verifiedAt);
  await x.restore();
  await x.tick(4);
  assert.equal(x.to(x.chief.id).length, 1);
});

test("legacy drafts remain provisional and never count as verification", async t => {
  const x = await laboratory(t);
  await x.start();
  x.reply(first, "Partial line");
  await x.tick();
  assert.equal(x.to(x.chief.id).length, 0);
  x.reply(first, "The complete legacy answer");
  await x.tick(5);
  assert.equal(x.to(x.chief.id).length, 1);
  assert.equal(x.row().publication, "legacy");
  assert.ok(!x.row().verifiedAt);
});

test("a failed backup after a primary write recovers without restarting or relaunching the worker", async t => {
  const x = await laboratory(t);
  const backup = x.paths.statePath + ".bak";
  const spawn = x.host.spawnWorker;
  x.host.spawnWorker = async (...args) => {
    const pane = await spawn(...args);
    // Let the launch intent finish. Interrupt only the subsequent mirror write.
    fs.unlinkSync(backup);
    fs.mkdirSync(backup);
    return pane;
  };
  await x.start();
  assert.ok(board(x).recovery);
  assert.equal(x.row().state, "dispatched");
  fs.rmdirSync(backup);
  await x.tick(3);
  assert.equal(board(x).recovery, null);
  assert.equal(fs.readFileSync(backup, "utf8"), fs.readFileSync(x.paths.statePath, "utf8"));
  assert.equal(x.launches.length, 1);
  assert.equal(x.to("worker-1").length, 0);
});

test("truncate state and reopen twice: preserve damaged bytes, keep ownership and never redispatch", async t => {
  const x = await laboratory(t);
  await x.start();
  const damaged = '{"version":2,"tasks":';
  fs.writeFileSync(x.paths.statePath, damaged);
  await x.restore();
  await x.tick(3, 10_000);
  await x.restore();
  await x.tick(3, 10_000);
  assert.equal(x.launches.length, 1);
  assert.equal(x.to("worker-1").length, 1, "at most one reminder");
  assert.equal(x.row().attempt, x.launches[0].binding.attempt);
  const preserved = fs.readdirSync(x.paths.dir).filter(file => file.startsWith("state.rejected-"));
  assert.equal(preserved.length, 1);
  assert.equal(fs.readFileSync(path.join(x.paths.dir, preserved[0]), "utf8"), damaged);
});

for (const reason of ["version", "owner", "schema", "no-backup"]) {
  test("ambiguous state pauses safely: " + reason, async t => {
    const x = await laboratory(t);
    await x.start();
    const state = x.state();
    if (reason === "version") state.version = 900;
    if (reason === "owner") state.id = "deafbeef";
    if (reason === "schema") state.tasks[first].state = "future-work";
    const raw = reason === "no-backup" ? "{" : JSON.stringify(state);
    fs.rmSync(x.paths.statePath + ".bak", { force: true });
    fs.writeFileSync(x.paths.statePath, raw);
    x.task("02-claude-check.md");
    await x.restore();
    await x.tick(5, 120_000);
    assert.equal(x.launches.length, 1);
    assert.deepEqual(x.sent, []);
    assert.equal(fs.readFileSync(x.paths.statePath, "utf8"), raw);
    assert.match(fs.readFileSync(x.paths.statusPath, "utf8"), /recovery|paused/i);
  });
}

test("launch intent survives crashes on both sides of spawn; matching attempts reconcile exactly once", async t => {
  for (const landed of [false, true]) {
    const x = await laboratory(t);
    const spawn = x.host.spawnWorker;
    let intent;
    x.host.spawnWorker = async (...args) => {
      intent = fs.readFileSync(x.paths.statePath, "utf8");
      return spawn(...args);
    };
    await x.start();
    assert.equal(JSON.parse(intent).tasks[first]?.state, "launch-pending");
    if (!landed) x.panes.pop();
    fs.writeFileSync(x.paths.statePath, intent);
    fs.writeFileSync(x.paths.statePath + ".bak", intent);
    for (let i = 0; i < 2; i++) {
      await x.restore();
      await x.tick(4, 8000);
      assert.equal(x.launches.length, 1);
      assert.equal(x.row().state, landed ? "dispatched" : "launch-pending");
      assert.equal(x.to("worker-1").length, 0);
    }
  }
});

test("an interrupted send without an acknowledgement never replays text on either side of the write", async t => {
  for (const landed of [true, false]) {
    const x = await laboratory(t);
    await x.start();
    await x.answer();
    const send = x.host.sendMessage;
    let intent;
    x.host.sendMessage = async (...args) => {
      intent = fs.readFileSync(x.paths.statePath, "utf8");
      return landed ? send(...args) : null;
    };
    x.task(second);
    await x.tick();
    x.host.sendMessage = send;
    fs.writeFileSync(x.paths.statePath, intent);
    fs.writeFileSync(x.paths.statePath + ".bak", intent);
    for (let i = 0; i < 2; i++) {
      await x.restore();
      await x.tick(6);
      assert.equal(x.state().deliveries["handoff:" + second].stage, "uncertain");
      assert.equal(x.to("worker-1").length, Number(landed));
    }
  }
});

async function withoutConversation(t, options) {
  const x = await laboratory(t, options);
  const spawn = x.host.spawnWorker;
  x.host.spawnWorker = async (...args) => {
    const pane = await spawn(...args);
    pane.providerSessionId = x.panes[1].providerSessionId = null;
    return pane;
  };
  await x.start(v2());
  x.host.spawnWorker = spawn;
  return x;
}

const fourth = "04-codex-review.md";
const fresh = v2("fresh: true\n");
const board = x => x.engine.snapshot(x.chief.id);
const failure = x => board(x).tasks.find(task => task.file === second);
const rejectSpawn = async () => { throw new Error("Rejected before launch"); };

test("a confirmed failed replacement without a conversation needs an explicit stop and survives two reopens", async t => {
  const x = await withoutConversation(t, { engine: { maxWorkers: 1 } });
  const old = x.row().attempt;
  x.wait(20_000);
  const spawn = x.host.spawnWorker;
  x.host.spawnWorker = rejectSpawn;
  x.reply(first, "Partial evidence");
  await x.start(fresh, second);
  x.host.spawnWorker = spawn;
  const replacement = x.row(second);
  assert.equal(replacement.state, "replacement-failed");
  assert.equal(replacement.previous.sessionId, null);
  assert.equal(replacement.previous.attempt, old);
  assert.notEqual(replacement.attempt, old);
  assert.equal(failure(x).canRestore, false);
  assert.equal(failure(x).canAbandon, true);
  assert.match(failure(x).label, /stop: true/);
  assert.doesNotMatch(board(x).tasks[0].label, /working/i);
  assert.equal(board(x).occupied, 1);
  x.task(fourth, v2());
  await x.restore();
  await x.tick(6, 60_000);
  assert.equal(x.row(fourth), undefined);
  assert.equal(x.launches.length, 1);
  await x.start("stop: true", third);
  await x.tick(3);
  assert.equal(x.row(third).state, "stopped");
  assert.equal(x.row().state, "superseded");
  assert.equal(x.row().attempt, old);
  assert.equal(x.row(second).supersededBy, third);
  assert.equal(x.row(second).attempt, replacement.attempt);
  assert.deepEqual(x.row(second).previous, replacement.previous);
  assert.equal(x.row(fourth).state, "dispatched");
  assert.equal(x.launches[1].resumeSessionId, null);
  assert.equal(fs.readFileSync(path.join(x.paths.repliesDir, first), "utf8"), "Partial evidence");
  await x.restore();
  await x.tick(5);
  assert.equal(x.launches.length, 2);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(board(x).recovery, null);
  assert.equal(board(x).occupied, 1);
});

test("a fresh replacement waits through startup and low memory, then saves a late conversation id", async t => {
  const x = await withoutConversation(t);
  await x.start(fresh, second);
  assert.deepEqual(x.closed, []);
  x.wait(20_000);
  x.host.canReplaceWorker = () => false;
  await x.tick(2);
  assert.deepEqual(x.closed, []);
  assert.match(failure(x).label, /memory/i);
  x.host.canReplaceWorker = () => true;
  x.host.agentInstalled = async () => {
    x.panes[1].providerSessionId = "late-session";
    return true;
  };
  x.host.spawnWorker = rejectSpawn;
  await x.tick(2);
  assert.equal(x.row(second).previous.sessionId, "late-session");
  assert.equal(failure(x).canRestore, true);
  assert.equal(failure(x).canAbandon, false);
  await x.start("stop: true", third);
  assert.equal(x.row(third), undefined);
  assert.deepEqual(x.closed, ["worker-1"]);
});

test("unconfirmed replacement exit or launch never frees a role on stop or reopen", async t => {
  const { DeadlineError } = await import("../dist-electron/orchestrator-delivery.js");
  const { UnconfirmedWorkerLaunch } = await import("../dist-electron/orchestrator.js");
  for (const stage of ["close", "launch", "pty-timeout", "pid", "live"]) {
    const x = await withoutConversation(t, { engine: { maxWorkers: 1 } });
    x.wait(20_000);
    const spawn = x.host.spawnWorker;
    if (stage === "close") x.host.closeWorker = async () => { throw new Error("Unconfirmed"); };
    else x.host.spawnWorker = async (...args) => {
      if (stage === "live") {
        await spawn(...args);
        throw new Error("Connection lost after launch");
      }
      if (stage === "pty-timeout") throw new Error("PTY host request timed out: spawn");
      if (stage === "pid") throw new UnconfirmedWorkerLaunch("The process exited before registration");
      throw new DeadlineError("Lost ack");
    };
    await x.start(fresh, second);
    x.host.spawnWorker = spawn;
    if (stage === "live") x.panes[1].binding = { ...x.panes[1].binding, attempt: "a".repeat(24) };
    x.task(third, "stop: true");
    x.task(fourth, v2());
    await x.restore();
    await x.tick(6, 60_000);
    assert.equal(x.row(second).state, stage === "close" ? "close-pending" : "launch-pending", stage);
    assert.equal(x.row(third), undefined);
    assert.equal(x.row(fourth), undefined);
    assert.equal(board(x).occupied, 1);
    assert.equal(x.launches.length, stage === "live" ? 2 : 1);
    assert.equal(x.closed.length, stage === "close" ? 0 : 1);
  }
});

test("a pending restore and a live pane both prevent abandonment of a rejected replacement", async t => {
  const x = await withoutConversation(t);
  const previous = x.panes[1];
  x.wait(20_000);
  x.host.spawnWorker = rejectSpawn;
  await x.start(fresh, second);
  x.host.pendingRestores = () => [previous];
  await x.start("stop: true", third);
  await x.restore();
  await x.tick(4, 60_000);
  assert.equal(x.row(third), undefined);
  assert.equal(failure(x).canAbandon, false);
  x.host.pendingRestores = () => [];
  x.panes.push(previous);
  await x.tick(4);
  assert.equal(x.row(third), undefined);
  assert.equal(failure(x).canAbandon, false);
  x.panes.pop();
  await x.tick(3);
  assert.equal(x.row(third).state, "stopped");
  assert.deepEqual(x.closed, ["worker-1"]);
});

test("a confirmed board stop withdraws queued text and closes the worker in the same action", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  await x.start(work(), second);
  const queued = x.to("worker-1")[0];
  const { paneId: workerPaneId, role, attempt } = board(x).workers[0];
  const view = await x.engine.action({ ...board(x), kind: "stop", workerPaneId, role, attempt });
  assert.deepEqual(x.cancelled, [queued.id]);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(view.occupied, 0);
  assert.equal(x.row(second).state, "superseded");
  assert.equal(x.row(third).state, "stopped");
  await x.restore();
  await x.tick(3);
  assert.equal(x.to("worker-1").length, 1);
});

test("a stop waits if the transport cannot yet retract the queued assignment", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  await x.start(work(), second);
  const queued = x.to("worker-1")[0];
  const cancel = x.host.cancelMessage;
  x.host.cancelMessage = () => false;
  await x.start("stop: true", third);
  await x.tick(2);
  assert.deepEqual(x.closed, []);
  assert.equal(x.states.get(queued.id), "pending");
  assert.equal(board(x).occupied, 1);
  x.host.cancelMessage = cancel;
  await x.tick(2);
  assert.deepEqual(x.cancelled, [queued.id]);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(x.row(third).state, "stopped");
});

test("an uncertain handoff cannot be replaced or stopped through the file protocol", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "uncertain";
  await x.start(work(), second);
  await x.start(fresh, third);
  await x.start("stop: true", fourth);
  await x.restore();
  await x.tick(5, 60_000);
  assert.deepEqual(x.closed, []);
  assert.equal(x.row(second).state, "dispatched");
  assert.equal(x.row(fourth), undefined);
  assert.equal(x.launches.length, 1);
});

test("failed escalation retains the old session and unfinished work for explicit rollback", async t => {
  const x = await laboratory(t);
  await x.start();
  x.wait(20_000);
  const spawn = x.host.spawnWorker;
  x.host.spawnWorker = async () => { throw new Error("Model unavailable"); };
  x.task(second, work().replace("medium", "high"));
  await x.tick(4);
  assert.equal(x.row().state, "dispatched");
  assert.equal(x.row(second).state, "replacement-failed");
  assert.equal(x.row(second).previous.sessionId, "session-worker-1");
  x.task(third);
  await x.restore();
  await x.tick(5, 60_000);
  assert.equal(x.launches.length, 1);
  x.host.spawnWorker = spawn;
  await x.engine.restoreAttempt(x.chief.id, second);
  assert.equal(x.launches.length, 2);
  assert.equal(x.launches[1].resumeSessionId, "session-worker-1");
  assert.equal(x.launches[1].effort, "medium");
  assert.equal(x.launches[1].task, "");
  assert.equal(x.row().workerPaneId, "worker-2");
  assert.equal(x.row().state, "dispatched");
  await x.tick(4);
  assert.equal(x.row(third), undefined);
});

test("a model absent from a real catalogue is refused before closing the original", async t => {
  const x = await laboratory(t, { host: { listAgentModels: async () => ["known\tKnown model"] } });
  await x.start(work(), "01-gemini-audit.md");
  x.wait(30_000);
  const file = "02-gemini-audit.md";
  x.task(file, work().replace("default", "absent"));
  await x.tick();
  assert.deepEqual(x.closed, []);
  assert.equal(x.row(file).state, "not-dispatched");
  assert.equal(x.launches.length, 1);
});

test("depends-on waits for complete evidence and hands over only the named result", async t => {
  const x = await laboratory(t);
  const synthesis = "02-claude-synthesis.md";
  x.task(first, v2());
  x.task(synthesis, v2("depends-on: " + first + "\n"));
  await x.tick(4);
  assert.equal(x.launches.length, 1);
  x.reply(first, body);
  await x.tick(8);
  assert.equal(x.launches.length, 1);
  publish(x);
  await x.tick(4);
  assert.equal(x.launches.length, 2);
  assert.deepEqual(x.row(synthesis).dependencies, [first]);
  assert.ok(x.launches[1].task.includes(path.join(x.paths.repliesDir, first)));
});

test("missing references, cycles and unsuccessful dependencies explain refusal", async t => {
  const x = await laboratory(t);
  const a = "01-claude-check.md", b = "02-gemini-review.md";
  x.task(a, v2("depends-on: " + b + "\n"));
  x.task(b, v2("depends-on: " + a + "\n"));
  x.task(third, v2("depends-on: 00-codex-absent.md\n"));
  x.task("04-codex-other.md", v2("depends-on: ../other.md\n"));
  await x.tick(5);
  assert.equal(x.launches.length, 0);
  assert.match(x.row(a).reason, /cycl/i);
  assert.match(x.row(b).reason, /cycl/i);
  assert.match(x.row(third).reason, /missing|unknown/i);
  assert.equal(x.row("04-codex-other.md").state, "not-dispatched");
});

test("a dependency with a different spelling is refused even on a case-insensitive drive", async t => {
  const x = await laboratory(t);
  await x.start(work("protocol: 2\n"));
  const dependent = "02-claude-check.md";
  await x.start(work("protocol: 2\ndepends-on: " + first.toUpperCase() + "\n"), dependent);
  assert.equal(x.row(dependent)?.state, "not-dispatched");
  assert.match(x.row(dependent).reason, /Missing dependency/);
  assert.equal(x.launches.length, 1);
});

test("a stop, late reply or engine-generated error cannot unlock synthesis", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  x.task(second, "stop: true");
  x.task("03-gemini-ready.md", v2("depends-on: " + first + "\n"));
  await x.tick(3);
  publish(x);
  await x.tick(5);
  assert.equal(x.launches.length, 1);
  assert.equal(x.row().state, "superseded");
  assert.equal(x.row().publication, "late");
  assert.match(x.row("03-gemini-ready.md").reason, /cancel|supersed|stopped/i);
  assert.ok(!x.row().verifiedAt);
});

test("an interrupted publication is retained on exit, never advertised as a worker result", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  x.reply(first, "Partial evidence.");
  await x.tick(4);
  const old = x.panes.pop();
  await x.engine.paneExited(old.id);
  await x.tick(5);
  assert.equal(x.row().state, "worker-exited");
  assert.equal(x.row().publication, "incomplete");
  assert.equal(fs.readFileSync(path.join(x.paths.repliesDir, first), "utf8"), "Partial evidence.");
  assert.equal(x.to(x.chief.id).length, 1);
  assert.match(x.to(x.chief.id)[0].text, /incomplete/i);
  assert.ok(!x.to(x.chief.id)[0].text.includes("is ready"));
  publish(x);
  await x.tick(5);
  assert.equal(x.row().publication, "late");
  assert.equal(x.row().state, "worker-exited");
  assert.ok(!x.row().verifiedAt);
  assert.equal(x.to(x.chief.id).length, 1);
});

test("exit after publishing but before a poll preserves the exact result for review", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  publish(x);
  const old = x.panes.pop();
  await x.engine.paneExited(old.id);
  await x.tick(5);
  assert.equal(x.row().state, "replied");
  assert.equal(x.row().publication, "complete");
  assert.equal(x.to(x.chief.id).length, 1);
});

test("a contradictory conversation never consumes a pending replacement", async t => {
  const x = await laboratory(t);
  await x.start();
  x.wait(20_000);
  const original = x.panes[1].providerSessionId;
  const spawn = x.host.spawnWorker;
  x.host.spawnWorker = async (...args) => {
    const pane = await spawn(...args);
    x.panes[1].providerSessionId = pane.providerSessionId = "unexpected-conversation";
    return pane;
  };
  await x.start(work().replace("medium", "high"), second);
  x.task(third);
  await x.tick(4, 60_000);
  assert.equal(x.row(second).state, "launch-pending");
  assert.equal(x.row().state, "dispatched");
  assert.equal(x.row(second).previous.sessionId, original);
  assert.equal(x.row(third), undefined);
  assert.deepEqual(x.to(x.panes[1].id), []);
  await x.restore();
  await x.tick(3);
  assert.equal(x.row(second).state, "launch-pending");
  x.panes[1].providerSessionId = original;
  await x.tick();
  assert.equal(x.row(second).state, "dispatched");
  assert.equal(x.row().state, "superseded");
  assert.equal(x.launches.length, 2);
});

test("a FIFO dependency loop is reported even though only one file has an explicit edge", async t => {
  const x = await laboratory(t);
  x.task(first, v2("depends-on: " + second + "\n"));
  x.task(second, v2());
  await x.tick(5);
  assert.match(x.row(first)?.reason ?? "", /cycl|order/i);
  assert.ok(x.row(second), "the following task cannot wait forever");
});

test("loss of a workspace never recreates it when a worker exits", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  const hidden = x.workspace + "-disconnected";
  const old = x.panes.pop();
  fs.renameSync(x.workspace, hidden);
  try {
    await x.engine.paneExited(old.id);
    await x.tick();
    assert.equal(fs.existsSync(x.workspace), false);
    assert.match(x.engine.snapshot(x.chief.id).recovery ?? "", /unavailable|offline/i);
  } finally {
    if (fs.existsSync(x.workspace)) {
      // Preserve any unexpectedly recreated directory as test evidence until cleanup.
      const collision = fs.mkdtempSync(path.join(hidden, "unexpected-"));
      fs.renameSync(x.workspace, path.join(collision, "copy"));
    }
    fs.renameSync(hidden, x.workspace);
  }
  await x.tick(4, 60_000);
  assert.equal(x.row().state, "worker-exited");
  assert.equal(x.engine.snapshot(x.chief.id).recovery, null);
  assert.equal(x.launches.length, 1);
});

test("replacing a mailbox directory with a link after activation suspends all dispatch", async t => {
  const x = await laboratory(t);
  const alternate = path.join(x.workspace, "alternate");
  fs.mkdirSync(alternate);
  const original = x.paths.repliesDir + "-real";
  fs.renameSync(x.paths.repliesDir, original);
  fs.symlinkSync(alternate, x.paths.repliesDir, process.platform === "win32" ? "junction" : "dir");
  try {
    await x.start(v2());
    assert.equal(x.launches.length, 0);
    assert.deepEqual(fs.readdirSync(alternate), []);
    assert.ok(x.engine.snapshot(x.chief.id).recovery);
  } finally {
    fs.unlinkSync(x.paths.repliesDir);
    fs.renameSync(original, x.paths.repliesDir);
  }
  await x.tick(4);
  assert.equal(x.launches.length, 1);
});

test("lost launch confirmation reserves a worker slot without reissuing the task", async t => {
  const x = await laboratory(t, { engine: { maxWorkers: 1 } });
  const { DeadlineError } = await import("../dist-electron/orchestrator-delivery.js");
  let launches = 0;
  x.host.spawnWorker = async () => { launches++; throw new DeadlineError("Lost ack"); };
  await x.start(v2());
  await x.start(v2(), "02-claude-check.md");
  assert.equal(launches, 1);
  assert.equal(x.row().state, "launch-pending");
  assert.equal(x.engine.snapshot(x.chief.id).occupied, 1);
});

test("an incomplete replacement preserves the previous conversation for recovery", async t => {
  const x = await laboratory(t);
  await x.start(v2());
  x.wait(20_000);
  x.task(second, v2("fresh: true\n"));
  await x.tick();
  assert.equal(x.launches.length, 2);
  x.reply(second, "Unfinished draft.");
  const old = x.panes.pop();
  await x.engine.paneExited(old.id);
  await x.tick(3);
  assert.equal(x.row(second).state, "replacement-failed");
  assert.equal(x.row().state, "dispatched");
  await x.engine.restoreAttempt(x.chief.id, second);
  assert.equal(x.launches[2].resumeSessionId, "session-worker-1");
  assert.equal(x.launches[2].task, "");
  assert.equal(fs.readFileSync(path.join(x.paths.repliesDir, second), "utf8"), "Unfinished draft.");
});

test("an explicitly different provider model does not supersede pending work or take another task", async t => {
  const x = await laboratory(t);
  await x.start();
  x.wait(20_000);
  const spawn = x.host.spawnWorker;
  x.host.spawnWorker = async (...args) => {
    const pane = await spawn(...args);
    x.panes[1].confirmedModel = pane.confirmedModel = "other-model";
    return pane;
  };
  await x.start(work().replace("default", "chosen-model"), second);
  x.task(third);
  await x.tick(4);
  const snapshot = () => x.engine.snapshot(x.chief.id);
  const task = snapshot().tasks.find(item => item.file === second);
  assert.equal(task.model, "chosen-model");
  assert.equal(task.confirmedModel, "other-model");
  assert.match(task.label, /different|mismatch/i);
  assert.equal(x.row().state, "dispatched");
  assert.equal(x.row(third), undefined);
  assert.deepEqual(x.to(x.panes[1].id), []);
  await x.restore();
  await x.tick(4);
  assert.equal(x.launches.length, 2);
  const old = x.panes.pop();
  await x.engine.paneExited(old.id);
  await x.tick(3);
  assert.equal(x.row(second).state, "replacement-failed");
  assert.ok(snapshot().tasks.some(task => task.file === second && task.canRestore));
  x.host.spawnWorker = spawn;
  await x.engine.restoreAttempt(x.chief.id, second);
  assert.equal(x.launches[2].resumeSessionId, "session-worker-1");
  assert.equal(x.launches[2].task, "");
});

test("a refreshed catalogue can withdraw a model before the old pane is closed", async t => {
  let models = ["one\tOne", "two\tTwo"];
  const x = await laboratory(t, { host: { listAgentModels: async () => models } });
  await x.start(work().replace("default", "one"), "01-gemini-audit.md");
  x.wait(20_000);
  models = ["one\tOne"];
  const file = "02-gemini-audit.md";
  await x.start(work().replace("default", "two"), file);
  assert.deepEqual(x.closed, []);
  assert.equal(x.launches.length, 1);
  assert.equal(x.row(file).state, "not-dispatched");
  assert.match(x.row(file).reason, /catalogue/i);
});

test("a last-minute change to task input cannot ride an earlier provider check", async t => {
  const x = await laboratory(t);
  const check = x.host.agentInstalled;
  x.host.agentInstalled = async () => {
    x.task(first, work("protocol: 2\nedits: ../outside\n"));
    x.host.agentInstalled = check;
    return true;
  };
  await x.start(v2());
  await x.tick(3);
  assert.equal(x.launches.length, 0);
  assert.equal(x.row().state, "not-dispatched");
});

test("memory pressure keeps a first launch and its dependent queued across a restart", async t => {
  const x = await laboratory(t);
  const dependent = "02-claude-check.md";
  x.host.canLaunchWorker = () => false;
  x.task(first, v2());
  x.task(dependent, v2("depends-on: " + first + "\n"));
  await x.tick(8);
  assert.match(taskView(x, first).label, /waiting for memory/i);
  assert.equal(board(x).waiting, 2);
  assert.equal(x.launches.length, 0);
  assert.deepEqual(fs.readdirSync(x.paths.repliesDir), []);
  await x.restore();
  await x.tick(4);
  assert.equal(board(x).waiting, 2);
  assert.equal(x.row(), undefined);
  x.host.canLaunchWorker = () => true;
  await x.tick(4);
  assert.equal(x.launches.length, 1);
  assert.equal(taskView(x, dependent).state, "waiting");
  publish(x);
  await x.tick(5);
  assert.equal(x.launches.length, 2);
  assert.equal(x.row(dependent).state, "dispatched");
});

test("admission changes after preview: a known pre-launch deferral is retryable exactly once", async t => {
  const { WorkerLaunchDeferred } = await import("../dist-electron/orchestrator.js");
  const x = await laboratory(t);
  const spawn = x.host.spawnWorker;
  x.host.canLaunchWorker = () => true;
  x.host.spawnWorker = async () => {
    x.host.canLaunchWorker = () => false;
    throw new WorkerLaunchDeferred("private admission diagnostics");
  };
  await x.start(v2());
  await x.tick(4);
  assert.equal(x.row(), undefined);
  assert.equal(board(x).waiting, 1);
  assert.doesNotMatch(statusText(x), /private admission/);
  assert.deepEqual(fs.readdirSync(x.paths.repliesDir), []);
  x.host.canLaunchWorker = () => true;
  x.host.spawnWorker = spawn;
  await x.tick(5);
  assert.equal(x.launches.length, 1);
  assert.equal(x.row().state, "dispatched");
});

test("a memory-looking message without a pre-launch signal cannot trigger a retry", async t => {
  const x = await laboratory(t);
  let attempts = 0;
  x.host.spawnWorker = async () => {
    attempts++;
    throw new Error("Launch deferred: private provider text");
  };
  await x.start(v2());
  await x.tick(5);
  assert.equal(attempts, 1);
  assert.equal(x.row().state, "not-dispatched");
  assert.doesNotMatch(statusText(x), /private provider/);
});

test("a later stop wins over an assignment waiting for memory", async t => {
  const x = await laboratory(t);
  x.host.canLaunchWorker = () => false;
  await x.start(v2());
  await x.start("stop: true", second);
  x.host.canLaunchWorker = () => true;
  await x.tick(5);
  assert.equal(x.launches.length, 0);
  assert.equal(x.row(second).state, "stopped");
  assert.equal(x.row().state, "superseded");
});

test("two deferred workers survive a paused restore and unlock synthesis only on complete evidence", async t => {
  const { LaunchAdmissionService, HEAVY_LAUNCH_RESERVATION_BYTES } = await import("../dist-electron/launch-admission.js");
  const { MEMORY_CRITICAL_BYTES } = await import("../dist-electron/memory-guard.js");
  const availableBytes = MEMORY_CRITICAL_BYTES + 2 * HEAVY_LAUNCH_RESERVATION_BYTES;
  const gate = new LaunchAdmissionService(() => ({ level: "ok", availableBytes }));
  const reserve = (kind, count = 1) => gate.reserve({ source: "internal", kind, count });
  const held = reserve("codex", 2);
  assert.ok(held.granted);
  const x = await laboratory(t);
  const launch = x.host.spawnWorker;
  x.host.canLaunchWorker = kind => {
    const preview = reserve(kind);
    gate.settle(preview, 0);
    return preview.granted;
  };
  x.host.spawnWorker = async (workspace, request) => {
    const admission = reserve(request.kind);
    assert.ok(admission.granted);
    try { return await launch(workspace, request); }
    finally { gate.release(admission); }
  };
  const check = "02-claude-check.md", summary = "03-gemini-summary.md";
  x.task(first, v2());
  x.task(check, v2());
  x.task(summary, v2("depends-on: " + first + ", " + check + "\n"));
  await x.tick(8);
  assert.equal(board(x).waiting, 3);
  assert.equal(board(x).tasks.filter(task => /Waiting for memory/.test(task.label)).length, 2);
  assert.match(statusText(x), /Waiting for memory/);
  assert.deepEqual(fs.readdirSync(x.paths.repliesDir), []);
  await x.engine.action({ ...board(x), kind: "pause" });
  await x.restore();
  gate.release(held);
  await x.tick(6);
  assert.equal(x.launches.length, 0);
  await x.engine.action({ ...board(x), kind: "resume" });
  await x.tick(8);
  assert.deepEqual(x.launches.map(l => l.binding.role), ["codex-review", "claude-check"]);
  publish(x);
  x.reply(check, body);
  await x.tick(6);
  assert.equal(x.launches.length, 2);
  publish(x, check);
  await x.tick(6);
  assert.deepEqual(x.launches.map(l => l.binding.role), ["codex-review", "claude-check", "gemini-summary"]);
  assert.equal(board(x).verified, 0);
});

test("repeated admission races back off and a new stop still wins", async t => {
  const { WorkerLaunchDeferred } = await import("../dist-electron/orchestrator.js");
  const x = await laboratory(t);
  let attempts = 0;
  x.host.spawnWorker = async () => { attempts++; throw new WorkerLaunchDeferred("no capacity"); };
  await x.start(v2());
  await x.tick(20);
  assert.ok(attempts > 1 && attempts < 6, String(attempts));
  assert.equal(x.row(), undefined);
  assert.equal(x.sent.length, 0);
  assert.equal(board(x).waiting, 1);
  await x.restore();
  assert.equal(x.row(), undefined);
  const count = attempts;
  await x.start("stop: true", second);
  await x.tick(10, 10_000);
  assert.equal(attempts, count);
  assert.equal(x.row().state, "superseded");
});

test("capacity lost at the close checkpoint keeps the pane, loss after closure requires recovery", async t => {
  const { WorkerLaunchDeferred } = await import("../dist-electron/orchestrator.js");
  const x = await laboratory(t);
  await x.start(v2());
  let checks = 0;
  x.host.canLaunchWorker = () => ++checks % 2 === 1;
  await x.start(fresh, second);
  await x.tick(10);
  assert.ok(checks >= 4 && checks <= 8);
  assert.equal(board(x).events.filter(event => event.text === "Launch deferred for memory").length, 1);
  assert.equal(x.row(second), undefined);
  assert.deepEqual(x.closed, []);
  assert.match(taskView(x, second).label, /memory/);
  x.host.canLaunchWorker = () => true;
  let calls = 0;
  x.host.spawnWorker = async () => { calls++; throw new WorkerLaunchDeferred("pre-launch race"); };
  await x.tick(8);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(calls, 1);
  assert.equal(x.row(second).state, "replacement-failed");
  assert.equal(taskView(x, second).canRestore, true);
  assert.equal(x.row().state, "dispatched");
});
