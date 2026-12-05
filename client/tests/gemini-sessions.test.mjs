import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  GEMINI_LAUNCH_WINDOW_MS,
  geminiCompetitors,
  geminiConversationExists,
  geminiConversationIdForPane,
  GeminiConversationWatcher,
  geminiHistoryFolders,
  geminiStateSignature,
  geminiTimeMs,
  geminiWorkspacePaths,
  parseGeminiHistoryLines,
  readGeminiSummaries,
  runGeminiDiscovery,
  selectGeminiConversation,
} from "../dist-electron/gemini-sessions.js";
import { effectiveCreationMs } from "../dist-electron/terminal-restore-policy.js";

const sqlite = (() => {
  try {
    return process.getBuiltinModule?.("node:sqlite") ?? null;
  } catch {
    return null;
  }
})();
const needsSqlite = sqlite ? {} : { skip: "node:sqlite is not available" };

// ---------------------------------------------------------------------------
// Ownership: a pane takes a conversation only with evidence that it started it.
// ---------------------------------------------------------------------------

const HERE = path.join(path.sep, "work", "project");
const ELSEWHERE = path.join(path.sep, "work", "other");

function pane(id, overrides = {}) {
  return { id, workspace: HERE, running: true, bound: false, spawnedAtMs: 0, launchedWithPrompt: false, submitsMs: [], ...overrides };
}

function here(id, createdMs) {
  return { id, createdMs, inWorkspace: true };
}

test("an empty pane never takes a conversation another pane's launch prompt started", () => {
  // A has been open a minute, with no task and no Enter. B opens in the same folder with a task and starts the only conversation.
  const a = pane("a", { spawnedAtMs: 0 });
  const b = pane("b", { spawnedAtMs: 60_000, launchedWithPrompt: true });
  const candidates = [here("conv-b", 60_500)];
  assert.deepEqual(selectGeminiConversation(candidates, a, [b]), { sessionId: null, unresolved: false });
  assert.deepEqual(selectGeminiConversation(candidates, b, [a]), { sessionId: "conv-b", unresolved: false });
});

test("an empty pane never takes a conversation started outside Athena in its folder", () => {
  const a = pane("a", { spawnedAtMs: 0 });
  assert.deepEqual(selectGeminiConversation([here("conv-outside", 30_000)], a), { sessionId: null, unresolved: false });
});

test("an Enter sent to a pane right before a conversation starts makes it that pane's", () => {
  const a = pane("a", { submitsMs: [20_000] });
  const b = pane("b", { spawnedAtMs: 1_000, submitsMs: [9_000] });
  const candidates = [here("conv-b", 9_004), here("conv-a", 20_003)];
  assert.equal(selectGeminiConversation(candidates, a, [b]).sessionId, "conv-a");
  assert.equal(selectGeminiConversation(candidates, b, [a]).sessionId, "conv-b");
  // An Enter after the conversation started cannot have started it.
  assert.equal(selectGeminiConversation([here("conv-early", 19_000)], a).sessionId, null);
  // Neither can one long before it.
  assert.equal(selectGeminiConversation([here("conv-late", 40_000)], a).sessionId, null);
});

test("a launch prompt only explains a conversation that starts soon after its pane", () => {
  const launched = pane("a", { spawnedAtMs: 10_000, launchedWithPrompt: true });
  assert.equal(selectGeminiConversation([here("conv", 12_000)], launched).sessionId, "conv");
  assert.equal(selectGeminiConversation([here("before", 9_000)], launched).sessionId, null);
  assert.equal(selectGeminiConversation([here("later", 10_000 + GEMINI_LAUNCH_WINDOW_MS + 1)], launched).sessionId, null);
});

test("a grid of task panes in one folder stays pending rather than guessing", () => {
  // Four panes launched with tasks 750 ms apart, each starting a conversation about two seconds later.
  const grid = [0, 750, 1_500, 2_250].map((spawnedAtMs, index) => pane(`p${index}`, { spawnedAtMs, launchedWithPrompt: true }));
  const candidates = [2_000, 2_900, 3_400, 4_300].map((createdMs, index) => here(`conv-${index}`, createdMs));
  for (const self of grid) {
    assert.deepEqual(selectGeminiConversation(candidates, self, grid.filter((other) => other !== self)), { sessionId: null, unresolved: true }, self.id);
  }
  // In a folder agy asks to trust, the Enter that accepts it in each pane right before its conversation starts settles it.
  const trusted = grid.map((self, index) => ({ ...self, submitsMs: [candidates[index].createdMs - 40] }));
  for (const [index, self] of trusted.entries()) {
    assert.equal(selectGeminiConversation(candidates, self, trusted.filter((other) => other !== self)).sessionId, `conv-${index}`);
  }
});

test("once a neighbour is bound, the remaining pane's evidence is enough", () => {
  const first = pane("first", { spawnedAtMs: 0, launchedWithPrompt: true });
  const second = pane("second", { spawnedAtMs: 750, launchedWithPrompt: true });
  const candidates = [here("conv-1", 2_000), here("conv-2", 2_900)];
  assert.equal(selectGeminiConversation(candidates, second, [first]).sessionId, null);
  // first went on to bind conv-1 (its Enter, say): bound panes no longer compete, and conv-1 is excluded.
  assert.deepEqual(selectGeminiConversation(candidates, second, [], new Set(["conv-1"])), { sessionId: "conv-2", unresolved: false });
});

test("only running, unbound Gemini panes of the same folder compete", () => {
  const self = pane("self", { workspace: "C:\\Work\\Project" });
  const all = [
    self,
    pane("same-folder", { workspace: "c:/work/project/" }),
    pane("other-folder", { workspace: "C:\\Work\\Other" }),
    pane("failed", { workspace: "C:\\Work\\Project", running: false }),
    pane("bound", { workspace: "C:\\Work\\Project", bound: true }),
  ];
  assert.deepEqual(geminiCompetitors(all, self).map((competitor) => competitor.id), ["same-folder"]);
});

test("an Enter in a pane of another folder, or in a failed pane, does not unsettle this pane's conversation", () => {
  const self = pane("a", { spawnedAtMs: 0, launchedWithPrompt: true, workspace: HERE });
  const otherFolder = pane("b", { workspace: ELSEWHERE, submitsMs: [1_999] });
  const failed = pane("c", { running: false, submitsMs: [1_999] });
  const competitors = geminiCompetitors([self, otherFolder, failed], self);
  assert.equal(selectGeminiConversation([here("conv-a", 2_000)], self, competitors).sessionId, "conv-a");
});

test("each id-less history line places at most one conversation", () => {
  const entries = parseGeminiHistoryLines([
    JSON.stringify(prompt("/a", 1_000)),
    JSON.stringify(prompt("/b", 1_001)),
    JSON.stringify(prompt("/c", 50_000)),
    JSON.stringify(prompt("/d", 70_000, null, { type: "slash_command" })),
    JSON.stringify(prompt("/e", 90_000, "tagged")),
  ]);
  const folders = geminiHistoryFolders(entries, [
    { id: "db-1004", createdMs: 1_004 },
    { id: "db-1005", createdMs: 1_005 },
    { id: "db-50003", createdMs: 50_003 },
    { id: "db-70002", createdMs: 70_002 },
    { id: "tagged", createdMs: 10 },
  ]);
  // Two first prompts a millisecond apart and two databases: which is which cannot be told, so neither is placed.
  assert.equal(folders.has("db-1004"), false);
  assert.equal(folders.has("db-1005"), false);
  assert.equal(folders.get("db-50003"), "/c");
  assert.equal(folders.has("db-70002"), false, "slash commands do not start conversations");
  assert.equal(folders.get("tagged"), "/e");
  // One line, two databases right after it: the line cannot place both, so it places neither.
  const shared = geminiHistoryFolders(parseGeminiHistoryLines([JSON.stringify(prompt("/a", 1_000))]), [
    { id: "x", createdMs: 1_003 },
    { id: "y", createdMs: 1_006 },
  ]);
  assert.equal(shared.size, 0);
});

test("discovery keeps looking after losing a race, and finds its own conversation", async () => {
  const probes = ["shared", "shared", "own"];
  const attached = [];
  const sessionId = await runGeminiDiscovery({
    isSearching: () => attached.length === 0,
    probe: async () => probes.shift() ?? null,
    // Another pane bound "shared" first.
    attach: (id) => {
      if (id === "shared") return false;
      attached.push(id);
      return true;
    },
    wait: async () => {},
    delayMs: () => 0,
  });
  assert.equal(sessionId, "own");
  assert.deepEqual(attached, ["own"]);
});

test("a pane that stops while discovery probes keeps no late id", async () => {
  let running = true;
  const attached = [];
  const sessionId = await runGeminiDiscovery({
    isSearching: () => running,
    probe: async () => {
      running = false;
      return "late";
    },
    attach: (id) => {
      attached.push(id);
      return true;
    },
    wait: async () => {},
    delayMs: () => 0,
  });
  assert.equal(sessionId, null);
  assert.deepEqual(attached, []);
});

test("discovery waits the fast delays, then the periodic one, until the pane stops", async () => {
  let checks = 0;
  const waits = [];
  await runGeminiDiscovery({
    isSearching: () => checks++ < 3,
    probe: async () => null,
    attach: () => true,
    wait: async (ms) => {
      waits.push(ms);
    },
    delayMs: (attempt) => [5, 10][attempt] ?? 99,
  });
  assert.deepEqual(waits, [5, 10, 99]);
});

// ---------------------------------------------------------------------------
// agy's files.
// ---------------------------------------------------------------------------

// A temporary ~/.gemini/antigravity-cli with the files agy keeps. Never the real one.
async function cliHome(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-gemini-cli-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "conversations"));
  return root;
}

// conversations/<id>.db as agy creates it with a conversation's first message. Returns its creation time.
async function addConversation(home, id, { createdMsAgo = 0 } = {}) {
  const filePath = path.join(home, "conversations", `${id}.db`);
  await fs.writeFile(filePath, "");
  if (createdMsAgo > 0) {
    const old = new Date(Date.now() - createdMsAgo);
    await fs.utimes(filePath, old, old);
  }
  return effectiveCreationMs(await fs.stat(filePath));
}

async function writeHistory(home, entries) {
  await fs.writeFile(path.join(home, "history.jsonl"), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

// One history.jsonl line as agy 1.5 writes it; the prompt that starts a conversation has no conversationId.
function prompt(workspace, timestamp, conversationId = null, extra = {}) {
  return { display: "a prompt", timestamp, workspace, ...(conversationId ? { conversationId } : {}), ...extra };
}

function agyTime(ms) {
  // agy's own format: "2026-12-03 19:30:27.5386686+00:00".
  return `${new Date(ms).toISOString().replace("T", " ").replace("Z", "")}0000+00:00`;
}

function summariesDb(home) {
  const database = new sqlite.DatabaseSync(path.join(home, "conversation_summaries.db"));
  database.exec(`create table conversation_summaries (
    conversation_id text primary key, title text not null default '', preview text not null default '',
    step_count integer not null default 0, last_modified_time datetime not null, workspace_uris text not null,
    status text not null default '', last_user_input_time datetime not null, raw_summary blob)`);
  return database;
}

function addSummary(database, id, folders, { title = "", lastModifiedMs = Date.now() } = {}) {
  database.prepare("insert into conversation_summaries (conversation_id, title, workspace_uris, last_modified_time, last_user_input_time) values (?, ?, ?, ?, ?)")
    .run(id, title, JSON.stringify(folders.map((folder) => (folder.startsWith("file:") ? folder : pathToFileURL(folder).href))), agyTime(lastModifiedMs), agyTime(lastModifiedMs));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A pane opened a second ago in `workspace`; launched with a task unless told otherwise.
function livePane(workspace, overrides = {}) {
  return pane("self", { workspace, spawnedAtMs: Date.now() - 1_000, launchedWithPrompt: true, ...overrides });
}

test("a one-message conversation typed into the pane is found from its id-less first prompt", async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const createdMs = await addConversation(home, "conv-own");
  await writeHistory(home, [prompt(path.join(home, "elsewhere"), createdMs - 60_000), prompt(workspace, createdMs - 3)]);
  const self = livePane(workspace, { launchedWithPrompt: false, submitsMs: [createdMs - 30] });

  assert.deepEqual(await geminiConversationIdForPane(home, self), { sessionId: "conv-own", unresolved: false });
  assert.equal((await geminiConversationIdForPane(home, self, [], new Set(["conv-own"]))).sessionId, null);
  // Typed in another folder: not this pane's.
  assert.equal((await geminiConversationIdForPane(home, { ...self, workspace: path.join(home, "other") })).sessionId, null);
  // Without an Enter or a launch prompt, the pane has no claim on it.
  assert.equal((await geminiConversationIdForPane(home, { ...self, submitsMs: [] })).sessionId, null);
});

test("agy's index places a conversation even with no history line, and wins over history", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  await addConversation(home, "conv-indexed");
  await addConversation(home, "conv-other-folder");
  const database = summariesDb(home);
  addSummary(database, "conv-indexed", [workspace]);
  addSummary(database, "conv-other-folder", [path.join(home, "other")]);
  database.close();
  await writeHistory(home, [prompt(workspace, Date.now(), "conv-other-folder")]);
  const self = livePane(workspace);

  assert.equal((await geminiConversationIdForPane(home, self)).sessionId, "conv-indexed");
});

test("an index row without folders falls back to history", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  await addConversation(home, "conv-own");
  const database = summariesDb(home);
  addSummary(database, "conv-own", []);
  database.close();
  await writeHistory(home, [prompt(workspace, Date.now(), "conv-own")]);

  assert.equal((await geminiConversationIdForPane(home, livePane(workspace))).sessionId, "conv-own");
});

test("an old conversation resumed outside Athena in the same folder is not claimed", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  await addConversation(home, "conv-old", { createdMsAgo: 3 * 24 * 60 * 60 * 1000 });
  const database = summariesDb(home);
  addSummary(database, "conv-old", [workspace]);
  database.close();
  await writeHistory(home, [prompt(workspace, Date.now(), "conv-old")]);

  assert.deepEqual(await geminiConversationIdForPane(home, livePane(workspace, { submitsMs: [Date.now()] })), { sessionId: null, unresolved: false });
});

test("a missing, locked or unexpected index degrades to history without failing", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const createdMs = await addConversation(home, "conv-own");
  await writeHistory(home, [prompt(workspace, createdMs - 2)]);
  const self = livePane(workspace);

  assert.equal((await geminiConversationIdForPane(home, self)).sessionId, "conv-own");

  const dbPath = path.join(home, "conversation_summaries.db");
  const empty = new sqlite.DatabaseSync(dbPath);
  empty.exec("create table something_else (id text)");
  empty.close();
  assert.deepEqual(await readGeminiSummaries(home), new Map());
  assert.equal((await geminiConversationIdForPane(home, self)).sessionId, "conv-own");

  await fs.rm(dbPath);
  const database = summariesDb(home);
  addSummary(database, "conv-own", [path.join(home, "other")]);
  database.exec("begin exclusive");
  try {
    assert.deepEqual(await readGeminiSummaries(home), new Map());
    assert.equal((await geminiConversationIdForPane(home, self)).sessionId, "conv-own");
  } finally {
    database.exec("rollback");
    database.close();
  }
  // Unlocked, the index is read again and wins over history.
  assert.equal((await geminiConversationIdForPane(home, self)).sessionId, null);
});

test("workspace_uris match the pane's folder whatever the drive-letter case or trailing slash", needsSqlite, async (t) => {
  assert.deepEqual(geminiWorkspacePaths("not json"), []);
  assert.deepEqual(geminiWorkspacePaths('["https://example.com/x", 3]'), []);
  const [decoded] = geminiWorkspacePaths('["file:///C:/My%20Projects/app"]');
  assert.match(decoded, /My Projects[\\/]app$/);

  const home = await cliHome(t);
  await addConversation(home, "conv-same");
  await addConversation(home, "conv-other-drive");
  const database = summariesDb(home);
  addSummary(database, "conv-same", ["file:///c:/users/dev/project/"]);
  addSummary(database, "conv-other-drive", ["file:///D:/Users/Dev/Project"]);
  database.close();

  assert.equal((await geminiConversationIdForPane(home, livePane("C:\\Users\\Dev\\Project"))).sessionId, "conv-same");
  assert.equal((await geminiConversationIdForPane(home, livePane("D:/users/dev/project"))).sessionId, "conv-other-drive");
});

test("the watcher reads agy's files again only when they change, and finds a row that appears late", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const database = summariesDb(home);
  await writeHistory(home, [prompt(path.join(home, "elsewhere"), Date.now() - 60_000)]);
  const watcher = new GeminiConversationWatcher(home);
  const self = livePane(workspace);

  assert.equal(await watcher.poll(self), null);
  assert.equal(watcher.reads, 1);
  assert.equal(await watcher.poll(self), null);
  assert.equal(watcher.reads, 1, "nothing changed and nothing pending: nothing read");

  // A conversation started by a launch prompt: no history line, and agy has not indexed it yet.
  await addConversation(home, "conv-launch");
  assert.equal(await watcher.poll(self), null);
  assert.equal(watcher.reads, 2);

  await delay(20);
  addSummary(database, "conv-launch", [workspace]);
  database.close();
  assert.equal(await watcher.poll(self), "conv-launch");
});

test("the watcher reads again after the index unlocks, though no file changed", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  await addConversation(home, "conv-launch");
  const database = summariesDb(home);
  addSummary(database, "conv-launch", [workspace]);
  const watcher = new GeminiConversationWatcher(home);
  const self = livePane(workspace);

  let lockedSignature;
  database.exec("begin exclusive");
  try {
    assert.equal(await watcher.poll(self), null);
    lockedSignature = await geminiStateSignature(home);
  } finally {
    database.exec("rollback");
  }
  database.close();
  assert.equal(await geminiStateSignature(home), lockedSignature, "unlocking changed no file the watcher looks at");
  assert.equal(await watcher.poll(self), "conv-launch");
});

test("the state signature changes when agy adds a conversation", async (t) => {
  const home = await cliHome(t);
  const before = await geminiStateSignature(home);
  assert.equal(await geminiStateSignature(home), before);
  await delay(20);
  await addConversation(home, "conv-new");
  assert.notEqual(await geminiStateSignature(home), before);
});

test("agy's times parse to milliseconds", () => {
  assert.equal(geminiTimeMs("2026-12-03 19:30:27.5386686+00:00"), Date.parse("2026-12-03T19:30:27.538Z"));
  assert.equal(geminiTimeMs("2026-12-03T19:30:27Z"), Date.parse("2026-12-03T19:30:27.000Z"));
  assert.equal(geminiTimeMs("2026-12-03 21:30:27.5+02:00"), Date.parse("2026-12-03T19:30:27.500Z"));
  assert.equal(geminiTimeMs("yesterday"), null);
  assert.equal(geminiTimeMs(1_796_000_000_000), null);
});

test("parseGeminiHistoryLines keeps prompts with a timestamp and marks slash commands", () => {
  assert.deepEqual(parseGeminiHistoryLines([
    JSON.stringify(prompt("/w", 1_000, "c1")),
    JSON.stringify(prompt("/w", 2_000, null, { type: "slash_command" })),
    JSON.stringify({ display: "no timestamp", workspace: "/w", conversationId: "c2" }),
    "[1, 2]",
    "not json",
  ]), [
    { conversationId: "c1", workspace: "/w", timestampMs: 1_000, slashCommand: false },
    { conversationId: null, workspace: "/w", timestampMs: 2_000, slashCommand: true },
  ]);
});

test("gemini conversations exist while agy keeps their database", async (t) => {
  const home = await cliHome(t);
  await addConversation(home, "78975f09-2398-4f17-b7de-af739a55c4c3");
  assert.equal(await geminiConversationExists(home, "78975f09-2398-4f17-b7de-af739a55c4c3"), true);
  assert.equal(await geminiConversationExists(home, "deleted-conversation"), false);
  assert.equal(await geminiConversationExists(home, `..${path.sep}conversations${path.sep}78975f09-2398-4f17-b7de-af739a55c4c3`), false);
});
