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
// from these files.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeComparablePath } from "./platform.js";
import { querySqlite } from "./sqlite.js";
import {
  effectiveCreationMs,
  readTrailingLines,
  selectDiscoveredSessionId,
  SESSION_DISCOVERY_GRACE_MS,
  type SessionFileCandidate,
} from "./terminal-restore-policy.js";

/** history.jsonl grows without bound; only its tail is read. */
export const GEMINI_HISTORY_TAIL_BYTES = 1024 * 1024;
/** After the first fast probes, a pane still without a conversation is checked this often while it runs. */
export const GEMINI_DISCOVERY_POLL_MS = 15_000;
/** How far a conversation-starting prompt in history.jsonl may be from the creation of its database (2-4 ms measured). */
export const GEMINI_FIRST_PROMPT_MATCH_MS = 2_000;
/** A conversation created this soon after an Enter typed into a pane belongs to that pane... */
export const GEMINI_SUBMIT_MATCH_AFTER_MS = 10_000;
/** ...or this soon before it (clock and write-order slack). */
export const GEMINI_SUBMIT_MATCH_BEFORE_MS = 500;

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
 * The folder history.jsonl places a conversation in, for conversations agy has
 * not indexed yet: a prompt that carries its id, else the id-less prompt typed
 * within GEMINI_FIRST_PROMPT_MATCH_MS of the creation of its database (the
 * closest one, wherever it was typed). Null when history does not say.
 */
export function geminiHistoryWorkspace(entries: readonly GeminiHistoryEntry[], conversation: GeminiConversationFile): string | null {
  const tagged = entries.find((entry) => entry.conversationId === conversation.id && entry.workspace);
  if (tagged) return tagged.workspace;
  let closest: GeminiHistoryEntry | null = null;
  for (const entry of entries) {
    if (entry.conversationId || entry.slashCommand || !entry.workspace) continue;
    const gap = Math.abs(entry.timestampMs - conversation.createdMs);
    if (gap <= GEMINI_FIRST_PROMPT_MATCH_MS && (!closest || gap < Math.abs(closest.timestampMs - conversation.createdMs))) closest = entry;
  }
  return closest?.workspace ?? null;
}

/** What Athena knows of a Gemini pane: when it started, and when Enter was sent to it. */
export type GeminiPaneActivity = { spawnedAtMs: number; submitsMs: readonly number[] };

export type GeminiCandidate = SessionFileCandidate & { inWorkspace: boolean };

/**
 * Chooses a pane's conversation among conversations created since the pane
 * started (with the usual grace) in its folder, never one bound to another
 * pane. A conversation created right after an Enter sent to some pane belongs
 * to the pane with the closest such Enter, which keeps several Gemini panes in
 * one folder apart; the pane takes the first of its own. Conversations no
 * Enter explains (one started by a launch prompt) go to the pane that started
 * closest to them.
 */
export function selectGeminiConversation(
  candidates: readonly GeminiCandidate[],
  pane: GeminiPaneActivity,
  otherPanes: readonly GeminiPaneActivity[] = [],
  excludeSessionIds?: ReadonlySet<string>,
): string | null {
  const sinceMs = pane.spawnedAtMs - SESSION_DISCOVERY_GRACE_MS;
  const own: GeminiCandidate[] = [];
  const unclaimed: GeminiCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.inWorkspace || candidate.createdMs < sinceMs || excludeSessionIds?.has(candidate.id)) continue;
    const owner = submitOwner(candidate.createdMs, [pane, ...otherPanes]);
    if (owner === pane) own.push(candidate);
    else if (owner === null) unclaimed.push(candidate);
  }
  if (own.length > 0) return own.reduce((first, candidate) => (candidate.createdMs < first.createdMs ? candidate : first)).id;
  return selectDiscoveredSessionId(unclaimed, pane.spawnedAtMs);
}

function submitOwner(createdMs: number, panes: readonly GeminiPaneActivity[]): GeminiPaneActivity | null {
  let owner: GeminiPaneActivity | null = null;
  let ownerGap = Number.POSITIVE_INFINITY;
  for (const candidatePane of panes) {
    for (const submittedMs of candidatePane.submitsMs) {
      const lag = createdMs - submittedMs;
      if (lag < -GEMINI_SUBMIT_MATCH_BEFORE_MS || lag > GEMINI_SUBMIT_MATCH_AFTER_MS) continue;
      if (Math.abs(lag) < ownerGap) {
        owner = candidatePane;
        ownerGap = Math.abs(lag);
      }
    }
  }
  return owner;
}

/**
 * A pane's conversation, from agy's files: the databases created since the
 * pane started, placed in a folder by agy's index or, while agy has not
 * indexed them yet, by history.jsonl. Null while there is none.
 */
export async function geminiConversationIdForPane(
  cliHome: string,
  workspace: string,
  pane: GeminiPaneActivity,
  otherPanes: readonly GeminiPaneActivity[] = [],
  excludeSessionIds?: ReadonlySet<string>,
): Promise<string | null> {
  const sinceMs = pane.spawnedAtMs - SESSION_DISCOVERY_GRACE_MS;
  const fresh = (await listGeminiConversationFiles(cliHome))
    .filter((file) => file.createdMs >= sinceMs && !excludeSessionIds?.has(file.id));
  if (fresh.length === 0) return null;
  const summaries = await readGeminiSummaries(cliHome, fresh.map((file) => file.id));
  let history: GeminiHistoryEntry[] | null = null;
  if (fresh.some((file) => !summaries.has(file.id))) {
    try {
      history = parseGeminiHistoryLines((await readTrailingLines(path.join(cliHome, "history.jsonl"), GEMINI_HISTORY_TAIL_BYTES)).lines);
    } catch {
      history = [];
    }
  }
  const target = normalizeComparablePath(workspace);
  const candidates = fresh.map((file): GeminiCandidate => {
    const summary = summaries.get(file.id);
    const folders = summary ? summary.workspaces : [geminiHistoryWorkspace(history ?? [], file)].filter((folder): folder is string => Boolean(folder));
    return { ...file, inWorkspace: folders.some((folder) => normalizeComparablePath(folder) === target) };
  });
  return selectGeminiConversation(candidates, pane, otherPanes, excludeSessionIds);
}

/**
 * What a discovery probe reads, as a cheap fingerprint: the conversations
 * folder (a new database adds an entry), agy's index and its WAL, and the
 * history. Equal fingerprints mean nothing new to find.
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
 * Discovery for one pane over time: each poll reads agy's files again only
 * if their fingerprint changed since the previous poll.
 */
export class GeminiConversationWatcher {
  #signature: string | null = null;
  /** Polls that actually read agy's files (for tests and diagnostics). */
  reads = 0;

  constructor(readonly cliHome: string) {}

  async poll(
    workspace: string,
    pane: GeminiPaneActivity,
    otherPanes: readonly GeminiPaneActivity[] = [],
    excludeSessionIds?: ReadonlySet<string>,
  ): Promise<string | null> {
    const signature = await geminiStateSignature(this.cliHome);
    if (signature === this.#signature) return null;
    this.#signature = signature;
    this.reads += 1;
    return geminiConversationIdForPane(this.cliHome, workspace, pane, otherPanes, excludeSessionIds);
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
