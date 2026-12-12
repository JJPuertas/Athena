import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { readFilePrefix } from "../dist-electron/file-prefix.js";
import {
  canBindDiscoveredSession,
  claudeProjectPathCandidates,
  codexDatedSessionDirectories,
  codexDiscoveryFiles,
  codexSessionIdForWorkspace,
  encodeResolvedClaudeProjectPath,
  readLeadingLines,
  readTrailingLines,
  effectiveCreationMs,
  hasMissingSavedRestoreIdentity,
  openCodeDatabaseCandidates,
  openCodeSessionCandidates,
  openCodeSessionExists,
  openCodeSessionIdForWorkspace,
  restorableTerminalFromJson,
  restoreResumeSessionId,
  savedResumeSessionId,
  selectDiscoveredSessionId,
  selectEmbeddedTerminalRestoreEntries,
  shouldConfirmEmbeddedTerminalRestoreShutdown,
  shouldForgetRestoreEntryOnExit,
} from "../dist-electron/terminal-restore-policy.js";

const execFileAsync = promisify(execFile);

function entry(id, kind, workspace = "/home/dev/project", extras = {}) {
  return {
    id,
    workspace,
    kind,
    title: `${kind} ${id}`,
    sessionLabel: null,
    providerSessionId: null,
    resumeSessionId: null,
    createdAt: "2026-05-25T00:00:00.000Z",
    ...extras,
  };
}

test("a restore entry keeps its orchestrator mailbox through a save and load", () => {
  const saved = entry("claude-1", "claude", "/home/dev/project", {
    providerSessionId: "claude-session",
    orchestrator: { id: "0a1b2c3d", enabled: true },
  });
  const loaded = restorableTerminalFromJson(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(loaded, saved);
  const off = restorableTerminalFromJson(JSON.parse(JSON.stringify({ ...saved, orchestrator: { id: "0a1b2c3d", enabled: false } })));
  assert.deepEqual(off.orchestrator, { id: "0a1b2c3d", enabled: false });
});

test("a restore entry saved without the orchestrator field still loads, unchanged", () => {
  const saved = entry("codex-1", "codex", "/home/dev/project", { resumeSessionId: "codex-session" });
  const loaded = restorableTerminalFromJson(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(loaded, saved);
  assert.equal(Object.hasOwn(loaded, "orchestrator"), false);
});

test("a worker's model and effort come back with its restore entry; a malformed pair is dropped", () => {
  const saved = entry("codex-2", "codex", "/home/dev/project", { launchSettings: { model: "gpt-x", effort: "xhigh" } });
  assert.deepEqual(restorableTerminalFromJson(JSON.parse(JSON.stringify(saved))), saved);
  const defaultModel = entry("gemini-2", "gemini", "/home/dev/project", { launchSettings: { model: null, effort: "low" } });
  assert.deepEqual(restorableTerminalFromJson(JSON.parse(JSON.stringify(defaultModel))), defaultModel);
  for (const launchSettings of [{ model: "gpt-x", effort: "extreme" }, { model: 7, effort: "low" }, { effort: "low" }, "high"]) {
    const loaded = restorableTerminalFromJson({ ...entry("claude-2", "claude"), launchSettings });
    assert.ok(loaded, JSON.stringify(launchSettings));
    assert.equal(Object.hasOwn(loaded, "launchSettings"), false, JSON.stringify(launchSettings));
  }
});

test("a Claude worker's replies folder comes back with its settings; anything else in its place is dropped", () => {
  const replies = ".athena/orchestrator/0a1b2c3d/replies";
  const saved = entry("claude-3", "claude", "/home/dev/project", { launchSettings: { model: "opus", effort: "high", repliesPath: replies } });
  assert.deepEqual(restorableTerminalFromJson(JSON.parse(JSON.stringify(saved))), saved);
  for (const invalid of ["**", "../replies", 7, null]) {
    const loaded = restorableTerminalFromJson({ ...entry("claude-4", "claude"), launchSettings: { model: "opus", effort: "high", repliesPath: invalid } });
    assert.deepEqual(loaded.launchSettings, { model: "opus", effort: "high" }, String(invalid));
  }
});

test("a malformed orchestrator field is dropped without losing the pane", () => {
  for (const orchestrator of [{ id: "../escape", enabled: true }, { id: "0a1b2c3d" }, "on", null]) {
    const loaded = restorableTerminalFromJson({ ...entry("gemini-1", "gemini"), orchestrator });
    assert.ok(loaded, JSON.stringify(orchestrator));
    assert.equal(Object.hasOwn(loaded, "orchestrator"), false, JSON.stringify(orchestrator));
  }
  assert.equal(restorableTerminalFromJson({ ...entry("x", "codex"), id: 7 }), null);
  assert.equal(restorableTerminalFromJson({ ...entry("x", "codex"), kind: "unknown" }), null);
  assert.equal(restorableTerminalFromJson("codex"), null);
});

test("workspace restore restores every saved terminal for the selected workspace", () => {
  const plan = selectEmbeddedTerminalRestoreEntries([
    entry("shell-1", "shell"),
    entry("codex-1", "codex", "/home/dev/project", { resumeSessionId: "codex-session" }),
    entry("claude-1", "claude", "/home/dev/project", { providerSessionId: "claude-session" }),
    entry("hermes-1", "hermes"),
  ], ["/home/dev/project"]);

  assert.deepEqual(plan.restore.map((item) => item.id), ["shell-1", "codex-1", "claude-1", "hermes-1"]);
  assert.deepEqual(plan.retained, []);
  assert.deepEqual(plan.live, []);
});

test("workspace restore keeps entries for workspaces outside the selected workspace", () => {
  const plan = selectEmbeddedTerminalRestoreEntries([
    entry("active-shell", "shell", "/home/dev/active"),
    entry("active-codex", "codex", "/home/dev/active", { resumeSessionId: "codex-session" }),
    entry("other-shell", "shell", "/home/dev/other"),
    entry("other-codex", "codex", "/home/dev/other", { resumeSessionId: "other-codex-session" }),
  ], ["/home/dev/active"]);

  assert.deepEqual(plan.restore.map((item) => item.id), ["active-shell", "active-codex"]);
  assert.deepEqual(plan.retained.map((item) => item.id), ["other-shell", "other-codex"]);
  assert.deepEqual(plan.live, []);
});

test("restore matches drive, WSL and UNC variants while preserving POSIX case", () => {
  const plan = selectEmbeddedTerminalRestoreEntries([
    entry("drive", "shell", "D:\\Work\\Ledger"),
    entry("wsl", "shell", "E:\\Work\\Ledger"),
    entry("network", "shell", "\\\\Server\\Share\\Ledger"),
    entry("linux", "shell", "/home/dev/Ledger"),
  ], ["d:/work/ledger/", "/mnt/e/work/Ledger", "//server/SHARE/ledger", "/home/dev/ledger"]);
  assert.deepEqual(plan.restore.map((item) => item.id), ["drive", "wsl", "network"]);
  assert.deepEqual(plan.retained.map((item) => item.id), ["linux"]);
});

test("missing pane IDs and empty paths cannot restore in the current directory", () => {
  assert.equal(restorableTerminalFromJson(entry("  ", "shell")), null);
  assert.equal(restorableTerminalFromJson(entry("pane", "shell", "  ")), null);
});

test("workspace restore keeps already live terminals instead of restoring duplicates", () => {
  const plan = selectEmbeddedTerminalRestoreEntries([
    entry("active-codex", "codex", "/home/dev/active", { resumeSessionId: "codex-session" }),
    entry("active-claude", "claude", "/home/dev/active", { providerSessionId: "claude-session" }),
    entry("stopped-shell", "shell", "/home/dev/active"),
    entry("other-codex", "codex", "/home/dev/other", { resumeSessionId: "other-codex-session" }),
  ], ["/home/dev/active"], ["active-codex", "active-claude"]);

  assert.deepEqual(plan.restore.map((item) => item.id), ["stopped-shell"]);
  assert.deepEqual(plan.live.map((item) => item.id), ["active-codex", "active-claude"]);
  assert.deepEqual(plan.retained.map((item) => item.id), ["other-codex"]);
});

test("a saved pane whose folder is not there stays saved instead of being restored", () => {
  // The project lives on a drive that is unplugged right now.
  const saved = [
    entry("away-claude", "claude", "D:\\Work\\Unplugged", { providerSessionId: "claude-session" }),
    entry("away-shell", "shell", "D:\\Work\\Unplugged"),
    entry("other-codex", "codex", "C:\\Work\\Other", { resumeSessionId: "codex-session" }),
  ];
  const unplugged = selectEmbeddedTerminalRestoreEntries(saved, ["D:\\Work\\Unplugged"], [], (workspace) => workspace !== "D:\\Work\\Unplugged");
  assert.deepEqual(unplugged.restore, []);
  assert.deepEqual(unplugged.unavailable.map((item) => item.id), ["away-claude", "away-shell"]);
  assert.deepEqual(unplugged.retained.map((item) => item.id), ["other-codex"]);

  // Plugged in again, the same entries are restored.
  const back = selectEmbeddedTerminalRestoreEntries(saved, ["D:\\Work\\Unplugged"], [], () => true);
  assert.deepEqual(back.restore.map((item) => item.id), ["away-claude", "away-shell"]);
  assert.deepEqual(back.unavailable, []);
});

test("restore looks for a folder once, and only for the workspaces it restores", () => {
  const asked = [];
  const plan = selectEmbeddedTerminalRestoreEntries([
    entry("a", "codex", "/home/dev/active", { resumeSessionId: "codex-a" }),
    entry("b", "claude", "/home/dev/active", { providerSessionId: "claude-b" }),
    entry("live", "shell", "/home/dev/active"),
    entry("c", "codex", "/home/dev/other", { resumeSessionId: "codex-c" }),
  ], ["/home/dev/active"], ["live"], (workspace) => {
    asked.push(workspace);
    return true;
  });
  assert.deepEqual(plan.restore.map((item) => item.id), ["a", "b"]);
  assert.deepEqual(asked, ["/home/dev/active"]);
});

test("a pane that ends on its own while its folder is gone stays saved; any other end forgets it", () => {
  assert.equal(shouldForgetRestoreEntryOnExit({ appQuitting: false, workspaceAvailable: true }), true);
  assert.equal(shouldForgetRestoreEntryOnExit({ appQuitting: false, workspaceAvailable: false }), false);
  // Quitting Athena ends every pane; they are what the next start restores.
  assert.equal(shouldForgetRestoreEntryOnExit({ appQuitting: true, workspaceAvailable: true }), false);
});

test("restore uses provider session id when resume session id is missing", () => {
  assert.equal(
    savedResumeSessionId(entry("codex-provider-only", "codex", "/home/dev/project", { providerSessionId: "codex-session" })),
    "codex-session",
  );
  assert.equal(
    savedResumeSessionId(entry("codex-resume", "codex", "/home/dev/project", { providerSessionId: "provider-session", resumeSessionId: "resume-session" })),
    "resume-session",
  );
});

// A provider session store with sessions created in this order; discovery returns the first one not excluded.
function discoverFrom(...sessionIds) {
  const calls = [];
  return {
    calls,
    discoverSessionId: async (exclude) => {
      calls.push([...exclude].sort());
      return sessionIds.find((sessionId) => !exclude.has(sessionId)) ?? null;
    },
  };
}

test("restore never discovers an id another entry of the plan saved", async () => {
  for (const kind of ["codex", "opencode"]) {
    const unsaved = entry("unsaved", kind);
    const saved = entry("saved", kind, "/home/dev/project", { resumeSessionId: "session-x" });
    const plan = [unsaved, saved];
    const store = discoverFrom("session-x", "session-y");
    const exists = { sessionExists: async () => true };

    assert.equal(await restoreResumeSessionId(unsaved, plan, new Set(), { ...exists, ...store }), "session-y", kind);
    assert.equal(await restoreResumeSessionId(saved, plan, new Set(), { ...exists, ...store }), "session-x", kind);
    // Ids of live panes are never discovered either.
    assert.equal(await restoreResumeSessionId(unsaved, plan, new Set(["session-y"]), { ...exists, ...store }), null, kind);
    assert.deepEqual(store.calls[0], ["session-x"]);
  }
});

test("a Gemini entry saved without an id restarts fresh instead of adopting a later conversation", async () => {
  // A conversation was created in its folder while Athena was closed.
  const store = discoverFrom("conv-created-while-closed");
  const unsaved = entry("gemini-unsaved", "gemini");
  assert.equal(await restoreResumeSessionId(unsaved, [unsaved], new Set(), store), null);
  assert.deepEqual(store.calls, []);
});

test("a saved id is resumed only while the provider still has it", async () => {
  const saved = entry("gemini-saved", "gemini", "/home/dev/project", { providerSessionId: "conv-1" });
  assert.equal(await restoreResumeSessionId(saved, [saved], new Set(), { sessionExists: async (id) => id === "conv-1" }), "conv-1");
  assert.equal(await restoreResumeSessionId(saved, [saved], new Set(), { sessionExists: async () => false }), null);
  // Kinds whose saved ids are trusted as they are.
  const grok = entry("grok-saved", "grok", "/home/dev/project", { providerSessionId: "g-1" });
  assert.equal(await restoreResumeSessionId(grok, [grok], new Set(), {}), "g-1");
});

test("a discovered id is bound only to a running pane without one, and only once", () => {
  const running = { status: "running", providerSessionId: null };
  assert.equal(canBindDiscoveredSession(running, "s-1", new Set()), true);
  assert.equal(canBindDiscoveredSession(running, "s-1", new Set(["s-1"])), false, "another pane bound it first");
  assert.equal(canBindDiscoveredSession({ status: "failed", providerSessionId: null }, "s-1", new Set()), false);
  assert.equal(canBindDiscoveredSession({ status: "exited", providerSessionId: null }, "s-1", new Set()), false);
  assert.equal(canBindDiscoveredSession({ status: "running", providerSessionId: "s-0" }, "s-1", new Set()), false);
});

test("one missing saved identity is deferred without blocking independent restore entries", () => {
  const missing = entry("missing", "claude", "/home/dev/project", { providerSessionId: "deleted-session" });
  const valid = entry("valid", "codex", "/home/dev/project", { resumeSessionId: "valid-session" });
  const legacy = entry("legacy", "codex");

  const decisions = [
    hasMissingSavedRestoreIdentity(missing, null),
    hasMissingSavedRestoreIdentity(valid, "valid-session"),
    hasMissingSavedRestoreIdentity(legacy, null),
  ];
  assert.deepEqual(decisions, [true, false, false]);
  assert.deepEqual(
    [missing, valid, legacy].filter((_item, index) => !decisions[index]).map((item) => item.id),
    ["valid", "legacy"],
  );
});

test("restore crash-loop evidence clears only after PTY shutdown beats the quit deadline", () => {
  assert.equal(shouldConfirmEmbeddedTerminalRestoreShutdown(true, true), true);
  assert.equal(shouldConfirmEmbeddedTerminalRestoreShutdown(true, false), false);
  assert.equal(shouldConfirmEmbeddedTerminalRestoreShutdown(false, true), false);
});

test("claude project path candidates include current and legacy encodings", () => {
  const projectsDir = path.join(path.sep, "home", "dev", ".claude", "projects");
  const project = path.join(path.sep, "home", "dev", "My Project");
  assert.deepEqual(
    claudeProjectPathCandidates(projectsDir, project),
    [
      path.join(projectsDir, encodeResolvedClaudeProjectPath(path.resolve(project))),
      path.join(projectsDir, legacyClaudeEncoding(project)),
    ],
  );
});

// Regression for issue #173: the primary encoding must match Claude Code's real
// cwd algorithm (replace every non-alphanumeric char with "-") rather than the
// old encoder that stripped ":" and collapsed/kept "."/separator runs. These
// use literal expected names (not a re-implemented encoder) so the production
// helper is pinned to the directory Claude actually creates on disk.
test("claude project path encoding matches Claude's real on-disk encoding", () => {
  // "." must become "-" (e.g. domain-named dirs like example.com), not be kept.
  assert.equal(encodeResolvedClaudeProjectPath("/home/dev/example.com"), "-home-dev-example-com");

  // A ":" anywhere must become "-" (the Windows drive-letter case generalised),
  // not be stripped. Old encoder produced "-home-dev-weirddir".
  assert.equal(encodeResolvedClaudeProjectPath("/home/dev/weird:dir"), "-home-dev-weird-dir");

  // Adjacent separators must NOT be collapsed: each char maps one-to-one.
  // Old encoder collapsed the run to a single "-": "-home-dev-foo-bar".
  assert.equal(encodeResolvedClaudeProjectPath("/home/dev/foo - bar"), "-home-dev-foo---bar");
});

// The headline symptom from issue #173: a Windows drive-letter path. The encoder
// receives a resolved workspace path, so exercise the same production helper
// with the directory Claude creates on Windows ("C:\\" -> "C--").
test("claude encoding turns a Windows drive-letter colon into a double dash", () => {
  assert.equal(
    encodeResolvedClaudeProjectPath("C:\\Users\\dev\\Project"),
    "C--Users-dev-Project",
  );
});

test("codex session discovery reads native jsonl metadata for the selected workspace", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-codex-sessions-"));
  const workspace = path.join(root, "workspace");
  const sessions = path.join(root, "sessions", "2026", "05", "31");
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(
    path.join(sessions, "rollout.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { id: "codex-session-1", cwd: workspace } }),
      JSON.stringify({ type: "turn_context", payload: { cwd: workspace, model: "gpt-5" } }),
    ].join("\n"),
  );

  const sessionId = await codexSessionIdForWorkspace(path.join(root, "sessions"), workspace, Date.now() - 5_000);

  assert.equal(sessionId, "codex-session-1");
});

test("codex session discovery ignores other workspaces and old files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-codex-sessions-"));
  const workspace = path.join(root, "workspace");
  const otherWorkspace = path.join(root, "other");
  const sessions = path.join(root, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const oldFile = path.join(sessions, "old.jsonl");
  const otherFile = path.join(sessions, "other.jsonl");
  const currentFile = path.join(sessions, "current.jsonl");
  await fs.writeFile(oldFile, JSON.stringify({ type: "session_meta", payload: { id: "old-session", cwd: workspace } }));
  await fs.utimes(oldFile, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000));
  await fs.writeFile(otherFile, JSON.stringify({ type: "session_meta", payload: { id: "other-session", cwd: otherWorkspace } }));
  await fs.writeFile(currentFile, JSON.stringify({ type: "session_meta", payload: { id: "current-session", cwd: workspace } }));

  const sessionId = await codexSessionIdForWorkspace(sessions, workspace, Date.now() - 5_000);

  assert.equal(sessionId, "current-session");
});

test("codex session discovery does not select nested workspace sessions", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-codex-sessions-"));
  const workspace = path.join(root, "workspace");
  const nestedWorkspace = path.join(workspace, "nested");
  const sessions = path.join(root, "sessions");
  await fs.mkdir(nestedWorkspace, { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
  const rootFile = path.join(sessions, "root.jsonl");
  const nestedFile = path.join(sessions, "nested.jsonl");
  await fs.writeFile(rootFile, JSON.stringify({ type: "session_meta", payload: { id: "root-session", cwd: workspace } }));
  await fs.writeFile(nestedFile, JSON.stringify({ type: "session_meta", payload: { id: "nested-session", cwd: nestedWorkspace } }));
  await fs.utimes(rootFile, new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));
  await fs.utimes(nestedFile, new Date(), new Date());

  const sessionId = await codexSessionIdForWorkspace(sessions, workspace, Date.now() - 5_000);

  assert.equal(sessionId, "root-session");
});

test("codex session discovery skips session ids already attached to other live terminals", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-codex-sessions-"));
  const workspace = path.join(root, "workspace");
  const sessions = path.join(root, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(
    path.join(sessions, "claimed.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: "claimed-session", cwd: workspace } }),
  );
  await fs.writeFile(
    path.join(sessions, "own.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: "own-session", cwd: workspace } }),
  );

  const excluded = await codexSessionIdForWorkspace(sessions, workspace, Date.now(), new Set(["claimed-session"]));
  assert.equal(excluded, "own-session");

  const bothExcluded = await codexSessionIdForWorkspace(sessions, workspace, Date.now(), new Set(["claimed-session", "own-session"]));
  assert.equal(bothExcluded, null);
});

// Issue #137: a long-running neighbor pane's session file has a fresh mtime
// on every turn, but its creation time predates the new pane's spawn. The
// selector must key off creation time, not recency of modification.
test("selectDiscoveredSessionId ignores sessions created before the spawn window", () => {
  const spawnedAtMs = Date.parse("2026-06-10T16:00:00.000Z");
  const picked = selectDiscoveredSessionId(
    [
      { id: "busy-neighbor", createdMs: spawnedAtMs - 60_000 },
      { id: "own-session", createdMs: spawnedAtMs + 2_000 },
    ],
    spawnedAtMs,
  );
  assert.equal(picked, "own-session");
});

test("selectDiscoveredSessionId prefers the session created closest to the spawn", () => {
  const spawnedAtMs = Date.parse("2026-06-10T16:00:00.000Z");
  const picked = selectDiscoveredSessionId(
    [
      { id: "sibling-spawned-later", createdMs: spawnedAtMs + 9_000 },
      { id: "own-session", createdMs: spawnedAtMs + 1_000 },
      { id: "pre-window", createdMs: spawnedAtMs - 11_000 },
    ],
    spawnedAtMs,
  );
  assert.equal(picked, "own-session");
});

test("selectDiscoveredSessionId excludes ids bound to other terminals before ranking", () => {
  const spawnedAtMs = Date.parse("2026-06-10T16:00:00.000Z");
  const picked = selectDiscoveredSessionId(
    [
      { id: "closest-but-claimed", createdMs: spawnedAtMs + 1_000 },
      { id: "own-session", createdMs: spawnedAtMs + 4_000 },
    ],
    spawnedAtMs,
    new Set(["closest-but-claimed"]),
  );
  assert.equal(picked, "own-session");
});

test("effectiveCreationMs uses birthtime when present and never exceeds mtime", () => {
  assert.equal(effectiveCreationMs({ birthtimeMs: 1_000, mtimeMs: 5_000 }), 1_000);
  // Backdated mtime (e.g. utimes in tests or file copies) caps the estimate.
  assert.equal(effectiveCreationMs({ birthtimeMs: 5_000, mtimeMs: 1_000 }), 1_000);
  // Filesystems without birthtime report 0; fall back to mtime.
  assert.equal(effectiveCreationMs({ birthtimeMs: 0, mtimeMs: 5_000 }), 5_000);
});

test("openCodeDatabaseCandidates matches release and channel-suffixed database names", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-opencode-data-"));
  for (const name of ["opencode.db", "opencode-.db", "opencode-dev.db", "opencode.db-wal", "opencode.db-shm", "other.db", "notes.txt"]) {
    await fs.writeFile(path.join(dataDir, name), "");
  }

  assert.deepEqual(
    openCodeDatabaseCandidates(dataDir).map((dbPath) => path.basename(dbPath)),
    ["opencode-.db", "opencode-dev.db", "opencode.db"],
  );
  assert.deepEqual(openCodeDatabaseCandidates(path.join(dataDir, "missing")), []);
});

test("openCodeSessionCandidates keeps only rows for the selected workspace", () => {
  const workspace = path.join(path.sep, "home", "dev", "project");
  const candidates = openCodeSessionCandidates([
    ["ses_own", workspace, 2_000],
    ["ses_other", path.join(path.sep, "home", "dev", "other"), 3_000],
    ["ses_string_time", workspace, "4000"],
    [null, workspace, 5_000],
    ["ses_no_directory", null, 6_000],
  ], workspace);

  assert.deepEqual(candidates, [
    { id: "ses_own", createdMs: 2_000 },
    { id: "ses_string_time", createdMs: 4_000 },
  ]);
});

test("opencode session discovery finds the session created by this spawn", async (t) => {
  if (!(await hasPython())) return t.skip("no sqlite driver (node:sqlite or python3) is available");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-opencode-db-"));
  const workspace = path.join(root, "workspace");
  const dbPath = path.join(root, "opencode-.db");
  const spawnedAtMs = Date.now();
  await createOpenCodeDb(dbPath, [
    ["ses_old", workspace, spawnedAtMs - 60_000],
    ["ses_own", workspace, spawnedAtMs + 2_000],
    ["ses_other_workspace", path.join(root, "other"), spawnedAtMs + 1_000],
  ]);

  assert.equal(await openCodeSessionIdForWorkspace([dbPath], workspace, spawnedAtMs), "ses_own");
  assert.equal(await openCodeSessionIdForWorkspace([dbPath], workspace, spawnedAtMs, new Set(["ses_own"])), null);
  assert.equal(await openCodeSessionExists([dbPath], "ses_own"), true);
  assert.equal(await openCodeSessionExists([dbPath], "ses_deleted"), false);
  assert.equal(await openCodeSessionExists([path.join(root, "missing.db")], "ses_own"), false);
});

function localDayPath(root, ms) {
  const date = new Date(ms);
  return path.join(root, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0"));
}

test("codex discovery covers the local and UTC days of the spawn window, including midnight rollover", () => {
  const sessions = path.join(path.sep, "home", "dev", ".codex", "sessions");
  const now = new Date(2026, 8, 30, 0, 0, 5).getTime();
  const since = now - 60_000;
  const directories = codexDatedSessionDirectories(sessions, since, now);
  assert.ok(directories.includes(localDayPath(sessions, since)), "yesterday (local) is scanned across midnight");
  assert.ok(directories.includes(localDayPath(sessions, now)), "today (local) is scanned");
  assert.ok(directories.length <= 4, "only local + UTC calendar days of the window are listed");
  assert.equal(allDatedFolders(directories), true);
  // Restores of old entries (wide windows) fall back to the bounded walk.
  assert.equal(codexDatedSessionDirectories(sessions, now - 10 * 24 * 60 * 60 * 1000, now), null);
});

function allDatedFolders(directories) {
  return directories.every((directory) => /[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}$/.test(directory));
}

test("codex discovery lists today's dated folder instead of walking the whole history", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-codex-dated-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sessions = path.join(root, "sessions");
  const now = Date.now();
  const workspace = path.join(root, "workspace");
  const oldDay = path.join(sessions, "2020", "01", "01");
  const today = localDayPath(sessions, now);
  await fs.mkdir(oldDay, { recursive: true });
  await fs.mkdir(today, { recursive: true });
  // Same workspace, freshly written, but filed under an old day: a full walk
  // would consider it; dated discovery must not even list it.
  await fs.writeFile(path.join(oldDay, "stale.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "stale-folder", cwd: workspace } }));

  assert.deepEqual(await codexDiscoveryFiles(sessions, now - 10_000, now), []);
  assert.equal(await codexSessionIdForWorkspace(sessions, workspace, now - 5_000), null);

  await fs.writeFile(path.join(today, "rollout-today.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "today-session", cwd: workspace } }));
  assert.deepEqual((await codexDiscoveryFiles(sessions, now - 10_000, now)).map((file) => path.basename(file)), ["rollout-today.jsonl"]);
  assert.equal(await codexSessionIdForWorkspace(sessions, workspace, now - 5_000), "today-session");

  // A wide window (restore of an old entry) keeps the bounded most-recent walk.
  const wide = (await codexDiscoveryFiles(sessions, now - 30 * 24 * 60 * 60 * 1000, now)).map((file) => path.basename(file)).sort();
  assert.deepEqual(wide, ["rollout-today.jsonl", "stale.jsonl"]);
});

test("codex discovery walks flat and unknown layouts", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-codex-flat-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "nested"), { recursive: true });
  await fs.writeFile(path.join(root, "a.jsonl"), "{}");
  await fs.writeFile(path.join(root, "nested", "b.jsonl"), "{}");
  const files = (await codexDiscoveryFiles(root, Date.now() - 10_000, Date.now())).map((file) => path.basename(file)).sort();
  assert.deepEqual(files, ["a.jsonl", "b.jsonl"]);
});

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

test("readLeadingLines returns exactly what one prefix read split into lines would", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-leading-lines-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const random = seededRandom(0x5eed);
  // Multibyte characters and bare "\r" make chunk boundaries and CRLF pairs
  // the interesting cases.
  const pieces = ["a", "é", "😀", "{\"k\":1}", " ", "\r"];
  for (let fileIndex = 0; fileIndex < 8; fileIndex += 1) {
    const lines = [];
    const lineCount = fileIndex === 0 ? 0 : Math.floor(random() * 300);
    for (let index = 0; index < lineCount; index += 1) {
      const length = Math.floor(random() ** 3 * 4000);
      let line = "";
      while (line.length < length) line += pieces[Math.floor(random() * pieces.length)];
      lines.push(random() < 0.1 ? "" : line);
    }
    const ending = random() < 0.5 ? "\n" : "\r\n";
    const text = lines.join(ending) + (random() < 0.5 ? ending : "");
    const filePath = path.join(root, `file-${fileIndex}.jsonl`);
    await fs.writeFile(filePath, text);
    const size = Buffer.byteLength(text);
    for (const maxBytes of [1, 100, 5_000, 40_000, 512_000]) {
      const prefix = await readFilePrefix(filePath, maxBytes);
      for (const [separator, dropEmpty] of [["\n", true], ["\n", false], [/\r?\n/, true], [/\r?\n/, false]]) {
        for (const maxLines of [1, 7, 120, 240, Number.POSITIVE_INFINITY]) {
          const expected = prefix.split(separator).filter((line) => !dropEmpty || line).slice(0, maxLines);
          for (const options of [{ initialBytes: 64 }, { initialBytes: 64, size }, {}]) {
            const { lines: actual } = await readLeadingLines(filePath, { maxBytes, maxLines, separator, dropEmpty, ...options });
            assert.deepEqual(actual, expected, `file ${fileIndex}, maxBytes ${maxBytes}, maxLines ${maxLines}, ${String(separator)}, dropEmpty ${dropEmpty}, ${JSON.stringify(options)}`);
          }
        }
      }
    }
  }
});

test("readLeadingLines stops reading once the needed lines are available", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-leading-bytes-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "long.jsonl");
  await fs.writeFile(filePath, Array.from({ length: 20_000 }, (_unused, index) => JSON.stringify({ index })).join("\n"));
  const window = await readLeadingLines(filePath, { maxBytes: 512_000, maxLines: 120, separator: "\n", dropEmpty: true });
  assert.equal(window.lines.length, 120);
  assert.equal(window.bytesRead, 32 * 1024, "120 short lines fit in the first 32 KiB read");
  const found = await readLeadingLines(filePath, {
    maxBytes: 512_000,
    maxLines: 240,
    separator: "\n",
    dropEmpty: false,
    initialBytes: 1024,
    enough: (lines) => lines.some((line) => line.includes("\"index\":3")),
  });
  assert.equal(found.bytesRead, 1024);
});

test("readTrailingLines returns the complete lines at the end of a file, intact", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-trailing-lines-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lines = Array.from({ length: 50 }, (_unused, index) => `línea ${index} 😀 ${"é".repeat(index)}`);
  for (const ending of ["\n", "\r\n"]) {
    const text = lines.join(ending) + ending;
    const filePath = path.join(root, `file-${ending.length}.jsonl`);
    await fs.writeFile(filePath, text);
    const size = Buffer.byteLength(text);
    assert.deepEqual(await readTrailingLines(filePath, size), { lines, fromStart: true, bytesRead: size });
    assert.deepEqual((await readTrailingLines(filePath, size * 2)).lines, lines);
    for (let maxBytes = 1; maxBytes < size; maxBytes += 37) {
      const tail = await readTrailingLines(filePath, maxBytes);
      assert.equal(tail.fromStart, false);
      const kept = tail.lines.length;
      assert.deepEqual(tail.lines, lines.slice(lines.length - kept), `maxBytes ${maxBytes}`);
      // Every line that fits whole in the window is returned, and nothing more.
      const fits = (count) => count === 0 || Buffer.byteLength(lines.slice(lines.length - count).join(ending) + ending) <= maxBytes;
      assert.equal(fits(kept), true, `maxBytes ${maxBytes}`);
      assert.equal(kept === lines.length || !fits(kept + 1), true, `maxBytes ${maxBytes}`);
    }
  }
  const unterminated = path.join(root, "unterminated.jsonl");
  await fs.writeFile(unterminated, "first\nsecond\nhalf-writ");
  assert.deepEqual((await readTrailingLines(unterminated, 1024)).lines, ["first", "second", "half-writ"]);
});

async function hasPython() {
  if (await nodeSqlite()) return true;
  try {
    await execFileAsync("python3", ["-c", "import sqlite3"]);
    return true;
  } catch {
    return false;
  }
}

async function nodeSqlite() {
  try {
    return process.getBuiltinModule?.("node:sqlite") ?? null;
  } catch {
    return null;
  }
}

async function createOpenCodeDb(dbPath, rows) {
  const sqlite = await nodeSqlite();
  if (sqlite) {
    const database = new sqlite.DatabaseSync(dbPath);
    try {
      database.exec("create table session (id text primary key, directory text, project_id text, time_created integer)");
      database.exec("create table project (id text primary key, worktree text)");
      const insert = database.prepare("insert into session (id, directory, project_id, time_created) values (?, ?, null, ?)");
      for (const row of rows) insert.run(...row);
    } finally {
      database.close();
    }
    return;
  }
  const script = [
    "import json, sqlite3, sys",
    "con = sqlite3.connect(sys.argv[1])",
    "con.execute('create table session (id text primary key, directory text, project_id text, time_created integer)')",
    "con.execute('create table project (id text primary key, worktree text)')",
    "con.executemany('insert into session (id, directory, project_id, time_created) values (?, ?, null, ?)', json.loads(sys.argv[2]))",
    "con.commit()",
  ].join("\n");
  await execFileAsync("python3", ["-c", script, dbPath, JSON.stringify(rows)]);
}

function legacyClaudeEncoding(workspace) {
  return path.resolve(workspace).replace(/:/g, "").replace(/[\\/]/g, "-");
}

import { isDefaultTitle, omitPaneHeader, taskTitle } from "../dist-electron/terminal-titles.js";
import { mergeHeader, nativeHeader } from "../dist-electron/pane-header.js";

test("the first task produces a compact, stable heading without launch instructions", () => {
  assert.equal(taskTitle("Hola, ¿puedes arreglar el desplazamiento de Codex? Gracias."), "Arreglar el desplazamiento de Codex");
  assert.equal(taskTitle("# Athena Task\nWorkspace: /work\nTask: Revisar el modo Orquestador\n\nContext"), "Revisar el modo Orquestador");
  assert.equal(taskTitle("Please fix terminal scrolling. Then add tests."), "Fix terminal scrolling");
  assert.equal(taskTitle("/help"), undefined);
  assert.equal(taskTitle("# Athena Tools\nWorkspace: /work"), undefined);
  assert.equal(taskTitle("https://example.test/secret?token=abc"), undefined);
  assert.ok(taskTitle("Organizar bien el trabajo pendiente en este nuevo proyecto de pruebas").split(" ").length <= 7);
  assert.equal(isDefaultTitle("claude", "Claude Resume"), true);
  assert.equal(isDefaultTitle("codex", "Codex Builder"), true);
  assert.equal(isDefaultTitle("codex", "My project"), false);
});

test("pane metadata keeps the first task, honors a racing rename and ignores stale completions", () => {
  const title = mergeHeader(undefined, { title: "First request" });
  assert.equal(mergeHeader(title, { title: "Second request" }), title);
  const completed = mergeHeader(title, { completedAt: 12345 });
  assert.equal(mergeHeader(completed, { completedAt: 12344 }), completed);
  assert.equal(mergeHeader(completed, {}).completedAt, 12345);
  const renamed = { renamed: true, completedAt: 12345 };
  assert.equal(mergeHeader(renamed, { title: "Late automatic title" }), renamed);
  assert.deepEqual(mergeHeader(renamed, {}, 12346), { ...renamed, completedAt: 12346, title: undefined });
  assert.equal(mergeHeader(completed, { completedAt: 12347 }, 99999).completedAt, 12347);
});

test("pane captions stay out of agent tool results without changing unrelated headers", () => {
  const pane = entry("a", "codex");
  const payload = { terminals: [{ ...pane, working: true, orchestratorWorker: true, header: { title: "Short task", completedAt: 12345 } }], header: "keep me" };
  assert.deepEqual(JSON.parse(JSON.stringify(payload, omitPaneHeader)), { terminals: [pane], header: "keep me" });
});

test("old and malformed captions stay restorable, and saved title and time round-trip", () => {
  const pane = entry("a", "codex");
  const header = { title: "Check project status", completedAt: Date.now() };
  assert.deepEqual(restorableTerminalFromJson({ ...pane, header }), { ...pane, header });
  assert.deepEqual(restorableTerminalFromJson({ ...pane, header: { title: {} } }), pane);
  assert.deepEqual(restorableTerminalFromJson({ ...pane, header: { completedAt: "yesterday" } }), pane);
  assert.deepEqual(restorableTerminalFromJson(pane), pane);
});

test("Claude and Grok load the first actual request, ignoring tool calls, partial writes and mtime", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "header-files-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const workspace = path.resolve(home, "work");
  const dir = claudeProjectPathCandidates(path.join(home, ".claude", "projects"), workspace)[0];
  const timestamp = "2026-01-03T11:04:30Z";
  const claude = { kind: "claude", providerSessionId: "abc", workspace };
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "abc.jsonl");
  await fs.writeFile(file, [
    { isMeta: true, message: { role: "user", content: "Ignore this" } },
    { message: { role: "user", content: [{ type: "text", text: "Reparar el filtro de proyectos" }] } },
    { message: { role: "assistant", stop_reason: "tool_use" }, timestamp },
  ].map(row => JSON.stringify(row) + "\n").join(""));
  assert.deepEqual(await nativeHeader(claude, home), { title: "Reparar el filtro de proyectos" });
  await fs.appendFile(file, JSON.stringify({ timestamp, message: { role: "assistant", stop_reason: "end_turn" } }) + '\n{"message":');
  assert.equal((await nativeHeader(claude, home)).completedAt, Date.parse(timestamp));
  const grokDir = path.join(home, ".grok", "sessions", encodeURIComponent(workspace), "abc");
  await fs.mkdir(grokDir, { recursive: true });
  await fs.writeFile(path.join(grokDir, "chat_history.jsonl"), [
    { type: "user", content: "Check project status" }, { type: "assistant", timestamp, content: "OK" },
  ].map(row => JSON.stringify(row) + "\n").join(""));
  assert.deepEqual(await nativeHeader({ ...claude, kind: "grok" }, home), { title: "Check project status", completedAt: Date.parse(timestamp) });
  assert.deepEqual(await nativeHeader({ ...claude, providerSessionId: "../other" }, home), {});
});

test("a discovered Codex pane gets its completion even before the SQLite index is ready", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "header-rollout-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const workspace = path.join(home, "work");
  const sessions = path.join(home, ".codex", "sessions");
  const id = "unindexed-01";
  const pane = { workspace, providerSessionId: id, kind: "codex" };
  const timestamp = "2026-03-04T14:07:00.000Z";
  await fs.mkdir(sessions, { recursive: true });
  const file = path.join(sessions, "rollout-" + id + ".jsonl");
  await fs.writeFile(file, [
    { type: "session_meta", payload: { id, cwd: workspace } },
    { type: "event_msg", payload: { type: "user_message", message: "Verify project build" } },
    { type: "event_msg", payload: { type: "task_complete" }, timestamp },
  ].map(row => JSON.stringify(row) + "\n").join(""));
  assert.equal(await codexSessionIdForWorkspace(sessions, workspace, Date.now() - 5000), id);
  const header = await nativeHeader(pane, home);
  assert.equal(header.title, "Verify project build");
  assert.equal(header.completedAt, Date.parse(timestamp));
  assert.equal((await nativeHeader({ ...pane, workspace: home }, home)).title, undefined);
  assert.equal((await nativeHeader({ ...pane, providerSessionId: "01" }, home)).title, undefined);
  assert.equal((await nativeHeader(pane, path.join(home, "different-home"))).title, undefined);
  const later = "2026-03-04T15:07:00.000Z";
  await fs.appendFile(file, JSON.stringify({
    type: "event_msg", payload: { type: "task_complete", last_agent_message: "x".repeat(90_000) }, timestamp: later,
  }) + "\n");
  assert.equal((await nativeHeader({ ...pane, header }, home)).completedAt, Date.parse(later));
});

test("pane titles stop before inline private values and avoid exposing quoted paths", () => {
  assert.equal(taskTitle("Configura token: valor-privado en las pruebas"), "Configura");
  assert.equal(taskTitle("Arregla el login con contraseña = prueba-privada"), "Arregla el login");
  assert.equal(taskTitle('Review "C:\\Private Data\\Project notes.txt" before launch'), "Review before launch");
  assert.equal(taskTitle("Revisar el contador de tokens de Codex"), "Revisar el contador de tokens de Codex");
});

test("Codex, Gemini and OpenCode consult only the matching local session", async (t) => {
  const sqlite = await nodeSqlite();
  if (!sqlite) return t.skip("fixture needs node:sqlite");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "header-index-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  async function database(name, create, insert, args) {
    const file = path.join(home, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const db = new sqlite.DatabaseSync(file);
    try { db.exec(create); db.prepare(insert).run(...args); } finally { db.close(); }
  }
  const timestamp = "2026-03-04T14:07:00.000Z";
  const pane = { workspace: home, providerSessionId: "abc" };
  const file = path.join(home, ".codex", "sessions", "rollout-abc.jsonl");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, [
    { type: "event_msg", payload: { type: "user_message", message: "# Athena Tools\nWorkspace: /work" } },
    { type: "event_msg", payload: { type: "user_message", message: "Please fix the scrolling behavior" } },
    { type: "event_msg", payload: { type: "task_complete" }, timestamp },
    { type: "event_msg", payload: { type: "task_started" }, timestamp: "2026-03-04T15:00:00Z" },
    { type: "event_msg", payload: { type: "turn_aborted" }, timestamp: "2026-03-04T15:01:00Z" },
  ].map(row => JSON.stringify(row) + "\n").join(""));
  await database(".codex/state_5.sqlite", "create table threads (id, rollout_path, title, first_user_message)",
    "insert into threads values ('abc', ?, null, ?)", [file, "# Athena Tools"]);
  const interrupted = await nativeHeader({ ...pane, kind: "codex" }, home);
  assert.equal(interrupted.title, "Fix the scrolling behavior");
  assert.equal(interrupted.interruptedAt, Date.parse("2026-03-04T15:01:00Z"));
  assert.equal(interrupted.completedAt, Date.parse(timestamp));
  await database(".gemini/antigravity-cli/conversation_summaries.db",
    "create table conversation_summaries (conversation_id, title, workspace_uris, last_modified_time, last_user_input_time)",
    "insert into conversation_summaries values ('abc', ?, '[]', 100, 90)", ["Revisar el diseño"]);
  assert.deepEqual(await nativeHeader({ ...pane, kind: "gemini" }, home), { title: "Revisar el diseño" });
  await database(".local/share/opencode/opencode.db",
    "create table session (id, title); insert into session values ('abc', 'Check agent logs'); create table message (session_id, time_created, data)",
    "insert into message values ('abc', 10, ?)", [JSON.stringify({ role: "assistant", finish: "stop", time: { completed: Date.parse(timestamp) } })]);
  assert.deepEqual(await nativeHeader({ ...pane, kind: "opencode" }, home), { title: "Check agent logs", completedAt: Date.parse(timestamp) });
});
