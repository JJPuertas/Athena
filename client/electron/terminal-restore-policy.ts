import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import type { EmbeddedTerminalKind } from "./embedded-terminal.js";
import { isWindowsPath, normalizeComparablePath } from "./platform.js";
import { isOrchestratorId } from "./orchestrator.js";
import { matchesLaunchAttempt, validBinding, type WorkerBinding } from "./orchestrator-workers.js";
import { isAgentEffort, isOrchestratorRepliesPath, type AgentEffort } from "./terminal-launch.js";
import type { PaneHeader } from "./terminal-titles.js";
import { querySqliteBatch, type SqliteValue } from "./sqlite.js";

export type RestorableTerminal = {
  header?: PaneHeader;
  id: string;
  workspace: string;
  kind: EmbeddedTerminalKind;
  title: string;
  sessionLabel: string | null;
  providerSessionId: string | null;
  resumeSessionId: string | null;
  createdAt: string;
  // Present once the pane has used orchestrator mode: its mailbox id (kept while the mode is off, so turning it on
  // again reuses the mailbox) and whether the mode was on.
  orchestrator?: OrchestratorRestoreState;
  // Present on panes launched with an effort (orchestrator workers): their model and effort, so a restart resumes
  // them with the same settings. Panes launched without one keep restoring as before.
  launchSettings?: LaunchSettings;
};

export type OrchestratorRestoreState = { id: string; enabled: boolean };
// repliesPath: a Claude orchestrator worker's replies folder (terminal-launch's isOrchestratorRepliesPath).
export type LaunchSettings = {
  model: string | null;
  effort: AgentEffort;
  repliesPath?: string;
  binding?: WorkerBinding;
  restoredFrom?: string;
};

const RESTORABLE_KINDS: ReadonlySet<string> = new Set(["shell", "hermes", "codex", "opencode", "claude", "grok", "gemini"]);

/**
 * A saved restore entry read back from JSON, or null when it is not one. Entries written before orchestrator mode
 * existed load unchanged; a malformed orchestrator field is dropped rather than losing the pane.
 */
export function restorableTerminalFromJson(value: unknown): RestorableTerminal | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Partial<RestorableTerminal>;
  const valid = typeof item.id === "string" && item.id.trim().length > 0
    && typeof item.workspace === "string" && item.workspace.trim().length > 0
    && typeof item.title === "string"
    && typeof item.createdAt === "string"
    && typeof item.kind === "string"
    && RESTORABLE_KINDS.has(item.kind)
    && (item.sessionLabel == null || typeof item.sessionLabel === "string")
    && (item.providerSessionId == null || typeof item.providerSessionId === "string")
    && (item.resumeSessionId == null || typeof item.resumeSessionId === "string");
  if (!valid) return null;
  if (!Object.hasOwn(item, "header") && !Object.hasOwn(item, "orchestrator") && !Object.hasOwn(item, "launchSettings")) return item as RestorableTerminal;
  const { header, orchestrator, launchSettings, ...entry } = item as RestorableTerminal;
  // A malformed caption must never prevent an otherwise valid pane from reopening.
  const validHeader = header && typeof header === "object" && !Array.isArray(header)
    && (header.title === undefined || typeof header.title === "string")
    && (header.renamed === undefined || typeof header.renamed === "boolean")
    && (header.completedAt === undefined || (typeof header.completedAt === "number" && header.completedAt > 0 && Number.isFinite(new Date(header.completedAt).getTime())));
  return {
    ...entry,
    ...(validHeader ? { header } : {}),
    ...(isOrchestratorRestoreState(orchestrator) ? { orchestrator: { id: orchestrator.id, enabled: orchestrator.enabled } } : {}),
    ...(isLaunchSettings(launchSettings) ? {
      launchSettings: {
        model: launchSettings.model,
        effort: launchSettings.effort,
        ...(isOrchestratorRepliesPath(launchSettings.repliesPath) ? { repliesPath: launchSettings.repliesPath } : {}),
        ...(isOrchestratorRepliesPath(launchSettings.repliesPath) && validBinding(launchSettings.binding, item.kind!)
          ? { binding: { role: launchSettings.binding.role, attempt: launchSettings.binding.attempt } } : {}),
        ...(isOrchestratorRepliesPath(launchSettings.repliesPath) && typeof launchSettings.restoredFrom === "string"
          ? { restoredFrom: launchSettings.restoredFrom } : {}),
      },
    } : {}),
  };
}

function isLaunchSettings(value: unknown): value is LaunchSettings {
  if (!value || typeof value !== "object") return false;
  const settings = value as Partial<LaunchSettings>;
  return (settings.model === null || typeof settings.model === "string") && isAgentEffort(settings.effort);
}

function isOrchestratorRestoreState(value: unknown): value is OrchestratorRestoreState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<OrchestratorRestoreState>;
  return isOrchestratorId(state.id) && typeof state.enabled === "boolean";
}

/**
 * Why a saved pane of the workspace being restored did not come back. It stays saved in every case, until it comes
 * back or the user forgets it.
 * - workspace-unavailable: its folder is not there (a drive that is not plugged in, a folder moved or deleted).
 * - session-missing: its provider no longer has the conversation it would resume.
 * - launch-deferred: not started, because launches were refused or an earlier pane failed.
 * - launch-failed: started, but did not come up.
 */
export type RestoreProblem = "workspace-unavailable" | "session-missing" | "launch-deferred" | "launch-failed";

export type UnrestoredTerminal = {
  id: string;
  kind: EmbeddedTerminalKind;
  title: string;
  workspace: string;
  problem: RestoreProblem;
  detail: string | null;
};

export function unrestoredTerminal(entry: RestorableTerminal, problem: RestoreProblem, detail: string | null = null): UnrestoredTerminal {
  return { id: entry.id, kind: entry.kind, title: entry.title, workspace: entry.workspace, problem, detail };
}

/**
 * Splits the saved panes for a restore. `restore` are the ones to launch now; `unavailable` are the ones of a
 * workspace being restored whose folder is not there, which stay saved for when it is. `workspaceAvailable` is
 * asked once per folder, and only for the workspaces being restored.
 */
export function selectEmbeddedTerminalRestoreEntries(
  entries: RestorableTerminal[],
  allowedWorkspaces?: string[],
  activeTerminalIds: Iterable<string> = [],
  workspaceAvailable: (workspace: string) => boolean = () => true,
): { restore: RestorableTerminal[]; retained: RestorableTerminal[]; live: RestorableTerminal[]; unavailable: RestorableTerminal[] } {
  const allowed = restoreWorkspaceSet(allowedWorkspaces);
  const active = new Set(activeTerminalIds);
  const availability = new Map<string, boolean>();
  const restore: RestorableTerminal[] = [];
  const retained: RestorableTerminal[] = [];
  const live: RestorableTerminal[] = [];
  const unavailable: RestorableTerminal[] = [];

  for (const entry of entries) {
    if (allowed && !allowed.has(normalizeRestoreWorkspace(entry.workspace))) {
      retained.push(entry);
      continue;
    }
    if (active.has(entry.id)) {
      live.push(entry);
      continue;
    }
    const key = normalizeRestoreWorkspace(entry.workspace);
    let available = availability.get(key);
    if (available === undefined) {
      available = workspaceAvailable(entry.workspace);
      availability.set(key, available);
    }
    (available ? restore : unavailable).push(entry);
  }

  return { restore, retained, live, unavailable };
}

/**
 * Whether a pane that ended leaves the saved panes. Quitting Athena ends every pane, and those are what the next start
 * restores. A pane that ends on its own while its folder is gone (its drive was unplugged under it) stays saved too,
 * so it comes back with the folder; any other end is the pane being done.
 */
export function shouldForgetRestoreEntryOnExit(state: { appQuitting: boolean; workspaceAvailable: boolean }): boolean {
  return !state.appQuitting && state.workspaceAvailable;
}

export function savedResumeSessionId(entry: RestorableTerminal): string | null {
  return entry.resumeSessionId ?? entry.providerSessionId;
}

export function hasMissingSavedRestoreIdentity(
  entry: RestorableTerminal,
  resolvedResumeSessionId: string | null,
): boolean {
  return Boolean((savedResumeSessionId(entry) || entry.launchSettings?.repliesPath) && !resolvedResumeSessionId);
}

export type RestoreSessionLookups = {
  /** Whether the provider still has a saved session; omitted for kinds whose saved ids are used as they are. */
  sessionExists?: (sessionId: string) => Promise<boolean>;
  /** The provider session created for the entry, by creation time, never one in `exclude`. */
  discoverSessionId?: (exclude: ReadonlySet<string>) => Promise<string | null>;
  discoverWorkerSessionId?: (exclude: ReadonlySet<string>) => Promise<string | null>;
};

// Entries saved before session-id discovery existed for Codex and OpenCode
// carry no id; theirs is recovered by creation time. Gemini discovers its id
// while the pane runs, from evidence the pane started the conversation, so a
// manual Gemini entry without one at shutdown restarts fresh. A worker
// instead keeps its reservation unless the launch attempt uniquely matches.
const RESTORE_DISCOVERY_KINDS: ReadonlySet<EmbeddedTerminalKind> = new Set(["codex", "opencode"]);

/**
 * The provider session a saved pane resumes: its saved id while the provider
 * still has it, else (Codex and OpenCode only) one discovered by creation
 * time. Discovery never returns an id another entry of the plan saved, nor
 * one a live pane holds, so two restored panes cannot share a conversation.
 */
export async function restoreResumeSessionId(
  entry: RestorableTerminal,
  planEntries: readonly RestorableTerminal[],
  liveSessionIds: ReadonlySet<string>,
  lookups: RestoreSessionLookups,
): Promise<string | null> {
  const saved = savedResumeSessionId(entry);
  const worker = !!entry.launchSettings?.repliesPath;
  if (worker && saved && (liveSessionIds.has(saved) ||
      planEntries.some(other => other.id !== entry.id && savedResumeSessionId(other) === saved))) return null;
  if (saved) return !lookups.sessionExists || await lookups.sessionExists(saved) ? saved : null;
  const discover = worker ? lookups.discoverWorkerSessionId : lookups.discoverSessionId;
  const geminiWorker = worker && entry.kind === "gemini" && entry.launchSettings?.binding;
  if ((!RESTORE_DISCOVERY_KINDS.has(entry.kind) && !geminiWorker) || !discover) return null;
  const exclude = new Set(liveSessionIds);
  for (const other of planEntries) {
    const otherId = other.id === entry.id ? null : savedResumeSessionId(other);
    if (otherId) exclude.add(otherId);
  }
  const found = await discover(exclude);
  return found && !exclude.has(found) ? found : null;
}

/**
 * Whether discovery may bind `sessionId` to a pane now: the pane is still
 * running without one, and no other pane bound it first. A probe can finish
 * after the pane stopped, or after a neighbour claimed the same session.
 */
export function canBindDiscoveredSession(
  session: { status: string; providerSessionId: string | null },
  sessionId: string,
  boundElsewhere: ReadonlySet<string>,
): boolean {
  return session.status === "running" && !session.providerSessionId && !boundElsewhere.has(sessionId);
}

export function shouldConfirmEmbeddedTerminalRestoreShutdown(
  completedBeforeDeadline: boolean,
  ptyHostShutdownConfirmed: boolean,
): boolean {
  return completedBeforeDeadline && ptyHostShutdownConfirmed;
}

export function claudeProjectPathCandidates(projectsDir: string, workspace: string): string[] {
  return Array.from(new Set([
    path.join(projectsDir, encodeClaudeProjectPath(workspace)),
    path.join(projectsDir, legacyEncodeClaudeProjectPath(workspace)),
  ]));
}

// Session discovery accepts files created up to this long before the terminal
// spawned, to absorb clock skew between PTY bookkeeping and file timestamps.
export const SESSION_DISCOVERY_GRACE_MS = 10_000;

export type SessionFileCandidate = { id: string; createdMs: number };

// A long-running session file is rewritten on every turn, so its mtime is
// useless for telling "created by this spawn" apart from "busy neighbor pane"
// (issue #137). Use birthtime when the filesystem provides one; the min()
// guards against tools that backdate mtime below birthtime.
export function effectiveCreationMs(stat: fs.Stats): number {
  return stat.birthtimeMs > 0 ? Math.min(stat.birthtimeMs, stat.mtimeMs) : stat.mtimeMs;
}

export function selectDiscoveredSessionId(
  candidates: SessionFileCandidate[],
  spawnedAtMs: number,
  excludeSessionIds?: ReadonlySet<string>,
): string | null {
  return candidates
    .filter((candidate) => candidate.createdMs >= spawnedAtMs - SESSION_DISCOVERY_GRACE_MS && !excludeSessionIds?.has(candidate.id))
    .sort((left, right) => Math.abs(left.createdMs - spawnedAtMs) - Math.abs(right.createdMs - spawnedAtMs))[0]?.id ?? null;
}

export async function codexSessionIdForWorkspace(
  sessionsDir: string,
  workspace: string,
  spawnedAtMs: number,
  excludeSessionIds?: ReadonlySet<string>,
  workerAttempt?: string,
): Promise<string | null> {
  const sinceMs = spawnedAtMs - SESSION_DISCOVERY_GRACE_MS;
  const files = await codexDiscoveryFiles(sessionsDir, sinceMs, Date.now());
  const candidates: SessionFileCandidate[] = [];
  for (const filePath of files) {
    try {
      const stat = await fs.promises.stat(filePath);
      const createdMs = effectiveCreationMs(stat);
      if (createdMs < sinceMs) continue;
      const metadata = await cachedCodexSessionIdentity(filePath, stat);
      if (!metadata.sessionId || !metadata.cwd || !samePath(metadata.cwd, workspace)) continue;
      if (workerAttempt && !await hasLaunchAttempt(filePath, workerAttempt)) continue;
      candidates.push({ id: metadata.sessionId, createdMs });
    } catch {
      // Codex session discovery is best-effort; a failed file should not block restore.
    }
  }
  if (workerAttempt && candidates.length !== 1) return null;
  return selectDiscoveredSessionId(candidates, spawnedAtMs, excludeSessionIds);
}

// Two Codex panes in the same folder can start in the same millisecond. Only
// the launch message is evidence. A copied transcript or tool output isn't.
async function hasLaunchAttempt(filePath: string, attempt: string): Promise<boolean> {
  const { lines } = await readLeadingLines(filePath, {
    maxBytes: 512_000, maxLines: 240, separator: "\n", dropEmpty: true,
    enough: chunk => chunk.some(line => line.includes('"user_message"')),
  });
  for (const line of lines) {
    const item = parseJsonObject(line);
    const payload = objectProperty(item, "payload");
    if (item?.type !== "event_msg" || payload?.type !== "user_message") continue;
    return typeof payload.message === "string" && matchesLaunchAttempt(payload.message, attempt);
  }
  return false;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Newly spawned panes poll discovery every 750 ms; only the dated folders that
// can hold a session created since the spawn are listed. Wider windows (a
// restore entry created days ago) use the bounded most-recent walk instead.
export const CODEX_DISCOVERY_MAX_DATED_DAYS = 3;
const CODEX_DISCOVERY_WALK_LIMIT = 120;

/**
 * Codex writes rollouts to sessions/YYYY/MM/DD/ named by the session's local
 * start date. Returns the dated folders that can contain a session created in
 * [sinceMs, nowMs] — local and UTC calendar days, so midnight rollover and
 * timezone quirks are covered — or null when the window is too wide.
 */
export function codexDatedSessionDirectories(sessionsDir: string, sinceMs: number, nowMs: number): string[] | null {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(nowMs)) return null;
  const start = Math.min(sinceMs, nowMs);
  const end = Math.max(sinceMs, nowMs);
  if (end - start > CODEX_DISCOVERY_MAX_DATED_DAYS * DAY_MS) return null;
  const days = new Set<string>();
  const add = (ms: number): void => {
    const date = new Date(ms);
    days.add([date.getFullYear(), pad2(date.getMonth() + 1), pad2(date.getDate())].join("/"));
    days.add([date.getUTCFullYear(), pad2(date.getUTCMonth() + 1), pad2(date.getUTCDate())].join("/"));
  };
  for (let ms = start; ms < end; ms += DAY_MS) add(ms);
  add(end);
  return Array.from(days).sort().map((day) => path.join(sessionsDir, ...day.split("/")));
}

/** The *.jsonl files session discovery must inspect for a spawn window. */
export async function codexDiscoveryFiles(sessionsDir: string, sinceMs: number, nowMs: number): Promise<string[]> {
  const rootEntries = await safeReadDirEntries(sessionsDir);
  const years = rootEntries
    .filter((entry) => entry.isDirectory() && /^\d{4}$/.test(entry.name))
    .map((entry) => entry.name);
  const datedDirectories = years.length > 0 ? codexDatedSessionDirectories(sessionsDir, sinceMs, nowMs) : null;
  if (!datedDirectories) {
    // Legacy/flat layouts and long restore windows keep the most-recent walk.
    return (await boundedRecentJsonlFiles(sessionsDir, CODEX_DISCOVERY_WALK_LIMIT)).map((file) => file.filePath);
  }
  // The newest existing dated folder is always included (two readdirs), so a
  // clock or timezone mismatch between Athena and Codex cannot hide a session.
  // A missing folder otherwise just means Codex has not written the session
  // yet; the caller polls again instead of walking the whole history.
  const directories = new Set(datedDirectories);
  const newest = await newestDatedDirectory(sessionsDir, years);
  if (newest) directories.add(newest);
  const files = rootEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => path.join(sessionsDir, entry.name));
  for (const directory of directories) {
    for (const entry of await safeReadDirEntries(directory)) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path.join(directory, entry.name));
    }
  }
  return files;
}

async function newestDatedDirectory(sessionsDir: string, years: string[]): Promise<string | null> {
  const descendingChildren = async (directory: string): Promise<string[]> => (await safeReadDirEntries(directory))
    .filter((entry) => entry.isDirectory() && /^\d{2}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const year of [...years].sort().reverse()) {
    const yearDir = path.join(sessionsDir, year);
    for (const month of await descendingChildren(yearDir)) {
      const day = (await descendingChildren(path.join(yearDir, month)))[0];
      if (day) return path.join(yearDir, month, day);
    }
  }
  return null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

// OpenCode writes sessions to a sqlite database whose filename embeds the
// build channel: `opencode.db` for release channels, `opencode-<channel>.db`
// otherwise. Scanning for every variant keeps discovery working across builds
// and upgrades.
export function openCodeDatabaseCandidates(dataDir = path.join(os.homedir(), ".local", "share", "opencode")): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dataDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^opencode(-[A-Za-z0-9._-]*)?\.db$/.test(name))
    .sort()
    .map((name) => path.join(dataDir, name));
}

export function openCodeSessionCandidates(rows: SqliteValue[][], workspace: string): SessionFileCandidate[] {
  const candidates: SessionFileCandidate[] = [];
  for (const row of rows) {
    const id = typeof row[0] === "string" && row[0] ? row[0] : null;
    const directory = typeof row[1] === "string" && row[1] ? row[1] : null;
    const createdMs = typeof row[2] === "number" ? row[2] : Number(row[2]);
    if (!id || !directory || !Number.isFinite(createdMs)) continue;
    if (!samePath(directory, workspace)) continue;
    candidates.push({ id, createdMs });
  }
  return candidates;
}

const OPENCODE_SESSION_QUERY = [
  "select s.id, coalesce(s.directory, p.worktree), s.time_created",
  "from session s",
  "left join project p on s.project_id = p.id",
  "order by s.time_created desc",
  "limit 40",
].join(" ");

// These probes run synchronously (node:sqlite) on the Electron main thread:
// never wait on a database lock there.
const MAIN_THREAD_SQLITE_OPTIONS = { busyTimeoutMs: 0 } as const;

export async function openCodeSessionIdForWorkspace(
  dbPaths: string[],
  workspace: string,
  spawnedAtMs: number,
  excludeSessionIds?: ReadonlySet<string>,
): Promise<string | null> {
  const existing = dbPaths.filter((dbPath) => fs.existsSync(dbPath));
  // One batch: in-process with node:sqlite, or a single interpreter otherwise.
  // Discovery runs on the Electron main thread and polls on a backoff, so a
  // locked database fails fast instead of stalling the thread.
  const results = await querySqliteBatch(
    existing.map((dbPath) => ({ dbPath, sql: OPENCODE_SESSION_QUERY, params: [] })),
    MAIN_THREAD_SQLITE_OPTIONS,
  );
  const candidates = results.flatMap((rows) => openCodeSessionCandidates(rows, workspace));
  return selectDiscoveredSessionId(candidates, spawnedAtMs, excludeSessionIds);
}

export async function openCodeSessionExists(dbPaths: string[], sessionId: string): Promise<boolean> {
  let sawQueryFailure = false;
  const existing = dbPaths.filter((dbPath) => fs.existsSync(dbPath));
  const results = await querySqliteBatch(existing.map((dbPath) => ({
    dbPath,
    sql: "select count(*) from session where id = ?",
    params: [sessionId],
  })), MAIN_THREAD_SQLITE_OPTIONS);
  for (const rows of results) {
    if (rows.length === 0) {
      sawQueryFailure = true;
      continue;
    }
    if (Number(rows[0]?.[0]) > 0) return true;
  }
  // The saved id only ever came from a successful query of these databases, so
  // a failed re-check (transient lock, missing Python) is treated as "still
  // there": resuming optimistically degrades to an error plus a shell, while
  // launching fresh silently discards the conversation.
  return sawQueryFailure;
}

// Mirror Claude Code's own cwd -> ~/.claude/projects/<dir> encoding exactly:
// every non-alphanumeric character maps one-to-one to "-". So a drive-letter
// colon plus separator becomes a double dash ("C:\\Users" -> "C--Users"), a
// "." becomes "-", and adjacent separators are NOT collapsed. Any divergence
// here makes restore probe the wrong directory and silently launch a fresh
// session instead of resuming the saved one (see issue #173).
function encodeClaudeProjectPath(workspace: string): string {
  return encodeResolvedClaudeProjectPath(path.resolve(workspace));
}

export function encodeResolvedClaudeProjectPath(resolvedWorkspace: string): string {
  return resolvedWorkspace.replace(/[^A-Za-z0-9]/g, "-");
}

// Kept as an extra candidate so sessions saved under Athena's older (incorrect)
// encoding still resolve. New sessions always use encodeClaudeProjectPath.
function legacyEncodeClaudeProjectPath(workspace: string): string {
  return path.resolve(workspace).replace(/:/g, "").replace(/[\\/]/g, "-");
}

const JSONL_WALK_MAX_DIRS = 160;
const JSONL_WALK_MAX_ENTRIES = 1200;

export type RecentJsonlFile = { filePath: string; stat: fs.Stats | null };

/**
 * The `limit` most recently modified *.jsonl files under root, from a bounded
 * walk: directories are visited newest-name-first (dated session folders sort
 * chronologically), at most 160 directories / 1200 entries are inspected, and
 * the walk stops after 2×limit candidates. Stats are returned for reuse.
 */
export async function boundedRecentJsonlFiles(root: string, limit: number): Promise<RecentJsonlFile[]> {
  const files: string[] = [];
  let visitedDirs = 0;
  let inspectedEntries = 0;
  const visit = async (directory: string): Promise<void> => {
    if (visitedDirs >= JSONL_WALK_MAX_DIRS || inspectedEntries >= JSONL_WALK_MAX_ENTRIES) return;
    visitedDirs += 1;
    const entries = (await safeReadDirEntries(directory)).sort((left, right) => right.name.localeCompare(left.name));
    for (const entry of entries) {
      if (inspectedEntries >= JSONL_WALK_MAX_ENTRIES) return;
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath);
      } else if (entry.name.endsWith(".jsonl")) {
        inspectedEntries += 1;
        files.push(entryPath);
        if (files.length >= limit * 2) return;
      } else {
        inspectedEntries += 1;
      }
    }
  };
  await visit(root);
  const withStats = await Promise.all(files.map(async (filePath) => ({ filePath, stat: await safeStat(filePath) })));
  return withStats
    .sort((left, right) => (right.stat?.mtimeMs ?? 0) - (left.stat?.mtimeMs ?? 0))
    .slice(0, limit);
}

export type LeadingLinesOptions = {
  /** Hard cap on bytes read, like the historical single prefix read. */
  maxBytes: number;
  /** Lines kept after splitting (and dropping empties, when requested). */
  maxLines: number;
  separator: string | RegExp;
  dropEmpty: boolean;
  /** First read size; later reads double until maxBytes. */
  initialBytes?: number;
  /** Known file size, to size buffers and skip the EOF probe. */
  size?: number;
  /** Stop early once the complete lines read so far suffice. */
  enough?: (lines: readonly string[]) => boolean;
};

export type LeadingLines = { lines: string[]; bytesRead: number };

export const LEADING_LINES_INITIAL_BYTES = 32 * 1024;

/**
 * Returns exactly what
 *   prefix(maxBytes).split(separator)[.filter(Boolean)].slice(0, maxLines)
 * would, but reads progressively: 32 KiB first, then doubling, stopping as
 * soon as maxLines complete lines (or `enough`) are available. Lines are cut
 * only at "\n" bytes, so UTF-8 sequences and "\r\n" pairs are never split;
 * an unterminated tail is included only at EOF or at the byte cap, just like
 * the single-read version.
 */
export async function readLeadingLines(filePath: string, options: LeadingLinesOptions): Promise<LeadingLines> {
  const maxLines = Math.max(0, options.maxLines);
  const knownSize = options.size !== undefined && Number.isFinite(options.size) && options.size >= 0 ? options.size : null;
  const limit = Math.max(0, Math.min(Math.floor(options.maxBytes), knownSize ?? Number.MAX_SAFE_INTEGER));
  const lines: string[] = [];
  const push = (text: string, terminated: boolean): void => {
    const segments = text.split(options.separator);
    // A region ending in "\n" splits into [...lines, ""]; the trailing empty
    // piece is the start of the next region, not a line of its own.
    if (terminated) segments.pop();
    for (const segment of segments) {
      if (!options.dropEmpty || segment) lines.push(segment);
    }
  };
  if (limit === 0) {
    push("", false);
    return { lines: lines.slice(0, maxLines), bytesRead: 0 };
  }
  const handle = await fs.promises.open(filePath, "r");
  try {
    let buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(1, options.initialBytes ?? LEADING_LINES_INITIAL_BYTES)));
    let total = 0;
    let parsedUpTo = 0;
    while (total < limit) {
      if (total === buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(limit, buffer.length * 2));
        buffer.copy(grown, 0, 0, total);
        buffer = grown;
      }
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total < buffer.length && total < limit && knownSize === null) continue;
      const lastNewline = buffer.lastIndexOf(0x0a, total - 1);
      if (lastNewline >= parsedUpTo) {
        push(buffer.toString("utf8", parsedUpTo, lastNewline + 1), true);
        parsedUpTo = lastNewline + 1;
        if (lines.length >= maxLines || options.enough?.(lines)) {
          return { lines: lines.slice(0, maxLines), bytesRead: total };
        }
      }
    }
    push(buffer.toString("utf8", parsedUpTo, total), false);
    return { lines: lines.slice(0, maxLines), bytesRead: total };
  } finally {
    await handle.close();
  }
}

export type TrailingLines = { lines: string[]; fromStart: boolean; bytesRead: number };

/**
 * The complete lines in the last `maxBytes` of a file, for logs that only
 * grow. A line cut by the start of the window is dropped (one byte before the
 * window is read to tell), so a UTF-8 sequence is never split; an
 * unterminated last line is kept, as readLeadingLines keeps one at EOF.
 * Empty lines are dropped. `fromStart` says whether the whole file was read.
 */
export async function readTrailingLines(filePath: string, maxBytes: number): Promise<TrailingLines> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    const windowBytes = Math.max(0, Math.min(size, Math.floor(maxBytes)));
    const fromStart = windowBytes === size;
    const readFrom = fromStart ? 0 : size - windowBytes - 1;
    const buffer = Buffer.allocUnsafe(size - readFrom);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, readFrom + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const firstLineStart = fromStart ? 0 : buffer.indexOf(0x0a) + 1;
    const text = firstLineStart > 0 || fromStart ? buffer.toString("utf8", firstLineStart, total) : "";
    return { lines: text.split(/\r?\n/).filter(Boolean), fromStart, bytesRead: total };
  } finally {
    await handle.close();
  }
}

type CodexSessionIdentity = { sessionId: string | null; cwd: string | null };

const CODEX_IDENTITY_CACHE_MAX_ENTRIES = 256;
const codexIdentityCache = new Map<string, { birthtimeMs: number; mtimeMs: number; size: number; identity: CodexSessionIdentity }>();

// A newly discovered rollout can precede Codex's SQLite entry. Reuse its exact
// identity without scanning the user's history again or guessing from a file name.
export function discoveredCodexRollout(workspace: string, sessionId: string): string | undefined {
  let match: string | undefined;
  for (const [file, { identity }] of codexIdentityCache) {
    if (identity.sessionId !== sessionId || !identity.cwd || !samePath(identity.cwd, workspace)) continue;
    if (match) return undefined;
    match = file;
  }
  return match;
}

/**
 * Discovery polls the same few rollout files every 750 ms. Their identity
 * comes from the session_meta header of an append-only log, so a complete
 * identity stays valid while the file only grows.
 */
async function cachedCodexSessionIdentity(filePath: string, stat: fs.Stats): Promise<CodexSessionIdentity> {
  const cached = codexIdentityCache.get(filePath);
  if (cached && cached.birthtimeMs === stat.birthtimeMs) {
    const complete = Boolean(cached.identity.sessionId && cached.identity.cwd);
    if ((complete && stat.size >= cached.size) || (cached.mtimeMs === stat.mtimeMs && cached.size === stat.size)) {
      codexIdentityCache.delete(filePath);
      codexIdentityCache.set(filePath, cached);
      return cached.identity;
    }
  }
  const identity = await readCodexSessionIdentity(filePath, stat.size);
  codexIdentityCache.delete(filePath);
  codexIdentityCache.set(filePath, { birthtimeMs: stat.birthtimeMs, mtimeMs: stat.mtimeMs, size: stat.size, identity });
  while (codexIdentityCache.size > CODEX_IDENTITY_CACHE_MAX_ENTRIES) {
    const oldest = codexIdentityCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    codexIdentityCache.delete(oldest);
  }
  return identity;
}

async function readCodexSessionIdentity(filePath: string, size?: number): Promise<CodexSessionIdentity> {
  const { lines } = await readLeadingLines(filePath, {
    maxBytes: 512_000,
    maxLines: 240,
    separator: "\n",
    dropEmpty: false,
    size,
    enough: (read) => {
      const identity = codexIdentityFromLines(read);
      return Boolean(identity.sessionId && identity.cwd);
    },
  });
  return codexIdentityFromLines(lines);
}

function codexIdentityFromLines(lines: readonly string[]): CodexSessionIdentity {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  for (const line of lines) {
    const entry = parseJsonObject(line);
    if (!entry) continue;
    const entryType = stringProperty(entry, "type");
    const payload = objectProperty(entry, "payload");
    if (entryType === "session_meta") {
      sessionId = stringProperty(payload, "id") ?? sessionId;
      cwd = stringProperty(payload, "cwd") ?? cwd;
    } else if (entryType === "turn_context") {
      cwd = stringProperty(payload, "cwd") ?? cwd;
    }
    if (sessionId && cwd) break;
  }
  return { sessionId, cwd };
}

async function safeReadDirEntries(directory: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function safeStat(filePath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(filePath);
  } catch {
    return null;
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

function objectProperty(value: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  const item = value?.[key];
  return item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
}

function stringProperty(value: Record<string, unknown> | null, key: string): string | null {
  const item = value?.[key];
  return typeof item === "string" && item.trim() ? item.trim() : null;
}

function samePath(candidate: string, root: string): boolean {
  try {
    return path.resolve(candidate) === path.resolve(root);
  } catch {
    return candidate === root;
  }
}

function restoreWorkspaceSet(workspaces?: string[]): Set<string> | null {
  if (!workspaces || workspaces.length === 0) return null;
  const normalized = workspaces
    .map((workspace) => normalizeRestoreWorkspace(workspace))
    .filter(Boolean);
  return normalized.length > 0 ? new Set(normalized) : null;
}

function normalizeRestoreWorkspace(workspace: string): string {
  try {
    // Match the project catalog even when a Windows drive is reopened with
    // different case or its WSL spelling. Keep POSIX project names distinct.
    if (isWindowsPath(workspace) || /^[\\/]{2}/.test(workspace)) {
      return normalizeComparablePath(path.win32.normalize(workspace));
    }
    return normalizeComparablePath(workspace.startsWith("/") ? path.posix.normalize(workspace) : path.resolve(workspace));
  } catch {
    return workspace;
  }
}
