import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  GEMINI_FIRST_PROMPT_MATCH_MS,
  geminiConversationExists,
  geminiConversationIdForPane,
  GeminiConversationWatcher,
  geminiHistoryWorkspace,
  geminiStateSignature,
  geminiTimeMs,
  geminiWorkspacePaths,
  parseGeminiHistoryLines,
  readGeminiSummaries,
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

function addSummary(database, id, folders, { title = "", lastModifiedMs = Date.now(), lastUserInputMs = lastModifiedMs } = {}) {
  database.prepare("insert into conversation_summaries (conversation_id, title, workspace_uris, last_modified_time, last_user_input_time) values (?, ?, ?, ?, ?)")
    .run(id, title, JSON.stringify(folders.map((folder) => (folder.startsWith("file:") ? folder : pathToFileURL(folder).href))), agyTime(lastModifiedMs), agyTime(lastUserInputMs));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a one-message conversation is found from its id-less first prompt before agy indexes it", async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const spawnedAtMs = Date.now() - 1_000;
  const createdMs = await addConversation(home, "conv-own");
  await writeHistory(home, [
    prompt(path.join(home, "elsewhere"), createdMs - 60_000),
    prompt(workspace, createdMs - 3),
  ]);

  assert.equal(await geminiConversationIdForPane(home, workspace, { spawnedAtMs, submitsMs: [] }), "conv-own");
  // Bound to another live pane: never claimed again.
  assert.equal(await geminiConversationIdForPane(home, workspace, { spawnedAtMs, submitsMs: [] }, [], new Set(["conv-own"])), null);
  // The first prompt was typed in another folder: not this pane's.
  assert.equal(await geminiConversationIdForPane(home, path.join(home, "other"), { spawnedAtMs, submitsMs: [] }), null);
});

test("history places a conversation by a prompt carrying its id, or by the closest id-less prompt in time", () => {
  const entries = parseGeminiHistoryLines([
    JSON.stringify(prompt("/a", 10_000)),
    JSON.stringify(prompt("/b", 10_004)),
    JSON.stringify(prompt("/c", 10_100, null, { type: "slash_command" })),
    JSON.stringify(prompt("/d", 50_000, "tagged")),
  ]);
  assert.equal(geminiHistoryWorkspace(entries, { id: "x", createdMs: 10_005 }), "/b");
  assert.equal(geminiHistoryWorkspace(entries, { id: "x", createdMs: 10_100 }), "/b", "slash commands do not start conversations");
  assert.equal(geminiHistoryWorkspace(entries, { id: "x", createdMs: 10_004 + GEMINI_FIRST_PROMPT_MATCH_MS + 1 }), null);
  assert.equal(geminiHistoryWorkspace(entries, { id: "tagged", createdMs: 0 }), "/d");
});

test("agy's index places a conversation even with no history line (print mode, launch prompt)", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const spawnedAtMs = Date.now() - 1_000;
  await addConversation(home, "conv-indexed");
  await addConversation(home, "conv-other-folder");
  const database = summariesDb(home);
  addSummary(database, "conv-indexed", [workspace]);
  addSummary(database, "conv-other-folder", [path.join(home, "other")]);
  database.close();
  // History claims conv-other-folder was typed here; the index says otherwise and wins.
  await writeHistory(home, [prompt(workspace, Date.now(), "conv-other-folder")]);

  assert.equal(await geminiConversationIdForPane(home, workspace, { spawnedAtMs, submitsMs: [] }), "conv-indexed");
  assert.equal(await geminiConversationIdForPane(home, workspace, { spawnedAtMs, submitsMs: [] }, [], new Set(["conv-indexed"])), null);
});

test("an old conversation resumed outside Athena in the same folder is not claimed", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const spawnedAtMs = Date.now() - 1_000;
  await addConversation(home, "conv-old", { createdMsAgo: 3 * 24 * 60 * 60 * 1000 });
  const database = summariesDb(home);
  addSummary(database, "conv-old", [workspace]);
  database.close();
  await writeHistory(home, [prompt(workspace, Date.now(), "conv-old")]);

  assert.equal(await geminiConversationIdForPane(home, workspace, { spawnedAtMs, submitsMs: [] }), null);
});

test("two Gemini panes in one folder each get the conversation their own Enter started", () => {
  const first = { spawnedAtMs: 0, submitsMs: [20_000] };
  const second = { spawnedAtMs: 1_000, submitsMs: [9_000] };
  const candidates = [
    { id: "second-pane", createdMs: 9_004, inWorkspace: true },
    { id: "first-pane", createdMs: 20_003, inWorkspace: true },
  ];
  assert.equal(selectGeminiConversation(candidates, first, [second]), "first-pane");
  assert.equal(selectGeminiConversation(candidates, second, [first]), "second-pane");
  // Before the first pane sends anything, it still does not take its neighbour's conversation.
  assert.equal(selectGeminiConversation(candidates.slice(0, 1), { spawnedAtMs: 0, submitsMs: [] }, [second]), null);
  // Neither pane typed (launch prompts): each takes the conversation that started closest to it.
  const launched = [
    { id: "launch-a", createdMs: 3_000, inWorkspace: true },
    { id: "launch-b", createdMs: 3_800, inWorkspace: true },
  ];
  assert.equal(selectGeminiConversation(launched, { spawnedAtMs: 0, submitsMs: [] }), "launch-a");
  assert.equal(selectGeminiConversation(launched, { spawnedAtMs: 750, submitsMs: [] }, [], new Set(["launch-a"])), "launch-b");
  // Conversations from other folders or from before the pane never count.
  assert.equal(selectGeminiConversation([{ id: "elsewhere", createdMs: 20_003, inWorkspace: false }], first), null);
  assert.equal(selectGeminiConversation([{ id: "before", createdMs: -60_000, inWorkspace: true }], first), null);
});

test("two Gemini panes in one folder, from agy's files", async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const spawnedAtMs = Date.now() - 5_000;
  // The second pane sends its first message, then the first pane, 300 ms later.
  const earlier = await addConversation(home, "conv-second-pane");
  await delay(300);
  const later = await addConversation(home, "conv-first-pane");
  await writeHistory(home, [prompt(workspace, earlier - 2), prompt(workspace, later - 2)]);
  const first = { spawnedAtMs, submitsMs: [later - 40] };
  const second = { spawnedAtMs: spawnedAtMs + 750, submitsMs: [earlier - 40] };

  assert.equal(await geminiConversationIdForPane(home, workspace, first, [second]), "conv-first-pane");
  assert.equal(await geminiConversationIdForPane(home, workspace, second, [first]), "conv-second-pane");
});

test("a missing, locked or unexpected index degrades to history without failing", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const spawnedAtMs = Date.now() - 1_000;
  const createdMs = await addConversation(home, "conv-own");
  await writeHistory(home, [prompt(workspace, createdMs - 2)]);
  const pane = { spawnedAtMs, submitsMs: [] };

  // No index at all.
  assert.equal(await geminiConversationIdForPane(home, workspace, pane), "conv-own");

  // An index without the table.
  const dbPath = path.join(home, "conversation_summaries.db");
  const empty = new sqlite.DatabaseSync(dbPath);
  empty.exec("create table something_else (id text)");
  empty.close();
  assert.deepEqual(await readGeminiSummaries(home), new Map());
  assert.equal(await geminiConversationIdForPane(home, workspace, pane), "conv-own");

  // An index locked by agy.
  await fs.rm(dbPath);
  const database = summariesDb(home);
  addSummary(database, "conv-own", [path.join(home, "other")]);
  database.exec("begin exclusive");
  try {
    assert.deepEqual(await readGeminiSummaries(home), new Map());
    assert.equal(await geminiConversationIdForPane(home, workspace, pane), "conv-own");
  } finally {
    database.exec("rollback");
    database.close();
  }
  // Unlocked, the index is read again and wins over history.
  assert.equal(await geminiConversationIdForPane(home, workspace, pane), null);
});

test("workspace_uris match the pane's folder whatever the drive-letter case or trailing slash", needsSqlite, async (t) => {
  assert.deepEqual(geminiWorkspacePaths("not json"), []);
  assert.deepEqual(geminiWorkspacePaths('["https://example.com/x", 3]'), []);
  const [decoded] = geminiWorkspacePaths('["file:///C:/My%20Projects/app"]');
  assert.match(decoded, /My Projects[\\/]app$/);

  const home = await cliHome(t);
  const spawnedAtMs = Date.now() - 1_000;
  await addConversation(home, "conv-same");
  await addConversation(home, "conv-other-drive");
  const database = summariesDb(home);
  addSummary(database, "conv-same", ["file:///c:/users/dev/project/"]);
  addSummary(database, "conv-other-drive", ["file:///D:/Users/Dev/Project"]);
  database.close();
  const pane = { spawnedAtMs, submitsMs: [] };

  assert.equal(await geminiConversationIdForPane(home, "C:\\Users\\Dev\\Project", pane), "conv-same");
  assert.equal(await geminiConversationIdForPane(home, "C:\\Users\\Dev\\Project", pane, [], new Set(["conv-same"])), null);
  assert.equal(await geminiConversationIdForPane(home, "D:/users/dev/project", pane), "conv-other-drive");
});

test("the watcher reads agy's files again only when they change, and finds a row that appears late", needsSqlite, async (t) => {
  const home = await cliHome(t);
  const workspace = path.join(home, "project");
  const spawnedAtMs = Date.now() - 1_000;
  const database = summariesDb(home);
  await writeHistory(home, [prompt(path.join(home, "elsewhere"), Date.now() - 60_000)]);
  const watcher = new GeminiConversationWatcher(home);
  const pane = { spawnedAtMs, submitsMs: [] };

  assert.equal(await watcher.poll(workspace, pane), null);
  assert.equal(watcher.reads, 1);
  // A conversation started by a launch prompt: no history line, and agy has not indexed it yet.
  await addConversation(home, "conv-launch");
  assert.equal(await watcher.poll(workspace, pane), null);
  assert.equal(watcher.reads, 2);
  assert.equal(await watcher.poll(workspace, pane), null);
  assert.equal(watcher.reads, 2, "nothing changed, nothing read");

  await delay(20);
  addSummary(database, "conv-launch", [workspace]);
  database.close();
  assert.equal(await watcher.poll(workspace, pane), "conv-launch");
  assert.equal(watcher.reads, 3);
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
