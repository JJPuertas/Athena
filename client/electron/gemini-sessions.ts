// Gemini conversations, as the Antigravity CLI (agy) keeps them.
//
// agy keeps its state in ~/.gemini/antigravity-cli:
//   - conversations/<id>.db: one database per conversation (format
//     undocumented, never read here). agy creates it with the conversation's
//     first message, not when it starts, so its creation time marks when the
//     conversation began.
//   - conversation_summaries.db: agy's own index, table conversation_summaries,
//     one row per conversation with its title, workspace_uris (a JSON array of
//     file URIs) and times. agy does not write the row when the conversation
//     starts: its logs show rows missing while the session that created them
//     was still running, restored by the next agy start.
//   - history.jsonl: one line per prompt typed in interactive mode
//     ({display, timestamp, workspace, conversationId?, type?}). The prompt that
//     starts a conversation is logged a few milliseconds before the conversation
//     exists, so it carries no conversationId; later prompts do. Print mode
//     (`agy -p`) logs nothing here.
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
import { querySqlite } from "./sqlite.js";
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
/** Clock slack: Athena timestamps an Enter just before writing it, so agy acts after it. */
export const GEMINI_SUBMIT_SLACK_MS = 20;
/** A pane launched with a task prompt starts its conversation within this long of opening. */
export const GEMINI_LAUNCH_WINDOW_MS = 60_000;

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
  /** Started agy with a task or context prompt, which starts a conversation on its own. */
  launchedWithPrompt: boolean;
  /** When Enter was sent to it (see noteGeminiSubmit in embedded-terminal.ts). */
  submitsMs: readonly number[];
};

/** inWorkspace: whether the conversation is in the pane's folder, null while neither agy's index nor history says. */
export type GeminiCandidate = SessionFileCandidate & { inWorkspace: boolean | null };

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

/**
 * The pane that started a conversation created at `createdMs`, judged only on
 * evidence: an Enter sent to the pane shortly before, or the pane's launch
 * prompt shortly after it opened. A pane with neither cannot have started it.
 * One pane with evidence owns it; among several, an Enter right before the
 * creation decides if only one pane has one; otherwise nobody can tell.
 */
function conversationOwner(createdMs: number, panes: readonly GeminiPane[]): GeminiPane | null | typeof AMBIGUOUS {
  const claimants: GeminiPane[] = [];
  const decisive: GeminiPane[] = [];
  for (const candidatePane of panes) {
    let closestLag = Number.POSITIVE_INFINITY;
    for (const submittedMs of candidatePane.submitsMs) {
      const lag = createdMs - submittedMs;
      if (lag >= -GEMINI_SUBMIT_SLACK_MS && lag <= GEMINI_SUBMIT_MATCH_AFTER_MS) closestLag = Math.min(closestLag, Math.abs(lag));
    }
    const sinceLaunch = createdMs - candidatePane.spawnedAtMs;
    const launched = candidatePane.launchedWithPrompt && sinceLaunch >= 0 && sinceLaunch <= GEMINI_LAUNCH_WINDOW_MS;
    if (Number.isFinite(closestLag) || launched) claimants.push(candidatePane);
    if (closestLag <= GEMINI_SUBMIT_DECISIVE_MS) decisive.push(candidatePane);
  }
  if (claimants.length === 0) return null;
  if (claimants.length === 1) return claimants[0];
  return decisive.length === 1 ? decisive[0] : AMBIGUOUS;
}

/**
 * Chooses `self`'s conversation among `candidates`, judged against the other
 * running, unbound Gemini panes of its folder (geminiCompetitors). A
 * conversation is the pane's only when the pane is its owner
 * (conversationOwner); with several, the first. Never one in
 * `excludeSessionIds`, nor one created before the pane opened. When a
 * conversation the pane could own is still undecided (its folder unknown, or
 * several panes with evidence), the result is pending and unresolved.
 */
export function selectGeminiConversation(
  candidates: readonly GeminiCandidate[],
  self: GeminiPane,
  competitors: readonly GeminiPane[] = [],
  excludeSessionIds?: ReadonlySet<string>,
): GeminiSelection {
  const sinceMs = self.spawnedAtMs - SESSION_DISCOVERY_GRACE_MS;
  const own: GeminiCandidate[] = [];
  let unresolved = false;
  for (const candidate of candidates) {
    if (candidate.inWorkspace === false || candidate.createdMs < sinceMs || excludeSessionIds?.has(candidate.id)) continue;
    const selfHasEvidence = conversationOwner(candidate.createdMs, [self]) === self;
    if (candidate.inWorkspace === null) {
      if (selfHasEvidence) unresolved = true;
      continue;
    }
    const owner = conversationOwner(candidate.createdMs, [self, ...competitors]);
    if (owner === self) own.push(candidate);
    else if (selfHasEvidence) unresolved = true;
  }
  if (own.length === 0) return { sessionId: null, unresolved };
  return { sessionId: own.reduce((first, candidate) => (candidate.createdMs < first.createdMs ? candidate : first)).id, unresolved: false };
}

/**
 * A pane's conversation, from agy's files: the databases created since the
 * pane opened, placed in a folder by agy's index or, while agy has not indexed
 * them (or indexed them without a folder), by history.jsonl, then judged by
 * selectGeminiConversation.
 */
export async function geminiConversationIdForPane(
  cliHome: string,
  self: GeminiPane,
  competitors: readonly GeminiPane[] = [],
  excludeSessionIds?: ReadonlySet<string>,
): Promise<GeminiSelection> {
  const sinceMs = self.spawnedAtMs - SESSION_DISCOVERY_GRACE_MS;
  const files = await listGeminiConversationFiles(cliHome);
  const fresh = files.filter((file) => file.createdMs >= sinceMs && !excludeSessionIds?.has(file.id));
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
  const target = normalizeComparablePath(self.workspace);
  const candidates = fresh.map((file): GeminiCandidate => {
    const indexed = placedByIndex(file.id);
    const historyFolder = fromHistory.get(file.id);
    const folders = indexed.length > 0 ? indexed : historyFolder ? [historyFolder] : [];
    return { ...file, inWorkspace: folders.length === 0 ? null : folders.some((folder) => normalizeComparablePath(folder) === target) };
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
