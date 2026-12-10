// Permanent incident coverage: ATHENA Fork, 2026-12-09. The projects lived on an external drive. Opening one while
// the drive was unplugged dropped its saved agents without a word: restoreEmbeddedTerminals took every saved entry of
// the workspace off the list, then skipped them because the folder did not exist. Once the drive was plugged in again
// there was nothing left to restore. Saved agents now stay saved until they come back or the user forgets them.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import test from "node:test";

// Before the module loads, so it never reads or writes a real state folder.
const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "athena-restore-unplugged-"));
process.env.CONTEXT_WORKSPACE_STATE_DIRECTORY = stateDirectory;
const { forgetEmbeddedTerminalRestores, restoreEmbeddedTerminals } = await import("../../dist-electron/embedded-terminal.js");

const savedFile = path.join(stateDirectory, "embedded-terminals.json");
// Never created: the drive it is on is unplugged.
const unplugged = path.join(stateDirectory, "unplugged-drive", "ledger");
const elsewhere = path.join(stateDirectory, "another-project");

function savedPane(id, kind, workspace, title, sessionId) {
  return {
    id,
    workspace,
    kind,
    title,
    sessionLabel: null,
    providerSessionId: sessionId,
    resumeSessionId: sessionId,
    createdAt: "2026-12-09T11:41:00.000Z",
  };
}

const saved = [
  savedPane("gemini-1", "gemini", unplugged, "Gemini Builder", "gemini-conversation-1"),
  savedPane("codex-1", "codex", unplugged, "Codex · data-model", "codex-session-1"),
  savedPane("shell-1", "shell", elsewhere, "Shell", null),
];

async function savedIds() {
  return JSON.parse(await fs.readFile(savedFile, "utf8")).map((entry) => entry.id).sort();
}

test.after(() => fs.rm(stateDirectory, { recursive: true, force: true }));

test("opening a project whose drive is unplugged keeps its saved agents and says why they did not come back", async () => {
  await fs.writeFile(savedFile, JSON.stringify(saved), "utf8");

  const report = await restoreEmbeddedTerminals([unplugged]);
  assert.deepEqual(report.sessions, []);
  assert.deepEqual(report.unrestored, [
    { id: "gemini-1", kind: "gemini", title: "Gemini Builder", workspace: unplugged, problem: "workspace-unavailable", detail: null },
    { id: "codex-1", kind: "codex", title: "Codex · data-model", workspace: unplugged, problem: "workspace-unavailable", detail: null },
  ]);
  assert.deepEqual(await savedIds(), ["codex-1", "gemini-1", "shell-1"]);

  // Opening it again with the drive still unplugged (or Retry) changes nothing.
  const again = await restoreEmbeddedTerminals([unplugged]);
  assert.deepEqual(again.unrestored.map((item) => item.id), ["gemini-1", "codex-1"]);
  assert.deepEqual(await savedIds(), ["codex-1", "gemini-1", "shell-1"]);
});

test("forgetting saved agents is explicit: only the ones named go", async () => {
  await fs.writeFile(savedFile, JSON.stringify(saved), "utf8");
  assert.equal(await forgetEmbeddedTerminalRestores(["codex-1", "never-saved"]), 1);
  assert.deepEqual(await savedIds(), ["gemini-1", "shell-1"]);
  assert.equal(await forgetEmbeddedTerminalRestores([]), 0);
  assert.deepEqual(await savedIds(), ["gemini-1", "shell-1"]);
});
