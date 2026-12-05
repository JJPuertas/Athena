import assert from "node:assert/strict";
import test from "node:test";

import {
  orchestratorFailureMessage,
  orchestratorModeOn,
  supportsOrchestratorMode,
} from "../src/orchestrator-mode.ts";

function pane(overrides = {}) {
  return {
    id: "pane-1",
    title: "Claude Builder",
    kind: "claude",
    workspace: "/srv/work/sample-app",
    pid: 4242,
    promptPath: null,
    initialTask: null,
    sessionLabel: "New",
    providerSessionId: null,
    createdAt: "2026-12-05T10:00:00.000Z",
    status: "running",
    exitCode: null,
    error: null,
    orchestrator: false,
    ...overrides,
  };
}

test("only Claude Code, Codex and Gemini panes support Orchestrator mode", () => {
  assert.equal(supportsOrchestratorMode("claude"), true);
  assert.equal(supportsOrchestratorMode("codex"), true);
  assert.equal(supportsOrchestratorMode("gemini"), true);
  for (const kind of ["shell", "hermes", "opencode", "grok"]) {
    assert.equal(supportsOrchestratorMode(kind), false, `${kind} must not offer Orchestrator mode`);
  }
  assert.equal(supportsOrchestratorMode("some-future-agent"), false);
});

test("a pane is in Orchestrator mode only when its session says so", () => {
  assert.equal(orchestratorModeOn(pane({ orchestrator: true })), true);
  assert.equal(orchestratorModeOn(pane({ orchestrator: false })), false);
  // A session from a main process that does not know the mode yet has no flag at all.
  const { orchestrator, ...withoutFlag } = pane();
  assert.equal(orchestrator, false);
  assert.equal(orchestratorModeOn(withoutFlag), false);
  assert.equal(orchestratorModeOn(pane({ orchestrator: "yes" })), false);
});

test("a kind without Orchestrator mode never shows it, whatever the session says", () => {
  assert.equal(orchestratorModeOn(pane({ kind: "shell", orchestrator: true })), false);
  assert.equal(orchestratorModeOn(pane({ kind: "hermes", orchestrator: true })), false);
});

test("the failure message names the pane and the reason, without Electron's IPC prefix", () => {
  const ipcError = new Error("Error invoking remote method 'embeddedTerminal:setOrchestrator': Error: The agent is still starting");
  assert.equal(
    orchestratorFailureMessage("Codex Builder", true, ipcError),
    "Could not turn on Orchestrator mode for Codex Builder: The agent is still starting",
  );
  assert.equal(
    orchestratorFailureMessage("Codex Builder", false, new Error("Embedded terminal not found: pane-9")),
    "Could not turn off Orchestrator mode for Codex Builder: Embedded terminal not found: pane-9",
  );
  assert.equal(
    orchestratorFailureMessage("Gemini Scout", true, "plain text reason"),
    "Could not turn on Orchestrator mode for Gemini Scout: plain text reason",
  );
  assert.equal(
    orchestratorFailureMessage("Gemini Scout", true, new Error("")),
    "Could not turn on Orchestrator mode for Gemini Scout",
  );
});
