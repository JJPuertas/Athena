import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("saved workers survive a paused restart, PTY loss and a damaged profile until explicitly closed", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "athena-persistent-workers-"));
  const previous = process.env.CONTEXT_WORKSPACE_STATE_DIRECTORY;
  process.env.CONTEXT_WORKSPACE_STATE_DIRECTORY = state;
  // Both the host and the provider header reader must use the fixture home.
  const home = t.mock.method(os, "homedir", () => state);
  syncBuiltinESMExports();
  t.after(() => {
    home.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.CONTEXT_WORKSPACE_STATE_DIRECTORY;
    else process.env.CONTEXT_WORKSPACE_STATE_DIRECTORY = previous;
    fs.rmSync(state, { recursive: true, force: true });
  });

  const launch = await import("../../dist-electron/launch-state.js");
  const { ptyHost } = await import("../../dist-electron/pty-host-client.js");
  const { LaunchAdmissionService } = await import("../../dist-electron/launch-admission.js");
  const terminals = await import("../../dist-electron/embedded-terminal.js");
  const { createClosedSessionsRecorder } = await import("../../dist-electron/closed-sessions.js");
  t.mock.method(LaunchAdmissionService.prototype, "reserve", () => ({ granted: true, reservationId: null }));
  const spawn = t.mock.method(ptyHost, "spawn", async () => 123);
  const kill = t.mock.method(ptyHost, "kill", async () => {});

  const file = path.join(state, "embedded-terminals.json");
  const saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const workspace = path.join(state, "selected");
  fs.mkdirSync(workspace);
  const startedAt = "2026-12-12T12:00:00Z";
  const legacy = Array.from({ length: 19 }, (_, i) => ({
    id: "legacy-" + i, workspace: path.join(state, "other-" + i), kind: "shell", title: "Pane " + i,
    createdAt: startedAt, providerSessionId: null, resumeSessionId: null, sessionLabel: null,
  }));
  const agent = {
    ...legacy[0], id: "agent", workspace, kind: "codex", title: "Builder", resumeSessionId: "codex-primary",
  };
  const worker = {
    ...agent, id: "worker", title: "Reviewer", resumeSessionId: "codex-reviewer",
    launchSettings: {
      model: "test-model", effort: "high", repliesPath: ".athena/orchestrator/aabbccdd/replies",
      binding: { role: "codex-reviewer", attempt: "ab".repeat(12) },
    },
  };
  const original = [legacy[0], agent, ...legacy.slice(1), worker];
  const identities = (panes) => panes.map(pane => pane.resumeSessionId ?? pane.id);
  const restore = () => terminals.restoreEmbeddedTerminals([workspace]);
  fs.writeFileSync(file, JSON.stringify(original));
  fs.writeFileSync(launch.launchStateFilePath(), JSON.stringify({
    pid: 123, startedAt, cleanExit: false, previousCrashAt: null, terminalRestorePaused: false,
  }));
  fs.writeFileSync(path.join(state, "embedded-terminal-restore-attempts.json"),
    JSON.stringify({ startedAt, entries: [agent, worker] }));

  await t.test("a crash during restore pauses launching without consuming any reservation", async () => {
    const status = launch.beginAthenaLaunch({ restoreAttemptPending: terminals.hasPendingEmbeddedTerminalRestoreAttempts() });
    assert.equal(status.terminalRestorePaused, true);
    terminals.initEmbeddedTerminals(state);
    assert.deepEqual(terminals.getPendingAgentRestores(), [{ workspace, count: 2 }]);
    await restore();
    assert.equal(spawn.mock.callCount(), 0);
    assert.deepEqual(identities(saved()), identities(original));
  });

  // Later steps exercise the same conversations, so stop here if either was lost.
  assert.equal(saved().length, original.length);
  await t.test("resuming the selected project preserves order, identity and worker settings across edits", async () => {
    assert.equal(launch.clearTerminalRestorePause().terminalRestorePaused, false);
    const { sessions, unrestored } = await restore();
    assert.deepEqual(unrestored, []);
    assert.deepEqual(sessions.map(s => s.providerSessionId), [agent.resumeSessionId, worker.resumeSessionId]);
    await restore();
    assert.equal(spawn.mock.callCount(), 2);
    assert.deepEqual(terminals.getPendingAgentRestores(), []);
    assert.deepEqual(identities(saved()), identities(original));
    terminals.renameEmbeddedTerminal(sessions[1].id, "Review docs");
    const rows = saved();
    assert.deepEqual(identities(rows), identities(original));
    assert.deepEqual(rows.filter(row => row.kind === "shell"), legacy);
    assert.equal(rows.at(-1).title, "Review docs");
    assert.deepEqual(rows.at(-1).launchSettings, { ...worker.launchSettings, restoredFrom: worker.id });
  });

  await t.test("an unsolicited exit and host crash keep both conversations resumable", async () => {
    const [main, reviewer] = terminals.listEmbeddedTerminals();
    const before = saved();
    ptyHost.emit("exit", { id: main.id, exitCode: 0 });
    ptyHost.emit("crash", { ids: [reviewer.id], error: "simulated PTY failure" });
    assert.deepEqual(terminals.listEmbeddedTerminals(), []);
    assert.deepEqual(saved(), before);
    assert.deepEqual(terminals.getPendingAgentRestores(), [{ workspace, count: 2 }]);
    const { sessions } = await restore();
    assert.deepEqual(sessions.map(s => s.providerSessionId), [agent.resumeSessionId, worker.resumeSessionId]);
    assert.equal(sessions[1].title, "Review docs");
    assert.equal(spawn.mock.callCount(), 4);
    assert.deepEqual(identities(saved()), identities(original));
  });

  await t.test("editing after truncation recovers all projects from the mirror", () => {
    const [main] = terminals.listEmbeddedTerminals();
    fs.writeFileSync(file, "[{");
    terminals.renameEmbeddedTerminal(main.id, "Build package");
    assert.deepEqual(identities(saved()), identities(original));
    assert.equal(saved()[1].title, "Build package");
  });

  await t.test("a failed kill keeps the worker until an explicit close has a confirmed exit", async () => {
    const [main, reviewer] = terminals.listEmbeddedTerminals();
    kill.mock.mockImplementationOnce(async () => { throw new Error("signal rejected"); });
    await assert.rejects(terminals.killEmbeddedTerminal(reviewer.id), /signal rejected/);
    assert.deepEqual(identities(saved()), identities(original));
    const closing = terminals.killEmbeddedTerminal(reviewer.id);
    assert.ok(saved().some(row => row.id === reviewer.id));
    ptyHost.emit("exit", { id: reviewer.id, exitCode: 0 });
    await closing;
    assert.deepEqual(identities(saved()), identities(original.slice(0, -1)));
    await terminals.killEmbeddedTerminal(main.id);
    assert.deepEqual(saved(), legacy);
    fs.writeFileSync(file, "");
    assert.equal(terminals.forgetEmbeddedTerminalRestores([legacy[0].id]), 1);
    assert.deepEqual(saved(), legacy.slice(1));
  });

  await t.test("a manual resume during a pause adopts the same reservation and respects a later close", async () => {
    fs.writeFileSync(file, JSON.stringify([agent, legacy[1]]));
    launch.pauseTerminalRestore();
    const reopened = await terminals.spawnEmbeddedTerminal(workspace, {
      kind: agent.kind, resumeSessionId: agent.resumeSessionId, title: "Codex Resume",
    });
    assert.equal(reopened.title, agent.title);
    assert.equal(saved().length, 2);
    launch.clearTerminalRestorePause();
    assert.deepEqual((await restore()).sessions.map(s => s.id), [reopened.id]);
    await terminals.killEmbeddedTerminal(reopened.id);
    assert.deepEqual(saved(), [legacy[1]]);
  });

  await t.test("Restore all after a normal shutdown excludes dormant agents and shells even in the same folder", async () => {
    const active = await terminals.spawnEmbeddedTerminal(workspace, { kind: "codex", resumeSessionId: "last-active" });
    const closure = terminals.snapshotEmbeddedTerminalClosure();
    assert.deepEqual(closure.sessions.map(s => s.paneId), [active.id]);
    createClosedSessionsRecorder(() => closure)();
    ptyHost.emit("exit", { id: active.id, exitCode: 0 });
    const dormant = { ...agent, id: "dormant" };
    const shell = { ...legacy[0], workspace };
    fs.writeFileSync(file, JSON.stringify([...saved(), dormant, shell]));
    launch.markAthenaCleanExit();
    launch.beginAthenaLaunch();
    terminals.initEmbeddedTerminals(state);
    assert.deepEqual(terminals.getPendingAgentRestores(), [{ workspace, count: 1 }]);
    const result = await terminals.restoreEmbeddedTerminals([workspace], true);
    assert.deepEqual(result.sessions.map(s => s.providerSessionId), ["last-active"]);
    assert.equal(result.sessions[0].initialTask, null);
    assert.deepEqual(terminals.getPendingAgentRestores(), []);
    assert.deepEqual((await terminals.restoreEmbeddedTerminals([workspace], true)).sessions, []);
    assert.deepEqual(saved().slice(-2), [dormant, shell]);
    const [reopened] = result.sessions;
    ptyHost.emit("exit", { id: reopened.id, exitCode: 1 });
    assert.deepEqual(terminals.getPendingAgentRestores(), [{ workspace, count: 1 }]);
    await terminals.killEmbeddedTerminal(reopened.id);
    assert.deepEqual(terminals.getPendingAgentRestores(), []);
  });
});
