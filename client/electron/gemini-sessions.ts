// Gemini conversations, as the Antigravity CLI (agy) keeps them.
//
// agy keeps its state in ~/.gemini/antigravity-cli. What each file holds, and
// when agy writes it (agy 1.5.25, observed on a real machine):
//   - conversations/<id>.db: one SQLite database per conversation (WAL mode,
//     held open by agy while the session lives). agy creates it with the
//     conversation's first message, so its creation time marks when the
//     conversation began. Table steps, row idx 0, holds that first message
//     from the start: step_payload is agy's own undocumented binary record
//     with the text in plain bytes among format bytes, alongside the
//     conversation's own id. Only that row is read, and only to search it for
//     the prompt a pane was launched with (readGeminiFirstSteps): it is never
//     decoded, and if agy ever stored it differently the answer is "unknown".
//   - conversation_summaries.db: agy's own index. Table conversation_summaries
//     has one row per conversation with its title, workspace_uris (a JSON array
//     of file URIs) and times; agy 1.5.25 writes it while the session runs,
//     though not at the very first moment (older versions left it to the next
//     agy start). Its search index (conversations_fts, chunk 0 starting with
//     the first message) gets the text much later, typically when a later agy
//     start indexes the conversation, so it is only a fallback for the text.
//   - history.jsonl: one line per prompt typed in interactive mode
//     ({display, timestamp, workspace, conversationId?, type?}). The prompt that
//     starts a conversation is logged a few milliseconds before the conversation
//     exists, so it carries no conversationId; later prompts do. Neither print
//     mode (`agy -p`) nor a launch prompt (`--prompt-interactive`) logs anything
//     here.
//
// agy cannot be told a conversation id at launch, so a new pane finds its own
// from these files. It takes one only with evidence that it started it (see
// selectGeminiConversation): a wrong id misroutes messages between agents,
// resumes someone else's conversation and falsifies the closed-sessions log,
// so without evidence the id stays pending.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeComparablePath } from "./platform.js";
import { matchesLaunchAttempt } from "./orchestrator-workers.js";
import { querySqlite, querySqliteBatch } from "./sqlite.js";
import {
  effectiveCreationMs,
  readTrailingLines,
  SESSION_DISCOVERY_GRACE_MS,
  type SessionFileCandidate,
} from "./terminal-restore-policy.js";

/** history.jsonl grows without bound; only its tail is read. */
export const GEMINI_HISTORY_TAIL_BYTES = 1024 * 1024;
/** After the first fast probes, a pane still without a conversation is checked this often while it runs. */
export const GEMINI_DISCOVERY_POLL_MS = 15_000;
/** agy logs a conversation's first prompt this long at most before creating its database (2-4 ms measured). */
export const GEMINI_FIRST_PROMPT_MATCH_MS = 250;
/** A conversation created up to this long after an Enter sent to a pane may have been started by it. */
export const GEMINI_SUBMIT_MATCH_AFTER_MS = 5_000;
/** An Enter this close before the creation outweighs looser evidence from other panes. */
export const GEMINI_SUBMIT_DECISIVE_MS = 250;
/** Clock slack: Athena timestamps an Enter (and a pane's opening) just before agy can act on it. */
export const GEMINI_SUBMIT_SLACK_MS = 20;

const SUMMARY_COLUMNS = "conversation_id, title, workspace_uris, last_modified_time, last_user_input_time";
const MAX_SUMMARY_ROWS = 1000;
const CONVERSATION_DB = /^[A-Za-z0-9._-]+\.db$/;

export function geminiCliHome(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "antigravity-cli");
}

/** agy deletes a conversation's database when the conversation is cleaned up; resuming it would then fail. */
export async function geminiConversationExists(cliHome: string, conversationId: string): Promise<boolean> {
  return (await geminiConversationStat(cliHome, conversationId)) !== null;
}

export async function geminiConversationStat(cliHome: string, conversationId: string): Promise<fs.Stats | null> {
  if (!conversationId || path.basename(conversationId) !== conversationId || conversationId.includes("..")) return null;
  try {
    const stat = await fs.promises.stat(path.join(cliHome, "conversations", `${conversationId}.db`));
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

export type GeminiConversationFile = { id: string; createdMs: number };

/** Every conversation database, with the time it was created. */
export async function listGeminiConversationFiles(cliHome: string): Promise<GeminiConversationFile[]> {
  const directory = path.join(cliHome, "conversations");
  let names: string[];
  try {
    names = await fs.promises.readdir(directory);
  } catch {
    return [];
  }
  const files: GeminiConversationFile[] = [];
  for (const name of names) {
    if (!CONVERSATION_DB.test(name)) continue;
    try {
      const stat = await fs.promises.stat(path.join(directory, name));
      if (stat.isFile()) files.push({ id: name.slice(0, -".db".length), createdMs: effectiveCreationMs(stat) });
    } catch {
      // Deleted while listing.
    }
  }
  return files;
}

export type GeminiSummary = {
  id: string;
  title: string | null;
  workspaces: string[];
  lastModifiedMs: number | null;
  lastUserInputMs: number | null;
};

type QueryDatabase = typeof querySqlite;

/**
 * Rows of agy's conversation index, newest first; only the given ids when
 * `ids` is passed. A missing, locked or unexpected database yields no rows
 * (querySqlite never throws), and callers fall back to what else they know.
 */
export async function readGeminiSummaries(
  cliHome: string,
  ids?: readonly string[],
  queryDatabase: QueryDatabase = querySqlite,
): Promise<Map<string, GeminiSummary>> {
  const summaries = new Map<string, GeminiSummary>();
  const dbPath = path.join(cliHome, "conversation_summaries.db");
  if (ids?.length === 0 || !fs.existsSync(dbPath)) return summaries;
  const rows = ids
    ? await queryDatabase(dbPath, `select ${SUMMARY_COLUMNS} from conversation_summaries where conversation_id in (${ids.map(() => "?").join(", ")})`, [...ids])
    : await queryDatabase(dbPath, `select ${SUMMARY_COLUMNS} from conversation_summaries order by last_modified_time desc limit ${MAX_SUMMARY_ROWS}`, []);
  for (const row of rows) {
    const id = typeof row[0] === "string" ? row[0] : null;
    if (!id) continue;
    summaries.set(id, {
      id,
      title: typeof row[1] === "string" && row[1].trim() ? row[1] : null,
      workspaces: geminiWorkspacePaths(row[2]),
      lastModifiedMs: geminiTimeMs(row[3]),
      lastUserInputMs: geminiTimeMs(row[4]),
    });
  }
  return summaries;
}

// agy's search index keeps each conversation's text in chunks; chunk 0's
// user_body starts with the conversation's first message. The FTS5 table is
// read first; its content table (c0 = conversation_id, c1 = chunk_index,
// c13 = user_body) answers when FTS5 is unavailable to this SQLite build.
const FIRST_MESSAGE_QUERIES = [
  (marks: string) => `select conversation_id, user_body from conversations_fts where conversation_id in (${marks}) and cast(chunk_index as integer) = 0`,
  (marks: string) => `select c0, c13 from conversations_fts_content where c0 in (${marks}) and cast(c1 as integer) = 0`,
];

/**
 * The first message agy stored for each of `ids` (text from chunk 0 of the
 * search index: the first message, possibly followed by more). Missing while
 * agy has not indexed the conversation; a database without those tables, or
 * one that cannot be read, yields nothing.
 */
export async function readGeminiFirstMessages(
  cliHome: string,
  ids: readonly string[],
  queryDatabase: QueryDatabase = querySqlite,
): Promise<Map<string, string>> {
  const messages = new Map<string, string>();
  const dbPath = path.join(cliHome, "conversation_summaries.db");
  if (ids.length === 0 || !fs.existsSync(dbPath)) return messages;
  const marks = ids.map(() => "?").join(", ");
  for (const query of FIRST_MESSAGE_QUERIES) {
    for (const row of await queryDatabase(dbPath, query(marks), [...ids])) {
      if (typeof row[0] === "string" && typeof row[1] === "string" && !messages.has(row[0])) messages.set(row[0], row[1]);
    }
    if (messages.size > 0) break;
  }
  return messages;
}

/**
 * The first step of each conversation in `ids`, read from the conversation's
 * own database (table steps, idx 0), which agy writes the moment the
 * conversation starts. Its payload is agy's own binary record with the first
 * message in plain text among format bytes; it is not decoded, only searched
 * (geminiLaunchPromptMatches), so it is returned as one character per byte.
 * A payload counts only when it names its own conversation id, the sign that
 * agy still writes it as plain bytes: one in another format (compressed, say)
 * is left out, as is a database that is locked, missing or without that
 * table. Left out means unknown, never "not this pane's".
 */
export async function readGeminiFirstSteps(
  cliHome: string,
  ids: readonly string[],
  queryDatabases: typeof querySqliteBatch = querySqliteBatch,
): Promise<Map<string, string>> {
  const readable = ids.filter((id) => id && path.basename(id) === id && !id.includes(".."));
  const results = await queryDatabases(readable.map((id) => ({
    dbPath: path.join(cliHome, "conversations", `${id}.db`),
    // BLOBs do not pass through querySqlite; their hex does.
    sql: "select hex(step_payload) from steps where cast(idx as integer) = 0 limit 1",
    params: [],
  })));
  const steps = new Map<string, string>();
  readable.forEach((id, index) => {
    const hex = results[index]?.[0]?.[0];
    if (typeof hex !== "string" || !hex) return;
    const payload = Buffer.from(hex, "hex");
    if (payload.includes(Buffer.from(id, "utf8"))) steps.set(id, payload.toString("latin1"));
  });
  return steps;
}

/**
 * A conversation's first message as found in agy's files: `within` when the
 * text sits somewhere inside other bytes (the conversation's first step),
 * otherwise it starts the text (chunk 0 of the search index).
 */
export type GeminiFirstMessage = { text: string; within: boolean };

// Only ASCII letters and digits, lowercased: what survives the way a launch
// prompt reaches agy today (Windows PowerShell 5.1 decodes the UTF-8 prompt
// file as ANSI, so "más" arrives as "mÃ¡s", and escapes quotes and
// backslashes), line endings, and the bytes of a UTF-8 text read one by one.
function launchPromptKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Whether the prompt Athena gave a pane is the first message agy stored, in launchPromptKey's terms. */
export function geminiLaunchPromptMatches(launchPrompt: string, firstMessage: GeminiFirstMessage): boolean {
  const prompt = launchPromptKey(launchPrompt);
  if (!prompt) return false;
  const stored = launchPromptKey(firstMessage.text);
  return firstMessage.within ? stored.includes(prompt) : stored.startsWith(prompt);
}

/** The folders in a workspace_uris value (a JSON array of file URIs). */
export function geminiWorkspacePaths(workspaceUris: unknown): string[] {
  let uris: unknown;
  try {
    uris = typeof workspaceUris === "string" ? JSON.parse(workspaceUris) : null;
  } catch {
    return [];
  }
  if (!Array.isArray(uris)) return [];
  const paths: string[] = [];
  for (const uri of uris) {
    if (typeof uri !== "string") continue;
    try {
      paths.push(fileURLToPath(uri));
    } catch {
      // Not a file URI on this platform.
    }
  }
  return paths;
}

/** agy's times are text such as "2026-12-03 19:30:27.5386686+00:00". */
export function geminiTimeMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(value.trim());
  if (!match) return null;
  const milliseconds = (match[3] ?? "").padEnd(3, "0").slice(0, 3);
  const zone = !match[4] || match[4] === "Z" ? "Z" : match[4].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
  const parsed = Date.parse(`${match[1]}T${match[2]}.${milliseconds}${zone}`);
  return Number.isFinite(parsed) ? parsed : null;
}

export type GeminiHistoryEntry = {
  conversationId: string | null;
  workspace: string | null;
  timestampMs: number;
  slashCommand: boolean;
};

export function parseGeminiHistoryLines(lines: readonly string[]): GeminiHistoryEntry[] {
  const entries: GeminiHistoryEntry[] = [];
  for (const line of lines) {
    const entry = parseJsonObject(line);
    const timestampMs = entry?.timestamp;
    if (!entry || typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) continue;
    entries.push({
      conversationId: stringProperty(entry, "conversationId"),
      workspace: stringProperty(entry, "workspace"),
      timestampMs,
      slashCommand: entry.type === "slash_command",
    });
  }
  return entries;
}

/**
 * Folders history.jsonl gives conversations agy has not indexed yet: a prompt
 * carrying the conversation's id, else the id-less first prompt logged just
 * before its database was created. An id-less line places a database only
 * when each is the other's only match, so one line never places two
 * databases, and two first prompts a moment apart place neither.
 */
export function geminiHistoryFolders(entries: readonly GeminiHistoryEntry[], files: readonly GeminiConversationFile[]): Map<string, string> {
  const folders = new Map<string, string>();
  for (const entry of entries) {
    if (entry.conversationId && entry.workspace && !folders.has(entry.conversationId)) folders.set(entry.conversationId, entry.workspace);
  }
  const firstPrompts = entries.filter((entry) => !entry.conversationId && !entry.slashCommand && entry.workspace);
  const startedBy = (entry: GeminiHistoryEntry, file: GeminiConversationFile): boolean => {
    const lag = file.createdMs - entry.timestampMs;
    return lag >= -GEMINI_SUBMIT_SLACK_MS && lag <= GEMINI_FIRST_PROMPT_MATCH_MS;
  };
  for (const file of files) {
    if (folders.has(file.id)) continue;
    const lines = firstPrompts.filter((entry) => startedBy(entry, file));
    if (lines.length !== 1) continue;
    if (files.filter((other) => startedBy(lines[0], other)).length !== 1) continue;
    folders.set(file.id, lines[0].workspace as string);
  }
  const ids = new Set(files.map((file) => file.id));
  for (const id of folders.keys()) if (!ids.has(id)) folders.delete(id);
  return folders;
}

/** What Athena knows of a Gemini pane while it looks for its conversation. */
export type GeminiPane = {
  id: string;
  workspace: string;
  running: boolean;
  /** Already has a conversation. */
  bound: boolean;
  spawnedAtMs: number;
  /** The prompt Athena launched agy with (a task or context), kept at launch: it starts the pane's first conversation. */
  launchPrompt: string | null;
  /** A worker can be restored before its provider id has been saved. */
  workerAttempt?: string;
  /** When Enter was sent to it (see noteGeminiSubmit in embedded-terminal.ts). */
  submitsMs: readonly number[];
};

export type GeminiCandidate = SessionFileCandidate & {
  /** Whether the conversation is in the pane's folder; null while neither agy's index nor history says. */
  inWorkspace: boolean | null;
  /** Its first message, from its first step or agy's search index; null while unreadable (or not looked up: no pane had a task). */
  firstMessage: GeminiFirstMessage | null;
};

/** unresolved: some conversation could still turn out to be the pane's, so the next probe must look again. */
export type GeminiSelection = { sessionId: string | null; unresolved: boolean };

/** The panes that could have started a conversation in `self`'s folder: running Gemini panes there still without one. */
export function geminiCompetitors(panes: readonly GeminiPane[], self: GeminiPane): GeminiPane[] {
  const folder = normalizeComparablePath(self.workspace);
  return panes.filter((other) => other.id !== self.id
    && other.running
    && !other.bound
    && normalizeComparablePath(other.workspace) === folder);
}

const AMBIGUOUS = Symbol("ambiguous");
const UNDECIDED = Symbol("undecided");

type Evidence = {
  /** For a pane launched with a prompt: whether the conversation's first message is that prompt ("unknown" until agy stores it). */
  text: "match" | "unknown" | "none";
  /** Time from the closest Enter sent to the pane before the conversation was created; Infinity without one. */
  enterLag: number;
};

function evidenceOf(pane: GeminiPane, candidate: GeminiCandidate): Evidence {
  let text: Evidence["text"] = "none";
  if (pane.launchPrompt && candidate.createdMs >= pane.spawnedAtMs - GEMINI_SUBMIT_SLACK_MS) {
    if (candidate.firstMessage === null) text = "unknown";
    else if (geminiLaunchPromptMatches(pane.launchPrompt, candidate.firstMessage)) text = "match";
  }
  let enterLag = Number.POSITIVE_INFINITY;
  for (const submittedMs of pane.submitsMs) {
    const lag = candidate.createdMs - submittedMs;
    if (lag >= -GEMINI_SUBMIT_SLACK_MS && lag <= GEMINI_SUBMIT_MATCH_AFTER_MS) enterLag = Math.min(enterLag, Math.abs(lag));
  }
  return { text, enterLag };
}

function couldHaveStarted(evidence: Evidence): boolean {
  return evidence.text !== "none" || Number.isFinite(evidence.enterLag);
}

/**
 * The pane that started `candidate`, judged only on evidence. A pane launched
 * with a prompt started the conversation whose first message is that prompt;
 * that settles it unless two panes were given the same prompt. While agy has
 * not stored the first message, a pane launched with a prompt might still be
 * the one, so nothing is decided. Otherwise an Enter sent to a pane shortly
 * before the creation is the evidence: one such pane owns it, and among
 * several, an Enter right before it decides if only one pane has one. A pane
 * with no evidence cannot have started it; when nobody can tell, nobody owns it.
 */
function conversationOwner(
  candidate: GeminiCandidate,
  panes: readonly GeminiPane[],
): GeminiPane | null | typeof AMBIGUOUS | typeof UNDECIDED {
  const evidence = panes.map((pane) => ({ pane, ...evidenceOf(pane, candidate) }));
  const byText = evidence.filter((item) => item.text === "match");
  if (byText.length === 1) return byText[0].pane;
  if (byText.length > 1) return AMBIGUOUS;
  if (evidence.some((item) => item.text === "unknown")) return UNDECIDED;
  const byEnter = evidence.filter((item) => Number.isFinite(item.enterLag));
  if (byEnter.length === 0) return null;
  if (byEnter.length === 1) return byEnter[0].pane;
  const decisive = byEnter.filter((item) => item.enterLag <= GEMINI_SUBMIT_DECISIVE_MS);
  return decisive.length === 1 ? decisive[0].pane : AMBIGUOUS;
}

/**
 * Chooses `self`'s conversation among `candidates`, judged against the other
 * running, unbound Gemini panes of its folder (geminiCompetitors). A
 * conversation is the pane's only when the pane is its owner
 * (conversationOwner); with several, the first. Never one in
 * `excludeSessionIds`, nor one created before the pane opened. When a
 * conversation the pane could have started is still undecided (its folder or
 * its first message unknown, or several panes with evidence), the result is
 * pending and unresolved.
 */
export function selectGeminiConversation(
  candidates: readonly GeminiCandidate[],
  self: GeminiPane,
  competitors: readonly GeminiPane[] = [],
  excludeSessionIds?: ReadonlySet<string>,
): GeminiSelection {
  const sinceMs = self.spawnedAtMs - SESSION_DISCOVERY_GRACE_MS;
  if (self.workerAttempt) {
    // The full-text index can concatenate later messages. Require the
    // conversation's actual first step, an exact attempt and the project.
    const attempt = self.workerAttempt;
    const matches = candidates.filter(c => c.createdMs >= sinceMs && c.inWorkspace === true &&
      c.firstMessage?.within && matchesLaunchAttempt(c.firstMessage.text, attempt));
    if (matches.length !== 1 || excludeSessionIds?.has(matches[0].id)) return { sessionId: null, unresolved: true };
    return { sessionId: matches[0].id, unresolved: false };
  }
  const own: GeminiCandidate[] = [];
  let unresolved = false;
  for (const candidate of candidates) {
    if (candidate.inWorkspace === false || candidate.createdMs < sinceMs || excludeSessionIds?.has(candidate.id)) continue;
    const selfCouldHaveStarted = couldHaveStarted(evidenceOf(self, candidate));
    if (candidate.inWorkspace === null) {
      if (selfCouldHaveStarted) unresolved = true;
      continue;
    }
    const owner = conversationOwner(candidate, [self, ...competitors]);
    if (owner === self) own.push(candidate);
    else if (selfCouldHaveStarted) unresolved = true;
  }
  if (own.length === 0) return { sessionId: null, unresolved };
  return { sessionId: own.reduce((first, candidate) => (candidate.createdMs < first.createdMs ? candidate : first)).id, unresolved: false };
}

/**
 * A pane's conversation, from agy's files: the databases created since the
 * pane opened, placed in a folder by agy's index or, while agy has not indexed
 * them (or indexed them without a folder), by history.jsonl, with their first
 * messages from the index when a pane launched with a prompt is involved, then
 * judged by selectGeminiConversation.
 */
export async function geminiConversationIdForPane(
  cliHome: string,
  self: GeminiPane,
  competitors: readonly GeminiPane[] = [],
  excludeSessionIds?: ReadonlySet<string>,
): Promise<GeminiSelection> {
  const sinceMs = self.spawnedAtMs - SESSION_DISCOVERY_GRACE_MS;
  const files = await listGeminiConversationFiles(cliHome);
  const fresh = files.filter((file) => file.createdMs >= sinceMs && (self.workerAttempt || !excludeSessionIds?.has(file.id)));
  if (fresh.length === 0) return { sessionId: null, unresolved: false };
  const summaries = await readGeminiSummaries(cliHome, fresh.map((file) => file.id));
  const placedByIndex = (id: string): string[] => summaries.get(id)?.workspaces ?? [];
  let fromHistory = new Map<string, string>();
  if (fresh.some((file) => placedByIndex(file.id).length === 0)) {
    let entries: GeminiHistoryEntry[] = [];
    try {
      entries = parseGeminiHistoryLines((await readTrailingLines(path.join(cliHome, "history.jsonl"), GEMINI_HISTORY_TAIL_BYTES)).lines);
    } catch {
      // No history yet: the index alone decides.
    }
    fromHistory = geminiHistoryFolders(entries, files);
  }
  // A first message only matters to panes launched with a prompt; without one in the folder it is not read.
  // It comes from the conversation's first step, which exists from the start; agy's search index, which
  // gets the text much later, is the fallback.
  const firstMessages = new Map<string, GeminiFirstMessage>();
  if (self.workerAttempt || [self, ...competitors].some((pane) => pane.launchPrompt)) {
    const ids = fresh.filter(file => {
      if (!self.workerAttempt) return true;
      const indexed = placedByIndex(file.id);
      const folders = indexed.length ? indexed : [fromHistory.get(file.id)];
      return folders.some(dir => dir && normalizeComparablePath(dir) === normalizeComparablePath(self.workspace));
    }).map((file) => file.id);
    for (const [id, text] of await readGeminiFirstSteps(cliHome, ids)) firstMessages.set(id, { text, within: true });
    const unread = self.workerAttempt ? [] : ids.filter((id) => !firstMessages.has(id));
    for (const [id, text] of await readGeminiFirstMessages(cliHome, unread)) firstMessages.set(id, { text, within: false });
  }
  const target = normalizeComparablePath(self.workspace);
  const candidates = fresh.map((file): GeminiCandidate => {
    const indexed = placedByIndex(file.id);
    const historyFolder = fromHistory.get(file.id);
    const folders = indexed.length > 0 ? indexed : historyFolder ? [historyFolder] : [];
    return {
      ...file,
      inWorkspace: folders.length === 0 ? null : folders.some((folder) => normalizeComparablePath(folder) === target),
      firstMessage: firstMessages.get(file.id) ?? null,
    };
  });
  return selectGeminiConversation(candidates, self, competitors, excludeSessionIds);
}

/**
 * What a discovery probe reads, as a cheap fingerprint: the conversations
 * folder (a new database adds an entry), agy's index and its WAL, and the
 * history.
 */
export async function geminiStateSignature(cliHome: string): Promise<string> {
  const parts = await Promise.all([
    path.join(cliHome, "conversations"),
    path.join(cliHome, "conversation_summaries.db"),
    path.join(cliHome, "conversation_summaries.db-wal"),
    path.join(cliHome, "history.jsonl"),
  ].map(async (filePath) => {
    try {
      const stat = await fs.promises.stat(filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "-";
    }
  }));
  return parts.join("|");
}

/**
 * Discovery for one pane over time. A poll skips reading agy's files only when
 * their fingerprint is unchanged and the previous read left nothing undecided;
 * a read that hit a locked index, or found a conversation still waiting on its
 * folder or on a neighbour, is repeated on the next poll.
 */
export class GeminiConversationWatcher {
  #signature: string | null = null;
  #unresolved = false;
  /** Polls that actually read agy's files (for tests and diagnostics). */
  reads = 0;

  constructor(readonly cliHome: string) {}

  async poll(self: GeminiPane, competitors: readonly GeminiPane[] = [], excludeSessionIds?: ReadonlySet<string>): Promise<string | null> {
    const signature = await geminiStateSignature(this.cliHome);
    if (signature === this.#signature && !this.#unresolved) return null;
    this.reads += 1;
    const selection = await geminiConversationIdForPane(this.cliHome, self, competitors, excludeSessionIds);
    this.#signature = signature;
    this.#unresolved = selection.unresolved;
    return selection.sessionId;
  }
}

export type GeminiDiscoverySteps = {
  /** The pane is running, still a Gemini pane, and has no conversation. */
  isSearching: () => boolean;
  probe: () => Promise<string | null>;
  /** Binds the id; false when another pane bound it first or the pane stopped. */
  attach: (sessionId: string) => boolean;
  wait: (ms: number) => Promise<void>;
  delayMs: (attempt: number) => number;
};

/**
 * Probes until the pane has its conversation or stops looking. A probe that
 * finishes after the pane stopped binds nothing, and losing a race for an id
 * to another pane only means probing again.
 */
export async function runGeminiDiscovery(steps: GeminiDiscoverySteps): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    if (!steps.isSearching()) return null;
    const sessionId = await steps.probe();
    if (sessionId && steps.isSearching() && steps.attach(sessionId)) return sessionId;
    await steps.wait(steps.delayMs(attempt));
  }
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function stringProperty(value: Record<string, unknown> | null, key: string): string | null {
  const item = value?.[key];
  return typeof item === "string" && item.trim() ? item.trim() : null;
}
