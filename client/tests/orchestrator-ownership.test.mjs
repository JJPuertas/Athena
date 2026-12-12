import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { laboratory, first, second, third, work } from "./orchestrator-fixture.mjs";
import { parseTaskContent } from "../dist-electron/orchestrator-protocol.js";
import { restorableTerminalFromJson, restoreResumeSessionId } from "../dist-electron/terminal-restore-policy.js";

test("a manual namesake cannot receive a task or be closed, even alongside another mailbox", async t => {
  const x = await laboratory(t);
  x.panes.push(x.pane("manual", "codex", "Codex · review"), x.pane("peer", "codex", "Codex · review", "beefbeef"));
  await x.start();
  x.task(second, "stop: true");
  await x.tick();
  assert.deepEqual(x.to("manual"), []);
  assert.deepEqual(x.to("peer"), []);
  assert.equal(x.launches.length, 1);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.deepEqual(x.panes.map(p => p.id), [x.chief.id, "manual", "peer"]);
});

test("renaming a worker keeps the role and session, even when another worker takes its old title", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.panes[1].title = "Renamed";
  x.task("02-codex-other.md");
  await x.tick();
  x.panes[2].title = "Codex · review";
  x.task(third);
  await x.tick();
  assert.equal(x.launches.length, 2);
  assert.equal(x.to("worker-1").length, 1);
  assert.ok(x.to("worker-1")[0].text.includes(third));
  assert.equal(x.to("worker-2").length, 0);
  assert.equal(x.row(third).workerPaneId, "worker-1");
});

test("a failed close keeps its slot and unfinished task and cannot trigger a replacement", async t => {
  const x = await laboratory(t, { engine: { maxWorkers: 1 } });
  await x.start();
  let count = 0;
  x.host.closeWorker = async () => { count++; throw new Error("Exit timed out"); };
  x.task(second, "stop: true");
  await x.tick();
  assert.equal(x.row().state, "dispatched");
  assert.equal(x.row(second).state, "close-pending");
  x.task(third, work("fresh: true\n"));
  x.task("04-claude-test.md");
  await x.tick(6);
  assert.equal(x.launches.length, 1);
  assert.equal(count, 1);
  assert.equal(x.panes[1].id, "worker-1");
  assert.equal(fs.existsSync(path.join(x.paths.repliesDir, second)), false);
});

test("stop fences earlier work including a pending message and a file that appears late, then allows a new order", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  x.task(second);
  await x.tick();
  const pending = x.to("worker-1")[0];
  assert.ok(pending);
  x.task(third);
  x.task("05-codex-review.md", "stop: true");
  await x.tick(4);
  x.task("04-codex-review.md");
  await x.tick(3);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(x.launches.length, 1);
  assert.deepEqual(x.cancelled, [pending.id]);
  assert.equal(x.row().state, "replied");
  for (const name of [second, third, "04-codex-review.md"]) {
    assert.equal(x.row(name).state, "superseded");
    assert.equal(x.row(name).supersededBy, "05-codex-review.md");
  }
  x.task("06-codex-review.md");
  await x.tick();
  assert.equal(x.launches.length, 2);
  assert.notDeepEqual(x.launches[0].binding, x.launches[1].binding);
});

test("protocol 2 accepts an isolated stop and rejects work headers or a body without quoting them", () => {
  const stop = "protocol: 2\r\nSTOP: True\r\n";
  assert.deepEqual(parseTaskContent(stop).content, { kind: "stop" });
  assert.deepEqual(parseTaskContent(stop + "---\n  ").content, { kind: "stop" });
  for (const extra of ["---\nPrivate sentence", "model: default", "effort: high", "fresh: true",
    "objective: Private sentence", "context-from: codex-review", "edits: x", "depends-on: " + first]) {
    const result = parseTaskContent(stop + extra);
    assert.equal(result.content, undefined);
    assert.match(result.errors.join(" "), /stop: true/i);
    assert.doesNotMatch(result.errors.join(" "), /Private sentence/);
  }
});

test("ambiguous v2 stop never touches a queued message, even on first observation", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  await x.start(work(), second);
  const message = x.to("worker-1")[0];
  const privateBody = "Read the private interval worksheet.";
  x.task(third, work("protocol: 2\nstop: true\n", privateBody));
  await x.tick(1);
  assert.deepEqual(x.cancelled, []);
  await x.tick(4);
  assert.equal(x.row(third).state, "not-dispatched");
  assert.equal(x.row(second).state, "dispatched");
  assert.equal(x.states.get(message.id), "pending");
  assert.deepEqual(x.to("worker-1"), [message]);
  assert.deepEqual(x.closed, []);
  const reply = fs.readFileSync(path.join(x.paths.repliesDir, third), "utf8");
  const status = fs.readFileSync(x.paths.statusPath, "utf8");
  assert.match(reply, /stop: true/);
  assert.match(status, /stop: true/);
  assert.ok(!JSON.stringify([x.state(), x.engine.snapshot(x.chief.id), x.sent, reply, status]).includes(privateBody));
  x.task("04-codex-review.md", "stop: true");
  await x.tick(3);
  assert.deepEqual(x.cancelled, [message.id]);
  assert.deepEqual(x.closed, ["worker-1"]);
});

test("a late stop leaves the newer attempt and queued follow-up intact across restarts", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  await x.start(work(), third);
  const queued = x.to("worker-1")[0];
  const attempt = x.row(third).attempt;
  const next = "05-codex-review.md";
  x.task(next);
  x.task(second, "stop: true");
  await x.tick(1);
  assert.deepEqual(x.cancelled, [], "even provisional withdrawal respects the task number");
  await x.tick(3);
  assert.deepEqual(x.closed, []);
  assert.equal(x.row(second).state, "obsolete-stop");
  assert.match(fs.readFileSync(x.paths.statusPath, "utf8"), /Obsolete stop/);
  await x.restore();
  await x.tick(3);
  assert.equal(x.row(third).state, "dispatched");
  assert.equal(x.row(third).attempt, attempt);
  assert.equal(x.states.get(queued.id), "pending");
  assert.equal(x.to("worker-1").length, 1);
  assert.deepEqual(x.closed, []);
  assert.equal(x.row(next), undefined);
  x.task("04-codex-review.md", "stop: true");
  await x.tick(4);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.deepEqual(x.cancelled, [queued.id]);
  assert.equal(x.row(third).state, "superseded");
  assert.equal(x.row(next).state, "dispatched");
  assert.notEqual(x.row(next).attempt, attempt);
  assert.equal(x.launches.length, 2);
});

test("a late stop during a provider check cannot displace a newer assignment", async t => {
  const x = await laboratory(t);
  await x.start(work("protocol: 2\n"), third);
  const attempt = x.row(third).attempt;
  x.host.agentInstalled = async () => {
    await Promise.resolve();
    x.task(second, "stop: true");
    return true;
  };
  await x.start(work(), "04-claude-check.md");
  await x.tick(4);
  assert.deepEqual(x.closed, []);
  assert.equal(x.row(second).state, "obsolete-stop");
  assert.equal(x.row(third).attempt, attempt);
  assert.equal(x.row(third).state, "dispatched");
  assert.equal(x.launches.length, 2);
  await x.restore();
  await x.tick(3);
  assert.deepEqual(x.closed, []);
  assert.equal(x.row(third).attempt, attempt);
  x.task("04-codex-review.md", "stop: true");
  await x.tick(3);
  assert.deepEqual(x.closed, ["worker-1"]);
});

test("the order is parsed again after persisting close intent and before signalling", async t => {
  const x = await laboratory(t);
  await x.start();
  const attempt = x.row().attempt;
  x.host.onSnapshot = snapshot => {
    if (snapshot.tasks.some(task => task.file === second && task.state === "close-pending")) {
      x.task(second, work("protocol: 2\nstop: true\n", "Changed while closing"));
    }
  };
  await x.start("stop: true", second);
  await x.tick(4);
  assert.deepEqual(x.closed, []);
  assert.equal(x.row().attempt, attempt);
  assert.equal(x.row().state, "dispatched");
  assert.equal(x.row(second).state, "not-dispatched");
  assert.deepEqual(x.to("worker-1"), []);
});

test("a later stop arriving in the provider check prevents a fresh replacement", async t => {
  const x = await laboratory(t);
  await x.start();
  x.host.agentInstalled = async () => {
    x.task(third, "stop: true");
    return true;
  };
  await x.start(work("fresh: true\n"), second);
  assert.deepEqual(x.closed, []);
  await x.tick(4);
  assert.deepEqual(x.closed, ["worker-1"]);
  assert.equal(x.row(second).state, "superseded");
  assert.equal(x.row(third).state, "stopped");
  assert.equal(x.launches.length, 1);
});

test("stop arriving with the work on disk does not open a worker just to kill it", async t => {
  const x = await laboratory(t);
  x.task();
  x.task(second);
  x.task(third, "stop: true");
  await x.tick(5);
  assert.deepEqual(x.launches, []);
  assert.equal(x.row().supersededBy, third);
  assert.equal(x.row(second).supersededBy, third);
  assert.equal(x.row(third).state, "stopped");
});

test("coordinator restored first reserves a role while the drive or provider is unavailable", async t => {
  const x = await laboratory(t);
  await x.start();
  const original = x.panes.pop();
  x.host.pendingRestores = () => [original];
  await x.restore();
  x.task(second);
  await x.tick(6, 60_000);
  assert.equal(x.launches.length, 1);
  assert.equal(x.row().state, "dispatched");
  x.host.pendingRestores = () => [];
  x.panes.push({ ...original, id: "resumed", title: "Different title" });
  await x.tick(3);
  assert.equal(x.launches.length, 1);
  assert.equal(x.row().workerPaneId, "resumed");
  assert.equal(x.to("resumed").length, 1);
  await x.answer();
  await x.tick();
  assert.equal(x.row(second).workerPaneId, "resumed");
});

test("v1 ownership migrates from the saved pane id plus mailbox, never a title", async t => {
  const x = await laboratory(t);
  await x.start();
  const state = x.state();
  const original = x.panes.pop();
  const task = { ...state.tasks[first] };
  delete task.attempt;
  fs.writeFileSync(x.paths.statePath, JSON.stringify({
    version: 1, id: x.id, workers: { "codex-review": { model: "default", effort: "medium" } },
    tasks: { [first]: task }, ignored: [],
  }));
  x.panes.push({ ...original, binding: undefined, id: "resumed", restoredFrom: original.id, title: "Renamed" });
  x.panes.push(x.pane("manual", "codex", "Codex · review"));
  await x.restore();
  await x.tick(3, 5000);
  assert.equal(x.row().workerPaneId, "resumed");
  assert.deepEqual(x.to("manual"), []);
  assert.equal(x.to("resumed").length, 1);
  assert.equal(x.launches.length, 1);
});

test("restore metadata retains role and attempt and refuses blind session discovery for a worker", async t => {
  const x = await laboratory(t);
  await x.start();
  const launch = x.launches[0];
  assert.equal(launch.binding.role, "codex-review");
  const entry = restorableTerminalFromJson({
    ...x.panes[1], providerSessionId: null, resumeSessionId: null, sessionLabel: null,
    launchSettings: { effort: launch.effort, model: launch.model, repliesPath: launch.repliesPath, binding: launch.binding },
  });
  assert.deepEqual(entry.launchSettings.binding, launch.binding);
  const id = await restoreResumeSessionId(entry, [entry], new Set(), { discoverSessionId: async () => "someone-else" });
  assert.equal(id, null);
});

test("a kill acknowledgement, a different exit and an expired timeout never prove the worker exited", async () => {
  const { EventEmitter } = await import("node:events");
  const { closeWorkerProcess } = await import("../dist-electron/orchestrator-workers.js");
  const host = new EventEmitter();
  host.kill = async () => host.emit("exit", { id: "another" });
  await assert.rejects(closeWorkerProcess(host, "worker", 10));
  assert.equal(host.listenerCount("exit"), 0);
  host.kill = async () => { throw new Error("Cannot signal"); };
  await assert.rejects(closeWorkerProcess(host, "worker"), /Cannot signal/);
  assert.equal(host.listenerCount("exit"), 0);
  host.kill = async id => host.emit("exit", { id });
  await closeWorkerProcess(host, "worker");
  assert.equal(host.listenerCount("exit"), 0);
});

test("concurrent Codex launches bind only to a unique matching initial user message", async t => {
  const { codexSessionIdForWorkspace } = await import("../dist-electron/terminal-restore-policy.js");
  const x = await laboratory(t);
  await x.start();
  const attempt = x.launches[0].binding.attempt;
  const dir = path.join(x.workspace, "synthetic-store");
  fs.mkdirSync(dir);
  const write = (id, message) => fs.writeFileSync(path.join(dir, id + ".jsonl"), [
    { type: "session_meta", payload: { id, cwd: x.workspace } },
    { type: "event_msg", payload: { type: "user_message", message } },
    { type: "event_msg", payload: { type: "user_message", message: x.launches[0].task } },
  ].map(item => JSON.stringify(item)).join("\n"));
  const find = () => codexSessionIdForWorkspace(dir, x.workspace, Date.now(), new Set(), attempt);
  write("neighbor", "other task");
  assert.equal(await find(), null);
  write("owner", x.launches[0].task);
  assert.equal(await find(), "owner");
  write("duplicate", x.launches[0].task);
  assert.equal(await find(), null);
});

test("an installation lookup cannot start a worker after quit, exit, disable or a project change", async t => {
  for (const reason of ["quit", "exit", "disable", "changed project"]) {
    const x = await laboratory(t);
    let ended;
    x.host.agentInstalled = async () => {
      if (reason === "quit") x.engine.shutdown();
      if (reason === "exit") ended = x.engine.paneExited(x.chief.id);
      if (reason === "disable") ended = x.engine.disable(x.chief.id);
      if (reason === "changed project") x.chief.workspace = path.join(x.workspace, "other");
      return true;
    };
    await x.start();
    await ended;
    assert.equal(x.launches.length, 0, reason);
    assert.equal(x.row(), undefined, reason);
  }
});

test("exit or reassignment during the write-ahead checkpoint suppresses the follow-up", async t => {
  for (const reason of ["quit", "attempt"]) {
    const x = await laboratory(t);
    await x.start();
    await x.answer();
    x.host.onSnapshot = snapshot => {
      if (snapshot.deliveries.some(d => d.key === "handoff:" + second && d.stage === "intent")) {
        if (reason === "quit") x.engine.shutdown();
        else x.panes[1].binding = { ...x.panes[1].binding, attempt: "0".repeat(24) };
      }
    };
    x.task(second);
    await x.tick();
    assert.equal(x.to("worker-1").length, 0, reason);
  }
});

test("a stop or reply arriving during the delivery checkpoint holds follow-ups and recovery hints", async t => {
  for (const kind of ["handoff", "resume"]) {
    for (const incoming of ["stop", "reply"]) {
      const x = await laboratory(t);
      await x.start();
      const file = kind === "handoff" ? second : first;
      if (kind === "handoff") {
        await x.answer();
        x.task(second);
      } else {
        x.wait(12_000);
        await x.restore();
      }
      const key = kind + ":" + file;
      let changed = false;
      x.host.onSnapshot = snapshot => {
        if (changed || !snapshot.deliveries.some(d => d.key === key && d.stage === "intent")) return;
        changed = true;
        if (incoming === "stop") x.task(third, "stop: true");
        else x.reply(file, "Already handled.");
      };
      await x.tick(6);
      assert.ok(changed, key);
      assert.equal(x.to("worker-1").length, 0, key + " with " + incoming);
      assert.equal(x.state().deliveries[key].attempts, 0);
      assert.equal(x.row(file).state, incoming === "stop" ? "superseded" : "replied");
    }
  }
});

test("an exit seen offline resolves a previous stop without a second kill on reconnect", async t => {
  const x = await laboratory(t);
  await x.start();
  let requests = 0;
  x.host.closeWorker = async () => { requests++; throw new Error("Signal unconfirmed"); };
  x.task(second, "stop: true");
  await x.tick();
  assert.equal(x.row(second).state, "close-pending");
  const offline = x.paths.dir + "-offline";
  fs.renameSync(x.paths.dir, offline);
  const old = x.panes.pop();
  await x.engine.paneExited(old.id);
  assert.equal(fs.existsSync(x.paths.dir), false);
  fs.renameSync(offline, x.paths.dir);
  await x.tick(3);
  assert.equal(x.row(second).state, "stopped");
  assert.equal(x.row().state, "superseded");
  assert.equal(requests, 1);
  x.task(third);
  await x.tick();
  assert.equal(x.launches.length, 2);
});

test("uncertain provider availability keeps the task pending instead of reporting a missing CLI", async t => {
  const x = await laboratory(t);
  x.host.agentInstalled = async () => { throw new Error("Provider busy"); };
  await x.start();
  assert.equal(x.launches.length, 0);
  assert.equal(x.row(), undefined);
  assert.equal(fs.existsSync(path.join(x.paths.repliesDir, first)), false);
  x.host.agentInstalled = async () => true;
  await x.tick(3);
  assert.equal(x.launches.length, 1);
});

test("Gemini worker recovery only accepts attempt-specific discovery and excludes other saved and live sessions", async t => {
  const x = await laboratory(t);
  await x.start(work(), "01-gemini-audit.md");
  const launch = x.launches[0];
  const entry = restorableTerminalFromJson({
    ...x.panes[1], providerSessionId: null, resumeSessionId: null, sessionLabel: null,
    launchSettings: { effort: launch.effort, model: launch.model, repliesPath: launch.repliesPath, binding: launch.binding },
  });
  const other = { ...entry, id: "another", providerSessionId: "reserved" };
  const lookup = value => restoreResumeSessionId(entry, [entry, other], new Set(["live"]), {
    discoverSessionId: async () => assert.fail("no time-based fallback"),
    discoverWorkerSessionId: async exclude => {
      assert.deepEqual([...exclude].sort(), ["live", "reserved"]);
      return value;
    },
  });
  assert.equal(await lookup("own-session"), "own-session");
  assert.equal(await lookup("reserved"), null);
  assert.equal(await lookup("live"), null);
  entry.providerSessionId = "reserved";
  assert.equal(await lookup("own-session"), null);
});

test("a just-published stop holds older stable work before the stop itself is stable", async t => {
  const x = await laboratory(t);
  x.task(first);
  await x.tick(1);
  x.task(second, "stop: true");
  await x.tick(1);
  assert.equal(x.launches.length, 0);
  assert.equal(x.row(second), undefined, "a single observation cannot authorize a kill");
  await x.tick(3);
  assert.equal(x.launches.length, 0);
  assert.equal(x.row().state, "superseded");
  assert.equal(x.row(second).state, "stopped");
});

test("a stop published while checking a CLI prevents the pending worker launch", async t => {
  const x = await laboratory(t);
  x.host.agentInstalled = async () => {
    x.task(second, "stop: true");
    return true;
  };
  await x.start();
  await x.tick(4);
  assert.equal(x.launches.length, 0);
  assert.equal(x.closed.length, 0);
  assert.equal(x.row().state, "superseded");
});

test("a provisional stop withdraws queued work and a correction restores just one delivery", async t => {
  const x = await laboratory(t);
  await x.start();
  await x.answer();
  x.host.nextState = "pending";
  await x.start(work(), second);
  const queued = x.to("worker-1")[0];
  x.task(third, "stop: true");
  await x.tick(1);
  assert.equal(x.states.get(queued.id), "failed");
  assert.deepEqual(x.closed, []);
  fs.unlinkSync(path.join(x.paths.tasksDir, third));
  x.host.nextState = "delivered";
  await x.tick(4);
  assert.deepEqual(x.closed, []);
  const delivered = x.to("worker-1").filter(m => x.states.get(m.id) === "delivered");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].key, queued.key);
});

test("a late layout resize cannot mark a retired worker as failed or acknowledge input", async t => {
  // Closing a pane relays the new layout before the process exit event can
  // reach Electron. Run the actual host with an empty registry, without a PTY.
  const { PtyHostClient } = await import("../dist-electron/pty-host-client.js");
  const host = new PtyHostClient();
  t.after(() => host.shutdown());
  const failures = [], exits = [];
  host.on("error", event => failures.push(event.id));
  host.on("exit", event => exits.push(event.id));
  await host.resize("retired-worker", 80, 24);
  assert.deepEqual(failures, []);
  assert.deepEqual(exits, []);
  await assert.rejects(host.write("retired-worker", "text"), /PTY not found/);
  assert.deepEqual(failures, ["retired-worker"]);
  assert.deepEqual(exits, []);
});
