// Orchestrator mode: one agent pane (the orchestrator) hands tasks to other agent panes (its workers) through a
// mailbox of files inside its workspace, and ATHENA carries them.
//
//   <workspace>/.athena/orchestrator/<id>/
//     tasks/NN-<agent>-<name>.md   written by the orchestrator: a header (model, effort...), `---`, the prompt
//     replies/<same name>          written by the worker (or by ATHENA when no worker can answer)
//     README.md                    the protocol, for the orchestrator agent
//     status.md                    every task with its worker, state and reply path
//     state.json                   what ATHENA already did, so a restart repeats nothing
//
// The same files work for Codex, Claude and Gemini (Gemini panes have no per-session MCP tools), and any of the
// three can call the others. ATHENA polls the mailboxes; opens a visible worker pane per new <agent>-<name> with the
// model and effort the task chose, messages the running worker for a later task with the same settings, restarts it
// on its own conversation when the settings change, and tells the orchestrator when a reply is ready. This module
// holds no PTY or Electron state: it reaches panes through a small host interface, which embedded-terminal.ts
// implements.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { AGENT_EFFORTS, isAgentEffort, type AgentEffort } from "./terminal-launch.js";
import { defaultTerminalTitle } from "./terminal-titles.js";

export type OrchestratorAgentKind = "codex" | "claude" | "gemini";

export const ORCHESTRATOR_AGENT_KINDS: readonly OrchestratorAgentKind[] = ["codex", "claude", "gemini"];
export const ORCHESTRATOR_UNSUPPORTED_MESSAGE = "Orchestrator mode is available for Codex, Claude and Gemini panes.";
export const ORCHESTRATOR_MESSAGE_SOURCE = "athena-orchestrator";
// Not a spending cap: it only stops a runaway loop of new workers.
export const ORCHESTRATOR_MAX_WORKERS = 8;
export const ORCHESTRATOR_POLL_MS = 1_500;
// A pane that has just opened is still starting its agent CLI, and input typed into it then can be lost.
export const ORCHESTRATOR_FOLLOW_UP_GRACE_MS = 10_000;
// How long after the mode is turned on (or restored) a working task's worker may be missing before ATHENA answers
// for it. After a restart the workers come back one by one, possibly after their orchestrator.
export const ORCHESTRATOR_MISSING_WORKER_GRACE_MS = 120_000;
// How long nothing may move in the pane of a worker that owes a reply before its orchestrator is told.
export const ORCHESTRATOR_STALL_MS = 5 * 60_000;
// How long a task may go unanswered, its worker's pane still moving, before its orchestrator is told, once.
export const ORCHESTRATOR_LONG_TASK_MS = 60 * 60_000;

const TASK_FILE_PATTERN = /^(\d{2,})-(codex|claude|gemini)-([a-z0-9][a-z0-9-]{0,39})\.md$/i;
const WORKER_KEY_PATTERN = /^(codex|claude|gemini)-([a-z0-9][a-z0-9-]{0,39})$/i;
const MAILBOX_ID_PATTERN = /^[0-9a-f]{8}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const HEADER_LINE_PATTERN = /^([A-Za-z-]+)\s*:\s*(.*)$/;
const HEADER_KEYS: ReadonlySet<string> = new Set(["model", "effort", "fresh", "context-from", "stop"]);
const DEFAULT_MODEL = "default";

export type ParsedTaskFile = {
  file: string;
  number: number;
  agent: OrchestratorAgentKind;
  name: string;
};

/** A task file name `NN-<agent>-<name>.md`; case is normalized, nothing else is guessed. */
export function parseTaskFileName(fileName: string): ParsedTaskFile | null {
  const match = TASK_FILE_PATTERN.exec(fileName);
  if (!match) return null;
  return {
    file: fileName,
    number: Number(match[1]),
    agent: match[2].toLowerCase() as OrchestratorAgentKind,
    name: match[3].toLowerCase(),
  };
}

export type TaskContent =
  | { kind: "work"; model: string; effort: AgentEffort; fresh: boolean; contextFrom: string[]; prompt: string }
  | { kind: "stop" };

export type TaskContentResult = { content: TaskContent; errors?: undefined } | { content?: undefined; errors: string[] };

const NO_SEPARATOR = "there is no line that is exactly --- after the header: start the file with the model: and effort: lines, then a line ---, then the prompt";

/**
 * A task file's content: header lines `key: value` (model, effort, and optionally fresh, context-from, stop), a line
 * that is exactly `---`, then the prompt. Keys are case-insensitive; CRLF line ends and a UTF-8 BOM are accepted. A
 * stop task needs only `stop: true`. Anything else that does not fit is an error, never a guess.
 */
export function parseTaskContent(text: string): TaskContentResult {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const separator = lines.findIndex((line) => line.trimEnd() === "---");
  const errors: string[] = [];
  const fields = new Map<string, string>();
  let malformed = false;
  for (const raw of separator >= 0 ? lines.slice(0, separator) : lines) {
    const line = raw.trim();
    if (!line) continue;
    const match = HEADER_LINE_PATTERN.exec(line);
    if (!match) {
      malformed = true;
      errors.push(`the header line "${clip(line)}" is not "key: value"`);
      continue;
    }
    const key = match[1].toLowerCase();
    if (!HEADER_KEYS.has(key)) errors.push(`"${clip(key)}:" is not a header line ATHENA knows (model, effort, fresh, context-from, stop)`);
    else if (fields.has(key)) errors.push(`the ${key}: line appears twice`);
    else fields.set(key, match[2].trim());
  }
  // Without a --- line, text that is not all header lines is a prompt written without its header.
  if (separator < 0 && malformed) return { errors: [NO_SEPARATOR] };

  const stop = booleanField(fields, "stop", errors);
  const fresh = booleanField(fields, "fresh", errors);
  const contextFrom: string[] = [];
  for (const entry of (fields.get("context-from") ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
    if (WORKER_KEY_PATTERN.test(entry)) contextFrom.push(entry.toLowerCase());
    else errors.push(`context-from: "${clip(entry)}" is not <agent>-<name> (agent codex, claude or gemini)`);
  }
  if (stop) return errors.length > 0 ? { errors } : { content: { kind: "stop" } };

  if (separator < 0) errors.push(NO_SEPARATOR);
  const model = fields.get("model");
  if (model === undefined) errors.push("the model: line is missing");
  else if (model.toLowerCase() !== DEFAULT_MODEL && !MODEL_PATTERN.test(model)) {
    errors.push(`model "${clip(model)}" is not valid: write default or a model id of letters, digits and . _ : / - (up to 80 characters, starting with a letter or digit)`);
  }
  const effort = fields.get("effort")?.toLowerCase();
  if (effort === undefined) errors.push("the effort: line is missing");
  else if (!isAgentEffort(effort)) errors.push(`effort "${clip(effort)}" is not valid: write low, medium, high, xhigh or max`);
  const prompt = separator >= 0 ? lines.slice(separator + 1).join("\n").trim() : "";
  if (separator >= 0 && !prompt) errors.push("the prompt after the --- line is empty");
  if (errors.length > 0 || model === undefined || !isAgentEffort(effort)) return { errors };
  return {
    content: {
      kind: "work",
      model: model.toLowerCase() === DEFAULT_MODEL ? DEFAULT_MODEL : model,
      effort,
      fresh,
      contextFrom,
      prompt,
    },
  };
}

function booleanField(fields: Map<string, string>, key: string, errors: string[]): boolean {
  const value = fields.get(key);
  if (value === undefined) return false;
  if (/^true$/i.test(value)) return true;
  if (/^false$/i.test(value)) return false;
  errors.push(`${key}: must be true or false, not "${clip(value)}"`);
  return false;
}

function clip(text: string): string {
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

export function supportsOrchestrator(kind: string): kind is OrchestratorAgentKind {
  return (ORCHESTRATOR_AGENT_KINDS as readonly string[]).includes(kind);
}

export function newOrchestratorId(): string {
  return randomBytes(4).toString("hex");
}

export function isOrchestratorId(value: unknown): value is string {
  return typeof value === "string" && MAILBOX_ID_PATTERN.test(value);
}

/** The pane title of the worker `<agent>-<name>`: the agent's default pane title, a middle dot and the name. */
/** The mailbox id in a worker's replies folder (`.athena/orchestrator/<id>/replies`), or null. */
export function orchestratorIdOfRepliesPath(repliesPath: string | null | undefined): string | null {
  const id = repliesPath?.split("/")[2];
  return isOrchestratorId(id) ? id : null;
}

export function orchestratorWorkerTitle(agent: OrchestratorAgentKind, name: string): string {
  return `${defaultTerminalTitle(agent)} · ${name}`;
}

export type OrchestratorMailboxPaths = {
  dir: string;
  tasksDir: string;
  repliesDir: string;
  readmePath: string;
  statusPath: string;
  statePath: string;
  gitignorePath: string;
};

export function orchestratorMailboxPaths(workspace: string, id: string): OrchestratorMailboxPaths {
  const athenaDir = path.join(path.resolve(workspace), ".athena");
  const dir = path.join(athenaDir, "orchestrator", id);
  return {
    dir,
    tasksDir: path.join(dir, "tasks"),
    repliesDir: path.join(dir, "replies"),
    readmePath: path.join(dir, "README.md"),
    statusPath: path.join(dir, "status.md"),
    statePath: path.join(dir, "state.json"),
    gitignorePath: path.join(athenaDir, ".gitignore"),
  };
}

export type FileObservation = { size: number; mtimeMs: number };

/** Agents may still be writing a file: it counts once it is non-empty and unchanged since the previous pass. */
export function isStableObservation(previous: FileObservation | undefined, current: FileObservation): boolean {
  return current.size > 0 && previous !== undefined && previous.size === current.size && previous.mtimeMs === current.mtimeMs;
}

export type OrchestratorPane = {
  id: string;
  kind: string;
  title: string;
  workspace: string;
  createdAt: string;
  // The agent's own conversation id, once known; a restart resumes it.
  providerSessionId?: string | null;
  // The mailbox id of the orchestrator ATHENA opened this pane for; absent for a pane the user opened.
  workerOf?: string | null;
  // When the pane last printed anything (epoch ms); null when it has printed nothing since ATHENA started.
  lastOutputAt?: number | null;
};

function workspaceRelative(workspace: string, target: string): string {
  return path.relative(path.resolve(workspace), target).split(path.sep).join("/");
}

export type OrchestratorWorkerLaunch = {
  kind: OrchestratorAgentKind;
  title: string;
  // What the worker is told at launch: where its task is and where its reply goes.
  task: string;
  // null runs the agent's own configured model.
  model: string | null;
  effort: AgentEffort;
  sessionLabel: string;
  resumeSessionId: string | null;
  // The mailbox's replies folder as the worker sees it from the workspace it runs in, with forward slashes. A
  // Claude worker is launched able to write there without asking.
  repliesPath: string;
};

export type OrchestratorMessageState = "pending" | "delivered" | "failed" | "unknown";

export type OrchestratorHost = {
  /** The panes that are running now. */
  listPanes(): OrchestratorPane[];
  agentInstalled(kind: OrchestratorAgentKind): Promise<boolean>;
  /** The models an agent offers, one `id<TAB>label` per line, or null when it has no such list. */
  listAgentModels(kind: OrchestratorAgentKind): Promise<string[] | null>;
  /** Opens a visible worker pane; throws when it could not start. */
  spawnWorker(workspace: string, launch: OrchestratorWorkerLaunch): Promise<OrchestratorPane>;
  /** Closes a worker pane and resolves once its process has exited. */
  closeWorker(paneId: string): Promise<void>;
  /** Sends a pane a message that waits while the pane is busy, as long as it runs. Returns the message id. */
  sendMessage(paneId: string, text: string): Promise<string | null>;
  messageState(messageId: string): OrchestratorMessageState;
  now(): number;
};

export type OrchestratorEngineOptions = {
  pollMs?: number;
  maxWorkers?: number;
  followUpGraceMs?: number;
  missingWorkerGraceMs?: number;
  stallMs?: number;
  longTaskMs?: number;
  setTimer?: (callback: () => unknown, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string, error?: unknown) => void;
};

export type OrchestratorAttentionEvent = { id: string; reason: string };

type TaskState =
  | "dispatched"
  | "replied"
  | "not-dispatched"
  | "worker-exited"
  | "already-answered"
  // ATHENA closed the worker (a restart, a replacement, a stop) before it replied: no reply comes.
  | "superseded"
  // A stop task, carried out; ATHENA wrote its reply.
  | "stopped";

type TaskRecord = {
  agent: OrchestratorAgentKind;
  name: string;
  worker: string;
  state: TaskState;
  at: string;
  model: string | null;
  effort: AgentEffort | null;
  // A follow-up handed over as a message; a worker opened for the task gets it at launch and has none.
  handoffMessageId: string | null;
  workerPaneId: string | null;
  announcedAt: string | null;
  announceMessageId: string | null;
  noReplyNoticeAt: string | null;
  // The orchestrator was told that nothing moves in the worker's pane; cleared when the pane moves again.
  stalledNoticeAt: string | null;
  // The orchestrator was told, once, that the task has taken long.
  longTaskNoticeAt: string | null;
  supersededBy: string | null;
};

type WorkerSettings = { model: string; effort: AgentEffort };

type MailboxState = {
  version: 1;
  id: string;
  tasks: Record<string, TaskRecord>;
  // What each worker (`<agent>-<name>`) was last launched with.
  workers: Record<string, WorkerSettings>;
  ignored: string[];
};

type Mailbox = {
  pane: OrchestratorPane;
  id: string;
  workspace: string;
  paths: OrchestratorMailboxPaths;
  state: MailboxState;
  enabledAt: number;
  observed: Map<string, FileObservation>;
  // Valid, stable tasks waiting for their turn (one launch per pass, a just-opened worker).
  waiting: Set<string>;
  // Tasks whose worker finished a turn after receiving them; checked for a reply on the next pass.
  turnsEnded: Set<string>;
  // Tasks whose worker stopped to ask the user something; the orchestrator is told on the next pass.
  askingUser: Set<string>;
  // Tasks ATHENA found unanswered when it reopened: their worker was cut off, and is told once to go on.
  interrupted: Set<string>;
  dirty: boolean;
  lastStatus: string | null;
};

type DispatchOutcome = "done" | "spawned" | "waiting";
type SendResult = { ok: boolean; id: string | null };
type Pass = { panes: OrchestratorPane[]; launched: boolean };

/**
 * Carries tasks and replies for every pane in orchestrator mode. One shared, unref'd timer polls the mailboxes while
 * at least one pane orchestrates; every operation runs in order, so a pass never overlaps a toggle or an exit.
 */
export class OrchestratorEngine {
  private readonly mailboxes = new Map<string, Mailbox>();
  // Worker panes ATHENA is closing itself: their exit is no news for their orchestrator.
  private readonly closedByAthena = new Set<string>();
  private readonly pollMs: number;
  private readonly maxWorkers: number;
  private readonly followUpGraceMs: number;
  private readonly missingWorkerGraceMs: number;
  private readonly stallMs: number;
  private readonly longTaskMs: number;
  private readonly setTimer: (callback: () => unknown, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly log: (message: string, error?: unknown) => void;
  private timer: unknown = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: OrchestratorHost, options: OrchestratorEngineOptions = {}) {
    this.pollMs = options.pollMs ?? ORCHESTRATOR_POLL_MS;
    this.maxWorkers = options.maxWorkers ?? ORCHESTRATOR_MAX_WORKERS;
    this.followUpGraceMs = options.followUpGraceMs ?? ORCHESTRATOR_FOLLOW_UP_GRACE_MS;
    this.missingWorkerGraceMs = options.missingWorkerGraceMs ?? ORCHESTRATOR_MISSING_WORKER_GRACE_MS;
    this.stallMs = options.stallMs ?? ORCHESTRATOR_STALL_MS;
    this.longTaskMs = options.longTaskMs ?? ORCHESTRATOR_LONG_TASK_MS;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return timer;
    });
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.log = options.log ?? ((message, error) => console.warn(`[Athena] ${message}`, error ?? ""));
  }

  isActive(paneId: string): boolean {
    return this.mailboxes.has(paneId);
  }

  /**
   * Turns the mode on for a pane: prepares its mailbox and, unless the pane was restored, tells its agent once.
   * False when the pane already orchestrates.
   */
  enable(pane: OrchestratorPane, id: string, options: { restored?: boolean } = {}): Promise<boolean> {
    return this.serially(() => this.enableNow(pane, id, options.restored ?? false));
  }

  /** Turns the mode off and tells the pane's agent once. False when it was not on. */
  disable(paneId: string): Promise<boolean> {
    return this.serially(() => this.disableNow(paneId));
  }

  /** A pane exited: an orchestrator stops polling, and a worker's unanswered tasks get a reply from ATHENA. */
  paneExited(paneId: string): Promise<void> {
    return this.serially(() => this.paneExitedNow(paneId));
  }

  /**
   * Attention events from the panes. A worker that finishes a turn may have stopped without writing its reply; one
   * that stops to ask the user something (to trust the folder, to approve a command) will not go on until the user
   * answers in its pane.
   */
  noteAttention(event: OrchestratorAttentionEvent): void {
    const asking = WORKER_QUESTION_REASONS.has(event.reason);
    if (event.reason !== "turn-complete" && !asking) return;
    for (const mailbox of this.mailboxes.values()) {
      for (const [file, task] of Object.entries(mailbox.state.tasks)) {
        if (task.state !== "dispatched" || task.announcedAt || task.noReplyNoticeAt) continue;
        if (task.workerPaneId !== event.id) continue;
        // A question can come before the worker has read its handoff; a finished turn only counts after it.
        if (asking) mailbox.askingUser.add(file);
        else if (this.handoffDelivered(task)) mailbox.turnsEnded.add(file);
      }
    }
  }

  /** One polling pass over every active mailbox. */
  scan(): Promise<void> {
    return this.serially(() => this.scanNow());
  }

  /** Stops polling without touching any mailbox (ATHENA is quitting). */
  shutdown(): void {
    this.mailboxes.clear();
    this.stopTimerIfIdle();
  }

  private serially<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private scheduleTimer(): void {
    if (this.timer != null || this.mailboxes.size === 0) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      return this.scan()
        .catch((error) => this.log("Orchestrator polling failed.", error))
        .finally(() => this.scheduleTimer());
    }, this.pollMs);
  }

  private stopTimerIfIdle(): void {
    if (this.mailboxes.size > 0 || this.timer == null) return;
    this.clearTimer(this.timer);
    this.timer = null;
  }

  private async enableNow(pane: OrchestratorPane, id: string, restored: boolean): Promise<boolean> {
    if (!supportsOrchestrator(pane.kind)) throw new Error(ORCHESTRATOR_UNSUPPORTED_MESSAGE);
    if (!isOrchestratorId(id)) throw new Error(`Invalid orchestrator mailbox id: ${id}`);
    if (this.mailboxes.has(pane.id)) return false;
    const workspace = path.resolve(pane.workspace);
    const paths = orchestratorMailboxPaths(workspace, id);
    await fs.promises.mkdir(paths.tasksDir, { recursive: true });
    await fs.promises.mkdir(paths.repliesDir, { recursive: true });
    await writeFileIfMissing(paths.gitignorePath, "*\n");
    const mailbox: Mailbox = {
      pane: { ...pane },
      id,
      workspace,
      paths,
      state: await readMailboxState(paths.statePath, id),
      enabledAt: this.host.now(),
      observed: new Map(),
      waiting: new Set(),
      turnsEnded: new Set(),
      askingUser: new Set(),
      interrupted: new Set(),
      dirty: true,
      lastStatus: null,
    };
    this.recoverLostMessages(mailbox);
    if (restored) {
      for (const [file, task] of Object.entries(mailbox.state.tasks)) {
        if (task.state === "dispatched" && !task.announcedAt) mailbox.interrupted.add(file);
      }
    }
    await fs.promises.writeFile(paths.readmePath, await this.readme(mailbox), "utf8");
    await this.persist(mailbox);
    this.mailboxes.set(pane.id, mailbox);
    this.scheduleTimer();
    if (!restored) await this.send(pane.id, activationMessage(paths));
    return true;
  }

  private async disableNow(paneId: string): Promise<boolean> {
    if (!this.mailboxes.delete(paneId)) return false;
    this.stopTimerIfIdle();
    await this.send(paneId, deactivationMessage());
    return true;
  }

  private async paneExitedNow(paneId: string): Promise<void> {
    if (this.mailboxes.delete(paneId)) this.stopTimerIfIdle();
    // ATHENA closed it itself: whatever it had not answered was already settled then.
    if (this.closedByAthena.delete(paneId)) return;
    for (const mailbox of this.mailboxes.values()) {
      for (const [file, task] of Object.entries(mailbox.state.tasks)) {
        if (task.state !== "dispatched" || task.announcedAt || task.workerPaneId !== paneId) continue;
        await this.answerForWorker(mailbox, file, task, workerExitedReply(task.worker));
      }
      await this.persist(mailbox);
    }
  }

  // Messages still queued when ATHENA closed are failed at the next launch (agent-messages.ts); while ATHENA runs, a
  // failed send is never recorded. So a recorded message that failed was lost to a restart: a "reply ready" notice
  // is sent again, and a follow-up task that never reached its worker is handed over again.
  private recoverLostMessages(mailbox: Mailbox): void {
    for (const [file, task] of Object.entries(mailbox.state.tasks)) {
      if (task.announceMessageId && this.host.messageState(task.announceMessageId) === "failed") {
        task.announcedAt = null;
        task.announceMessageId = null;
      } else if (task.state === "dispatched" && !task.announcedAt && task.handoffMessageId
        && this.host.messageState(task.handoffMessageId) === "failed") {
        delete mailbox.state.tasks[file];
      }
    }
  }

  private handoffDelivered(task: TaskRecord): boolean {
    if (!task.handoffMessageId) return true;
    const state = this.host.messageState(task.handoffMessageId);
    // A message no longer in the store is long delivered.
    return state === "delivered" || state === "unknown";
  }

  private async scanNow(): Promise<void> {
    for (const mailbox of Array.from(this.mailboxes.values())) {
      if (this.mailboxes.get(mailbox.pane.id) !== mailbox) continue;
      try {
        await this.scanMailbox(mailbox);
      } catch (error) {
        this.log(`Orchestrator mailbox ${mailbox.paths.dir} could not be read.`, error);
      }
    }
  }

  private async scanMailbox(mailbox: Mailbox): Promise<void> {
    const panes = this.host.listPanes();
    const self = panes.find((pane) => pane.id === mailbox.pane.id);
    if (self) mailbox.pane = { ...self };
    const pass: Pass = { panes, launched: false };
    await this.dispatchNewTasks(mailbox, pass);
    await this.followTasks(mailbox, pass.panes);
    await this.persist(mailbox);
  }

  private async dispatchNewTasks(mailbox: Mailbox, pass: Pass): Promise<void> {
    const { state, paths } = mailbox;
    const present = new Set<string>();
    const ready: ParsedTaskFile[] = [];
    const ignored: string[] = [];
    for (const entry of await readDirectory(paths.tasksDir)) {
      // Hidden files are editors' and tools' temporary files, not tasks.
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      if (Object.hasOwn(state.tasks, entry.name) || state.ignored.includes(entry.name)) continue;
      const key = observationKey("task", entry.name);
      present.add(key);
      if (!await this.observe(mailbox, key, path.join(paths.tasksDir, entry.name))) continue;
      const parsed = parseTaskFileName(entry.name);
      if (parsed) {
        ready.push(parsed);
      } else {
        state.ignored.push(entry.name);
        ignored.push(entry.name);
        mailbox.dirty = true;
      }
    }
    for (const key of mailbox.observed.keys()) {
      if (key.startsWith("task:") && !present.has(key)) mailbox.observed.delete(key);
    }

    ready.sort((left, right) => left.number - right.number || left.file.localeCompare(right.file));
    mailbox.waiting.clear();
    for (const task of ready) {
      if (await this.dispatch(mailbox, task, pass) === "waiting") mailbox.waiting.add(task.file);
    }
    if (ignored.length > 0) await this.send(mailbox.pane.id, ignoredTasksMessage(ignored, paths.tasksDir));
  }

  private async dispatch(mailbox: Mailbox, task: ParsedTaskFile, pass: Pass): Promise<DispatchOutcome> {
    const taskPath = path.join(mailbox.paths.tasksDir, task.file);
    const replyPath = path.join(mailbox.paths.repliesDir, task.file);
    const worker = orchestratorWorkerTitle(task.agent, task.name);

    // Answered before ATHENA knew about it (a state.json lost or from elsewhere): never hand it out again.
    if (await statFile(replyPath)) {
      this.record(mailbox, task, "already-answered", { announcedAt: this.isoNow() });
      return "done";
    }
    const parsed = parseTaskContent(await readText(taskPath));
    if (parsed.errors) {
      await this.refuse(mailbox, task, [
        `ATHENA did not hand this task over: ${parsed.errors.join("; ")}.`,
        "",
        "Write a new task file that starts like this:",
        "",
        "    model: <model id or alias, or default>",
        "    effort: <low|medium|high|xhigh|max>",
        "    ---",
        "    <the prompt>",
      ].join("\n"));
      return "done";
    }
    const content = parsed.content;
    const existing = this.findRunningWorker(mailbox, pass.panes, task.agent, worker);
    if (content.kind === "stop") return this.stopWorker(mailbox, task, existing, pass);

    const context = this.contextFiles(mailbox, content.contextFrom);
    if (context.missing.length > 0) {
      await this.refuse(mailbox, task, `ATHENA did not hand this task over: context-from names ${context.missing.join(", ")}, which has no tasks in this mailbox.`);
      return "done";
    }
    const settings: WorkerSettings = { model: content.model, effort: content.effort };
    if (existing && !content.fresh) {
      if (this.justOpened(existing)) return "waiting";
      const current = mailbox.state.workers[workerKey(task.agent, task.name)];
      // A pane ATHENA did not launch (no recorded settings) is only ever messaged, never closed.
      if (!current || sameSettings(current, settings)) {
        // A message is typed only into a worker that has been through a turn: one still on the task it was opened
        // with may not have finished starting.
        if (this.onLaunchTask(mailbox, existing)) return "waiting";
        const sent = await this.send(existing.id, followUpMessage(mailbox.pane, taskPath, replyPath, context.files));
        if (!sent.ok) {
          await this.refuse(mailbox, task, `ATHENA could not hand this task to the worker "${worker}". Write a new task file to try again.`);
          return "done";
        }
        this.record(mailbox, task, "dispatched", { handoffMessageId: sent.id, workerPaneId: existing.id, ...settings });
        return "done";
      }
      if (pass.launched) return "waiting";
      if (existing.providerSessionId) return this.restartWorker(mailbox, task, existing, settings, context.files, pass);
      // Its conversation cannot be found yet: a successor takes over, reading what it did.
      return this.startWorker(mailbox, task, settings, context.files, pass, existing, true);
    }
    // No pane to continue in (a first task, `fresh`, or a worker that is gone): whoever carried this name before
    // left its tasks and replies, and the new worker reads them first.
    return this.startWorker(mailbox, task, settings, context.files, pass, content.fresh ? existing : null, true);
  }

  // A new worker pane for the task, given the task at launch. With `withPredecessor`, the handoff first lists the
  // earlier tasks and replies of the same name, if there are any; `replacing` is the running pane it takes over from.
  private async startWorker(
    mailbox: Mailbox,
    task: ParsedTaskFile,
    settings: WorkerSettings,
    contextFiles: string[],
    pass: Pass,
    replacing: OrchestratorPane | null,
    withPredecessor: boolean,
  ): Promise<DispatchOutcome> {
    const worker = orchestratorWorkerTitle(task.agent, task.name);
    // Agent launches are heavy: one per pass.
    if (pass.launched) return "waiting";
    if (this.runningWorkerCount(mailbox, pass.panes, replacing?.id ?? null) >= this.maxWorkers) {
      await this.refuse(mailbox, task, [
        `ATHENA did not start a worker for this task: "${worker}" would be one more worker, and an orchestrator can have`,
        `at most ${this.maxWorkers} running at once. Give the task to a running worker (same <agent>-<name> in the file name),`,
        "or stop one you no longer need with a task whose header is `stop: true`, then write a new task file.",
      ].join(" "));
      return "done";
    }
    if (!await this.agentInstalled(task.agent)) {
      await this.refuse(mailbox, task, `ATHENA did not start a worker for this task: the ${defaultTerminalTitle(task.agent)} CLI is not installed on this machine. Give the task to another agent, or ask the user to install it.`);
      return "done";
    }
    const earlier = withPredecessor ? this.workFiles(mailbox, task.agent, task.name) : [];
    if (replacing) await this.closeWorker(mailbox, replacing, task.file, pass);
    const taskPath = path.join(mailbox.paths.tasksDir, task.file);
    const replyPath = path.join(mailbox.paths.repliesDir, task.file);
    try {
      const pane = await this.host.spawnWorker(mailbox.workspace, {
        kind: task.agent,
        title: worker,
        task: workerHandoff(mailbox.pane, taskPath, replyPath, [...earlier, ...contextFiles]),
        model: launchModel(settings),
        effort: settings.effort,
        sessionLabel: settingsLabel(settings),
        resumeSessionId: null,
        repliesPath: workspaceRelative(mailbox.workspace, mailbox.paths.repliesDir),
      });
      pass.panes.push(pane);
      pass.launched = true;
      mailbox.state.workers[workerKey(task.agent, task.name)] = settings;
      this.record(mailbox, task, "dispatched", { workerPaneId: pane.id, ...settings });
      return "spawned";
    } catch (error) {
      delete mailbox.state.workers[workerKey(task.agent, task.name)];
      await this.refuse(mailbox, task, `ATHENA could not start the worker "${worker}": ${errorText(error)}. Write a new task file to try again.`);
      return "done";
    }
  }

  // The worker's settings changed: reopen its own conversation with the new ones. The task goes in with the launch,
  // as a new worker's does: a message could be typed before the reopened agent is ready to read it.
  private async restartWorker(
    mailbox: Mailbox,
    task: ParsedTaskFile,
    existing: OrchestratorPane,
    settings: WorkerSettings,
    contextFiles: string[],
    pass: Pass,
  ): Promise<DispatchOutcome> {
    const worker = orchestratorWorkerTitle(task.agent, task.name);
    await this.closeWorker(mailbox, existing, task.file, pass);
    const taskPath = path.join(mailbox.paths.tasksDir, task.file);
    const replyPath = path.join(mailbox.paths.repliesDir, task.file);
    try {
      const pane = await this.host.spawnWorker(mailbox.workspace, {
        kind: task.agent,
        title: worker,
        task: followUpMessage(mailbox.pane, taskPath, replyPath, contextFiles),
        model: launchModel(settings),
        effort: settings.effort,
        sessionLabel: settingsLabel(settings),
        resumeSessionId: existing.providerSessionId ?? null,
        repliesPath: workspaceRelative(mailbox.workspace, mailbox.paths.repliesDir),
      });
      pass.panes.push(pane);
      pass.launched = true;
      mailbox.state.workers[workerKey(task.agent, task.name)] = settings;
      this.record(mailbox, task, "dispatched", { workerPaneId: pane.id, ...settings });
      return "spawned";
    } catch (error) {
      delete mailbox.state.workers[workerKey(task.agent, task.name)];
      await this.refuse(mailbox, task, `ATHENA closed the worker "${worker}" to restart it with the new model or effort, but could not reopen it: ${errorText(error)}. Write a new task file to try again.`);
      return "done";
    }
  }

  private async stopWorker(mailbox: Mailbox, task: ParsedTaskFile, existing: OrchestratorPane | null, pass: Pass): Promise<DispatchOutcome> {
    const worker = orchestratorWorkerTitle(task.agent, task.name);
    const replyPath = path.join(mailbox.paths.repliesDir, task.file);
    let text = `The worker "${worker}" was not running, so there was nothing to stop.`;
    if (existing) {
      const dropped = await this.closeWorker(mailbox, existing, task.file, pass);
      text = `ATHENA closed the worker "${worker}" as this task asked; its slot is free.`
        + (dropped.length > 0 ? ` It had not answered ${dropped.join(", ")}: those tasks get no reply.` : "");
    }
    delete mailbox.state.workers[workerKey(task.agent, task.name)];
    await this.writeAthenaReply(replyPath, text);
    this.record(mailbox, task, "stopped");
    return "done";
  }

  // ATHENA closes a worker itself (a restart, a replacement, a stop). The tasks it had not answered are dropped
  // without a reply, and its exit is not reported as the worker giving up. Returns the dropped task files.
  private async closeWorker(mailbox: Mailbox, pane: OrchestratorPane, cause: string, pass: Pass): Promise<string[]> {
    this.closedByAthena.add(pane.id);
    const dropped: string[] = [];
    for (const [file, task] of Object.entries(mailbox.state.tasks)) {
      if (task.state !== "dispatched" || task.announcedAt) continue;
      if (task.workerPaneId !== pane.id && !(task.agent === pane.kind && task.worker === pane.title)) continue;
      // A reply already on disk is still announced.
      if ((await statFile(path.join(mailbox.paths.repliesDir, file)))?.size) continue;
      task.state = "superseded";
      task.supersededBy = cause;
      mailbox.turnsEnded.delete(file);
      mailbox.askingUser.delete(file);
      mailbox.interrupted.delete(file);
      dropped.push(file);
    }
    mailbox.dirty = true;
    try {
      await this.host.closeWorker(pane.id);
    } catch (error) {
      this.log(`Could not close the worker ${pane.title}.`, error);
    }
    const index = pass.panes.findIndex((candidate) => candidate.id === pane.id);
    if (index >= 0) pass.panes.splice(index, 1);
    return dropped;
  }

  private record(mailbox: Mailbox, task: ParsedTaskFile, state: TaskState, fields: Partial<TaskRecord> = {}): void {
    mailbox.state.tasks[task.file] = {
      agent: task.agent,
      name: task.name,
      worker: orchestratorWorkerTitle(task.agent, task.name),
      state,
      at: this.isoNow(),
      model: null,
      effort: null,
      handoffMessageId: null,
      workerPaneId: null,
      announcedAt: null,
      announceMessageId: null,
      noReplyNoticeAt: null,
      stalledNoticeAt: null,
      longTaskNoticeAt: null,
      supersededBy: null,
      ...fields,
    };
    mailbox.dirty = true;
  }

  // The task cannot be handed over: ATHENA writes its reply, which is then announced like any other.
  private async refuse(mailbox: Mailbox, task: ParsedTaskFile, text: string): Promise<void> {
    await this.writeAthenaReply(path.join(mailbox.paths.repliesDir, task.file), text);
    this.record(mailbox, task, "not-dispatched");
  }

  // Whether the worker is still on a task it got at launch: not answered, and no turn of its own ended yet.
  private onLaunchTask(mailbox: Mailbox, pane: OrchestratorPane): boolean {
    return Object.values(mailbox.state.tasks).some((task) => task.state === "dispatched" && task.workerPaneId === pane.id
      && !task.announcedAt && !task.handoffMessageId && !task.noReplyNoticeAt);
  }

  private justOpened(pane: OrchestratorPane): boolean {
    const openedAt = Date.parse(pane.createdAt);
    return Number.isFinite(openedAt) && this.host.now() - openedAt < this.followUpGraceMs;
  }

  // The task and reply files of a worker's earlier tasks, oldest first: the context a successor reads.
  private workFiles(mailbox: Mailbox, agent: OrchestratorAgentKind, name: string): string[] {
    const files: Array<{ number: number; paths: string[] }> = [];
    for (const [file, task] of Object.entries(mailbox.state.tasks)) {
      if (task.agent !== agent || task.name !== name || task.state === "not-dispatched" || task.state === "stopped") continue;
      const paths = [path.join(mailbox.paths.tasksDir, file)];
      const replyPath = path.join(mailbox.paths.repliesDir, file);
      if (fileHasContent(replyPath)) paths.push(replyPath);
      files.push({ number: parseTaskFileName(file)?.number ?? 0, paths });
    }
    return files.sort((left, right) => left.number - right.number).flatMap((entry) => entry.paths);
  }

  private contextFiles(mailbox: Mailbox, keys: string[]): { files: string[]; missing: string[] } {
    const files: string[] = [];
    const missing: string[] = [];
    for (const key of keys) {
      const match = WORKER_KEY_PATTERN.exec(key);
      const found = match ? this.workFiles(mailbox, match[1] as OrchestratorAgentKind, match[2]) : [];
      if (found.length === 0) missing.push(key);
      files.push(...found);
    }
    return { files, missing };
  }

  private async followTasks(mailbox: Mailbox, panes: OrchestratorPane[]): Promise<void> {
    const now = this.host.now();
    for (const [file, task] of Object.entries(mailbox.state.tasks)) {
      if (task.announcedAt || task.state === "already-answered" || task.state === "superseded") continue;
      const replyPath = path.join(mailbox.paths.repliesDir, file);
      if (task.state === "dispatched") {
        const worker = this.findWorker(mailbox, panes, task);
        if (worker && task.workerPaneId !== worker.id) {
          task.workerPaneId = worker.id;
          mailbox.dirty = true;
        } else if (!worker && now - mailbox.enabledAt >= this.missingWorkerGraceMs) {
          await this.answerForWorker(mailbox, file, task, workerMissingReply(task.worker));
        }
      }
      const key = observationKey("reply", file);
      if (await this.observe(mailbox, key, replyPath)) {
        const sent = await this.send(mailbox.pane.id, replyReadyMessage(task.worker, file, replyPath));
        if (!sent.ok) continue;
        task.announcedAt = new Date(now).toISOString();
        task.announceMessageId = sent.id;
        if (task.state === "dispatched") task.state = "replied";
        mailbox.observed.delete(key);
        mailbox.turnsEnded.delete(file);
        mailbox.askingUser.delete(file);
        mailbox.interrupted.delete(file);
        mailbox.dirty = true;
        continue;
      }
      if (mailbox.interrupted.has(file)) await this.resumeInterrupted(mailbox, file, task, panes);
      const asking = mailbox.askingUser.delete(file);
      const ended = mailbox.turnsEnded.delete(file);
      if (task.state === "dispatched" && (asking || ended) && !task.noReplyNoticeAt) {
        // The worker may have written its reply as its turn ended; that one is announced when it settles.
        if ((await statFile(replyPath))?.size) continue;
        const sent = await this.send(mailbox.pane.id, asking ? askingUserMessage(task.worker, file) : noReplyMessage(task.worker, replyPath));
        if (!sent.ok) continue;
        task.noReplyNoticeAt = new Date(now).toISOString();
        mailbox.dirty = true;
      }
      if (task.state === "dispatched") await this.watchSilence(mailbox, file, task, this.findWorker(mailbox, panes, task));
    }
  }

  // A worker that owes a reply and is neither answering nor closing: the orchestrator would wait for ever. It is
  // told when nothing has moved in the worker's pane for a while (stuck, or stopped at a question nobody recognised),
  // and once when the task has taken long while the pane still moves (a command of the worker's that never ends).
  // Only the time ATHENA has been watching counts, not the time it was closed.
  private async watchSilence(mailbox: Mailbox, file: string, task: TaskRecord, worker: OrchestratorPane | null): Promise<void> {
    if (!worker) return;
    const now = this.host.now();
    const lastOutputAt = worker.lastOutputAt ?? 0;
    if (task.stalledNoticeAt && lastOutputAt > Date.parse(task.stalledNoticeAt)) {
      task.stalledNoticeAt = null;
      mailbox.dirty = true;
    }
    const watchedSince = Math.max(Date.parse(task.at) || 0, mailbox.enabledAt);
    if (!task.stalledNoticeAt && now - Math.max(watchedSince, lastOutputAt) >= this.stallMs) {
      const sent = await this.send(mailbox.pane.id, stalledMessage(task.worker, file, this.stallMs));
      if (!sent.ok) return;
      task.stalledNoticeAt = new Date(now).toISOString();
      mailbox.dirty = true;
      return;
    }
    if (!task.stalledNoticeAt && !task.longTaskNoticeAt && now - watchedSince >= this.longTaskMs) {
      const sent = await this.send(mailbox.pane.id, longTaskMessage(task.worker, file, this.longTaskMs));
      if (!sent.ok) return;
      task.longTaskNoticeAt = new Date(now).toISOString();
      mailbox.dirty = true;
    }
  }

  // A pane another orchestrator opened for itself is never this one's worker, whatever its name.
  // ATHENA was closed while this task's worker was on it. Its pane came back on the same conversation, but nothing
  // tells the agent to go on: ATHENA does, once, when the pane has had time to start.
  private async resumeInterrupted(mailbox: Mailbox, file: string, task: TaskRecord, panes: OrchestratorPane[]): Promise<void> {
    const replyPath = path.join(mailbox.paths.repliesDir, file);
    if (task.state !== "dispatched" || (await statFile(replyPath))?.size) {
      mailbox.interrupted.delete(file);
      return;
    }
    const worker = this.findWorker(mailbox, panes, task);
    if (!worker || this.justOpened(worker)) return;
    const sent = await this.send(worker.id, resumeMessage(mailbox.pane, path.join(mailbox.paths.tasksDir, file), replyPath));
    if (!sent.ok) return;
    mailbox.interrupted.delete(file);
    task.handoffMessageId = sent.id;
    task.workerPaneId = worker.id;
    mailbox.dirty = true;
  }

  private findRunningWorker(mailbox: Mailbox, panes: OrchestratorPane[], agent: OrchestratorAgentKind, title: string): OrchestratorPane | null {
    return panes.find((pane) => pane.id !== mailbox.pane.id && pane.kind === agent && pane.title === title
      && samePath(pane.workspace, mailbox.workspace) && (pane.workerOf == null || pane.workerOf === mailbox.id)) ?? null;
  }

  private findWorker(mailbox: Mailbox, panes: OrchestratorPane[], task: TaskRecord): OrchestratorPane | null {
    const others = panes.filter((pane) => pane.id !== mailbox.pane.id && (pane.workerOf == null || pane.workerOf === mailbox.id));
    return others.find((pane) => pane.id === task.workerPaneId)
      ?? this.findRunningWorker(mailbox, panes, task.agent, task.worker);
  }

  private runningWorkerCount(mailbox: Mailbox, panes: OrchestratorPane[], excludeId: string | null): number {
    const running = new Set<string>();
    for (const task of Object.values(mailbox.state.tasks)) {
      if (task.state === "already-answered" || task.state === "not-dispatched" || task.state === "stopped") continue;
      const worker = this.findWorker(mailbox, panes, task);
      if (worker) running.add(worker.id);
    }
    for (const key of Object.keys(mailbox.state.workers)) {
      const match = WORKER_KEY_PATTERN.exec(key);
      if (!match) continue;
      const agent = match[1] as OrchestratorAgentKind;
      const worker = this.findRunningWorker(mailbox, panes, agent, orchestratorWorkerTitle(agent, match[2]));
      if (worker) running.add(worker.id);
    }
    if (excludeId) running.delete(excludeId);
    return running.size;
  }

  // The worker can no longer answer: ATHENA writes the reply instead, unless the worker already wrote one.
  private async answerForWorker(mailbox: Mailbox, file: string, task: TaskRecord, text: string): Promise<void> {
    const replyPath = path.join(mailbox.paths.repliesDir, file);
    if ((await statFile(replyPath))?.size) return;
    await this.writeAthenaReply(replyPath, text);
    task.state = "worker-exited";
    mailbox.turnsEnded.delete(file);
    mailbox.askingUser.delete(file);
    mailbox.interrupted.delete(file);
    mailbox.dirty = true;
  }

  private async writeAthenaReply(replyPath: string, text: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(replyPath), { recursive: true });
    await fs.promises.writeFile(replyPath, `# Reply written by ATHENA\n\n${text}\n`, "utf8");
  }

  private async observe(mailbox: Mailbox, key: string, filePath: string): Promise<boolean> {
    const stat = await statFile(filePath);
    if (!stat) {
      mailbox.observed.delete(key);
      return false;
    }
    const current = { size: stat.size, mtimeMs: stat.mtimeMs };
    const previous = mailbox.observed.get(key);
    mailbox.observed.set(key, current);
    return isStableObservation(previous, current);
  }

  private async agentInstalled(kind: OrchestratorAgentKind): Promise<boolean> {
    try {
      return await this.host.agentInstalled(kind);
    } catch (error) {
      this.log(`Could not check whether ${kind} is installed.`, error);
      return false;
    }
  }

  private async send(paneId: string, text: string): Promise<SendResult> {
    try {
      return { ok: true, id: await this.host.sendMessage(paneId, text) };
    } catch (error) {
      this.log("Orchestrator message could not be sent.", error);
      return { ok: false, id: null };
    }
  }

  private isoNow(): string {
    return new Date(this.host.now()).toISOString();
  }

  private async persist(mailbox: Mailbox): Promise<void> {
    const status = statusDocument(mailbox, this.maxWorkers);
    if (!mailbox.dirty && status === mailbox.lastStatus) return;
    // Someone may have deleted the mailbox folder while the mode was on.
    await fs.promises.mkdir(mailbox.paths.dir, { recursive: true });
    if (mailbox.dirty) {
      await writeFileReplacing(mailbox.paths.statePath, `${JSON.stringify(mailbox.state, null, 2)}\n`);
      mailbox.dirty = false;
    }
    if (status !== mailbox.lastStatus) {
      await fs.promises.writeFile(mailbox.paths.statusPath, status, "utf8");
      mailbox.lastStatus = status;
    }
  }

  private async readme(mailbox: Mailbox): Promise<string> {
    const own = mailbox.pane.kind as OrchestratorAgentKind;
    const installed: OrchestratorAgentKind[] = [];
    const missing: OrchestratorAgentKind[] = [];
    for (const kind of ORCHESTRATOR_AGENT_KINDS) (await this.agentInstalled(kind) ? installed : missing).push(kind);
    let geminiModels: string[] | null = null;
    if (installed.includes("gemini")) {
      try {
        geminiModels = await this.host.listAgentModels("gemini");
      } catch (error) {
        this.log("Could not list the Gemini models.", error);
      }
    }
    return readmeDocument({ paths: mailbox.paths, workspace: mailbox.workspace, maxWorkers: this.maxWorkers, own, installed, missing, geminiModels, stallMs: this.stallMs, longTaskMs: this.longTaskMs });
  }
}

function workerKey(agent: OrchestratorAgentKind, name: string): string {
  return `${agent}-${name}`;
}

function sameSettings(left: WorkerSettings, right: WorkerSettings): boolean {
  return left.model === right.model && left.effort === right.effort;
}

function launchModel(settings: WorkerSettings): string | null {
  return settings.model === DEFAULT_MODEL ? null : settings.model;
}

/** What a worker's pane shows next to its title: `<model> · <effort>`. */
function settingsLabel(settings: WorkerSettings): string {
  return `${settings.model} · ${settings.effort}`;
}

function activationMessage(paths: OrchestratorMailboxPaths): string {
  return [
    "Orchestrator mode is on for this pane.",
    "You can now hand tasks to Codex, Claude and Gemini agents that ATHENA opens as visible panes in this folder, and read their replies.",
    `Before delegating anything, read the instructions in ${paths.readmePath}`,
  ].join(" ");
}

function deactivationMessage(): string {
  return "Orchestrator mode is off for this pane. ATHENA no longer dispatches your task files or announces replies; worker panes that are open keep running.";
}

function replyReadyMessage(worker: string, file: string, replyPath: string): string {
  return `ATHENA orchestrator: the reply to ${file} (${worker}) is ready. Read it in ${replyPath}`;
}

// Prompts a worker can stop at, as the attention tracker names them.
const WORKER_QUESTION_REASONS: ReadonlySet<string> = new Set(["approval", "question", "trust", "yes-no"]);

function askingUserMessage(worker: string, file: string): string {
  return `ATHENA orchestrator: ${worker} is asking the user a question in its pane (for example, whether to trust this folder) and will not go on with ${file} until the user answers there. Only the user can answer it. ATHENA holds anything you send to ${worker} until then, and tells you when the reply appears.`;
}

function noReplyMessage(worker: string, replyPath: string): string {
  return `ATHENA orchestrator: ${worker} finished a turn without writing its reply to ${replyPath}. It may be waiting for input or permission in its pane; ATHENA tells you when the reply appears.`;
}

function minutes(durationMs: number): number {
  return Math.round(durationMs / 60_000);
}

function stalledMessage(worker: string, file: string, stillMs: number): string {
  return `ATHENA orchestrator: ${worker} has not replied to ${file}, and nothing has moved in its pane for ${minutes(stillMs)} minutes. It may be stuck, or stopped at a question ATHENA did not recognise; if it is a question, only the user can answer it. It may also be working without showing it. ATHENA has not closed it and will not: do not stop or replace it on your own because of this notice. Tell the user, who can look at that pane and decide. ATHENA still tells you if the reply appears.`;
}

function longTaskMessage(worker: string, file: string, takenMs: number): string {
  return `ATHENA orchestrator: ${worker} has been on ${file} for ${minutes(takenMs)} minutes without replying. Its pane is still moving, so it may be a long task, or a command of its own that never ends. ATHENA has not closed it and will not: do not stop or replace it on your own because of this notice. If you expected the reply sooner, tell the user, who can look at that pane and decide. ATHENA says this once, and still tells you when the reply appears.`;
}

function ignoredTasksMessage(files: string[], tasksDir: string): string {
  return [
    `ATHENA orchestrator: ignored ${files.join(", ")} in ${tasksDir}.`,
    "A task file must be named NN-<agent>-<name>.md (NN: two or more digits; agent: codex, claude or gemini; name: lowercase letters, digits and hyphens).",
    "Write a new file with a valid name.",
  ].join(" ");
}

function contextLines(files: string[]): string[] {
  return files.length > 0 ? ["Before the task, read this earlier work, in order:", ...files.map((file) => `- ${file}`)] : [];
}

function workerHandoff(orchestrator: OrchestratorPane, taskPath: string, replyPath: string, context: string[]): string {
  return [
    `You are a worker for an orchestrator agent: the ${agentLabel(orchestrator.kind)} pane "${orchestrator.title}" in ATHENA, working in this same folder. It sent you a task.`,
    ...contextLines(context),
    `Read the task in: ${taskPath}`,
    `Do it, then write your complete answer to: ${replyPath}`,
    "The orchestrator reads only that reply file, not your terminal, so put everything it needs there. If you cannot finish, write in that same file what you did and why you stopped.",
  ].join("\n");
}

function followUpMessage(orchestrator: OrchestratorPane, taskPath: string, replyPath: string, context: string[]): string {
  return [
    `New task from your orchestrator, the ${agentLabel(orchestrator.kind)} pane "${orchestrator.title}".`,
    ...contextLines(context),
    `Read it in: ${taskPath}`,
    `Then write your complete answer to: ${replyPath}`,
    "The orchestrator reads only that file; if you cannot finish, write in that same file what you did and why you stopped.",
  ].join("\n");
}

function resumeMessage(orchestrator: OrchestratorPane, taskPath: string, replyPath: string): string {
  return [
    `ATHENA was closed and reopened while you were working on a task for your orchestrator, the ${agentLabel(orchestrator.kind)} pane "${orchestrator.title}".`,
    `If you had not finished, go on with it. The task is in: ${taskPath}`,
    `Write your complete answer to: ${replyPath}`,
    "The orchestrator reads only that file; if you cannot finish, write in that same file what you did and why you stopped.",
  ].join("\n");
}

function workerExitedReply(worker: string): string {
  return `The worker "${worker}" closed before writing its reply to this task, so ATHENA wrote this instead. Write a new task file to try again; it opens a new worker.`;
}

function workerMissingReply(worker: string): string {
  return `The worker "${worker}" is no longer open, so this task will not be answered; ATHENA wrote this instead. Write a new task file to try again; it opens a new worker.`;
}

type ReadmeInput = {
  paths: OrchestratorMailboxPaths;
  workspace: string;
  maxWorkers: number;
  own: OrchestratorAgentKind;
  installed: OrchestratorAgentKind[];
  missing: OrchestratorAgentKind[];
  geminiModels: string[] | null;
  stallMs: number;
  longTaskMs: number;
};

function readmeDocument(input: ReadmeInput): string {
  const { paths, own, installed, missing } = input;
  // The other two agents first: calling them is the point; the orchestrator's own kind comes last.
  const [first, second] = ORCHESTRATOR_AGENT_KINDS.filter((kind) => kind !== own);
  const choices: Record<OrchestratorAgentKind, string> = {
    claude: "- claude: an alias such as `fable`, `opus`, `sonnet`, or a full model name.",
    codex: "- codex: any model name Codex accepts; `default` is the model in the user's Codex configuration.",
    gemini: geminiChoices(input.geminiModels),
  };
  return [
    "# ATHENA orchestrator mode",
    "",
    `You are the orchestrator. ATHENA, the app running your terminal, opens other AI coding agents (workers) as visible panes in this same folder (${input.workspace}), hands them your tasks and brings back their replies. You can call ${first} and ${second}, and also ${own} (your own kind).`,
    "",
    "## Give a task",
    "",
    `1. Write a new file in: ${paths.tasksDir}`,
    `2. Name it \`NN-<agent>-<name>.md\`, for example \`01-${first}-review.md\`:`,
    "   - `NN`: two or more digits; use a new, higher number for every task.",
    `   - \`<agent>\`: \`${first}\`, \`${second}\` or \`${own}\`.`,
    "   - `<name>`: a short worker name: lowercase letters, digits and hyphens, up to 40 characters.",
    "3. Start the file with this header, then a line that is exactly `---`, then the prompt:",
    "",
    "       model: <model id or alias, or default>",
    "       effort: <low|medium|high|xhigh|max>",
    "       ---",
    "       <the prompt>",
    "",
    "The prompt is all the worker gets: it does not see your conversation, so make it self-contained (the goal, the files involved, the constraints and what the answer must contain). Write each task file once and do not edit it afterwards.",
    "",
    "## Choose the model and effort on purpose",
    "",
    "Every task that starts or continues work needs both lines; without them ATHENA answers the task itself instead of handing it over. Choose them for the work at hand: a cheap, fast model and `low` effort for mechanical work (renames, formatting, simple lookups); the strongest model and `high` or `xhigh` effort for design, hard bugs and reviews. `default` keeps the agent's own configured model.",
    "",
    ...[first, second, own].filter((kind) => installed.includes(kind)).map((kind) => choices[kind]),
    `- effort, for every agent: ${AGENT_EFFORTS.map((level) => `\`${level}\``).join(", ")}.`,
    ...(missing.length > 0 ? [`- Not installed now: ${missing.join(", ")}. A task for it gets a reply from ATHENA instead of a worker.`] : []),
    "",
    "## Workers",
    "",
    "- A later task with the same `<agent>-<name>` goes to the same worker. With the same model and effort, it continues the worker's conversation; ATHENA hands it over once the worker has answered the task it was opened with.",
    "- With a different model or effort, ATHENA restarts that worker with the new settings and keeps its conversation: this is how you raise a worker's model or effort.",
    "- Optional header lines, before the `---`:",
    "  - `fresh: true` closes the worker and starts a new one with the same name, which first reads that name's earlier tasks and replies.",
    "  - `context-from: <agent>-<name>` (several, comma separated) makes the worker first read those workers' tasks and replies, so another agent can take over their work.",
    "  - `stop: true` closes the worker and frees its slot; that task needs no model, effort or prompt.",
    "- Restarting, replacing or stopping a worker drops the tasks it has not answered yet: they get no reply.",
    "- A worker's pane ends when its agent does (it quit, crashed, or the user closed it). ATHENA then answers the tasks it left unanswered, saying so. A later task with the same `<agent>-<name>` opens a new worker, which first reads that name's earlier tasks and replies.",
    `- At most ${input.maxWorkers} workers running at once. A task that would need another one gets a reply from ATHENA instead; stop a worker you no longer need.`,
    "- Workers ask the user for their own permissions in their panes; nothing is approved for them in advance.",
    "",
    "## Get the reply",
    "",
    `- The worker writes its answer to ${path.join(paths.repliesDir, "<same file name>")}`,
    `- ATHENA sends you a message when a reply is ready, when a worker stops without writing one, when nothing has moved in a waiting worker's pane for ${minutes(input.stallMs)} minutes, and once when a task has taken ${minutes(input.longTaskMs)} minutes. Do not poll: when you have nothing else to do, end your turn, and the message arrives as your next input.`,
    "- If ATHENA cannot hand over a task, it writes that reply itself, saying why.",
    `- ${paths.statusPath} lists every task with its worker, state and reply path.`,
    "- Files in the tasks folder whose names do not follow the pattern are ignored, and you are told once.",
    "",
  ].join("\n");
}

function geminiChoices(models: string[] | null): string {
  const listed = (models ?? []).map((line) => {
    const [id, label] = line.split("\t").map((part) => part.trim());
    return id ? (label ? `\`${id}\` (${label})` : `\`${id}\``) : "";
  }).filter(Boolean);
  return listed.length > 0
    ? `- gemini: one of these model ids (from \`agy models\`): ${listed.join(", ")}.`
    : "- gemini: a model id the Antigravity CLI accepts, or `default`.";
}

function statusDocument(mailbox: Mailbox, maxWorkers: number): string {
  const rows: Array<{ number: number; file: string; line: string }> = [];
  for (const [file, task] of Object.entries(mailbox.state.tasks)) {
    rows.push({ number: parseTaskFileName(file)?.number ?? 0, file, line: statusRow(file, task.worker, taskStateLabel(task), path.join(mailbox.paths.repliesDir, file)) });
  }
  for (const file of mailbox.waiting) {
    const parsed = parseTaskFileName(file);
    if (!parsed) continue;
    rows.push({ number: parsed.number, file, line: statusRow(file, orchestratorWorkerTitle(parsed.agent, parsed.name), "waiting to be handed over", path.join(mailbox.paths.repliesDir, file)) });
  }
  rows.sort((left, right) => left.number - right.number || left.file.localeCompare(right.file));
  const lines = [
    "# Orchestrator status",
    "",
    `Tasks folder: ${mailbox.paths.tasksDir}`,
    `Workers: at most ${maxWorkers} running at once.`,
    "",
    "| Task | Worker | State | Reply |",
    "| --- | --- | --- | --- |",
    ...rows.map((row) => row.line),
  ];
  if (rows.length === 0) lines.push("", "No tasks yet.");
  if (mailbox.state.ignored.length > 0) {
    lines.push("", "## Ignored task files", "", "These names do not match `NN-<agent>-<name>.md`:", "", ...mailbox.state.ignored.map((file) => `- ${file}`));
  }
  return `${lines.join("\n")}\n`;
}

function statusRow(file: string, worker: string, state: string, replyPath: string): string {
  return `| ${file} | ${worker} | ${state} | ${replyPath} |`;
}

function taskStateLabel(task: TaskRecord): string {
  const settings = task.model && task.effort ? ` (${task.model} · ${task.effort})` : "";
  switch (task.state) {
    case "dispatched":
      return `${task.stalledNoticeAt ? "working; nothing moves in its pane" : task.noReplyNoticeAt ? "working; a turn ended without a reply" : "working"}${settings}`;
    case "replied":
      return `replied${settings}`;
    case "not-dispatched":
      return task.announcedAt ? "not handed over (ATHENA replied)" : "not handed over";
    case "worker-exited":
      return "worker gone (ATHENA replied)";
    case "already-answered":
      return "answered before";
    case "superseded":
      return `dropped, no reply: the worker was closed for ${task.supersededBy ?? "a later task"}`;
    case "stopped":
      return "worker stopped (ATHENA replied)";
  }
}

function agentLabel(kind: string): string {
  return supportsOrchestrator(kind) ? defaultTerminalTitle(kind) : kind;
}

function observationKey(kind: "task" | "reply", file: string): string {
  return `${kind}:${file}`;
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\.$/, "");
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

async function statFile(filePath: string): Promise<fs.Stats | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function fileHasContent(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

async function readText(filePath: string): Promise<string> {
  try {
    return await fs.promises.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

async function readDirectory(directory: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function writeFileIfMissing(filePath: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.promises.writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

// state.json is replaced whole, so a crash mid-write cannot leave half of it.
async function writeFileReplacing(filePath: string, content: string): Promise<void> {
  const temporary = `${filePath}.${process.pid}.tmp`;
  await fs.promises.writeFile(temporary, content, "utf8");
  try {
    await fs.promises.rename(temporary, filePath);
  } catch {
    // Windows can refuse the rename while another process holds the file; a direct write still saves the state.
    try {
      await fs.promises.writeFile(filePath, content, "utf8");
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }
}

async function readMailboxState(statePath: string, id: string): Promise<MailboxState> {
  const fresh: MailboxState = { version: 1, id, tasks: {}, workers: {}, ignored: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.promises.readFile(statePath, "utf8"));
  } catch {
    return fresh;
  }
  if (!parsed || typeof parsed !== "object") return fresh;
  const saved = parsed as Partial<MailboxState>;
  const tasks: Record<string, TaskRecord> = {};
  if (saved.tasks && typeof saved.tasks === "object") {
    for (const [file, value] of Object.entries(saved.tasks)) {
      const task = parseTaskFileName(file) ? taskRecordFromJson(value) : null;
      if (task) tasks[file] = task;
    }
  }
  const workers: Record<string, WorkerSettings> = {};
  if (saved.workers && typeof saved.workers === "object") {
    for (const [key, value] of Object.entries(saved.workers)) {
      const settings = value as Partial<WorkerSettings> | null;
      if (!WORKER_KEY_PATTERN.test(key) || !settings || typeof settings.model !== "string" || !isAgentEffort(settings.effort)) continue;
      workers[key] = { model: settings.model, effort: settings.effort };
    }
  }
  const ignored = Array.isArray(saved.ignored) ? saved.ignored.filter((file): file is string => typeof file === "string") : [];
  return { version: 1, id, tasks, workers, ignored };
}

const TASK_STATES: ReadonlySet<string> = new Set([
  "dispatched", "replied", "not-dispatched", "worker-exited", "already-answered", "superseded", "stopped",
]);

function taskRecordFromJson(value: unknown): TaskRecord | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.agent !== "string" || !supportsOrchestrator(item.agent)) return null;
  if (typeof item.name !== "string" || typeof item.worker !== "string" || typeof item.state !== "string" || !TASK_STATES.has(item.state)) return null;
  const text = (key: string): string | null => (typeof item[key] === "string" ? item[key] as string : null);
  return {
    agent: item.agent,
    name: item.name,
    worker: item.worker,
    state: item.state as TaskState,
    at: text("at") ?? new Date(0).toISOString(),
    model: text("model"),
    effort: isAgentEffort(item.effort) ? item.effort : null,
    handoffMessageId: text("handoffMessageId"),
    workerPaneId: text("workerPaneId"),
    announcedAt: text("announcedAt"),
    announceMessageId: text("announceMessageId"),
    noReplyNoticeAt: text("noReplyNoticeAt"),
    stalledNoticeAt: text("stalledNoticeAt"),
    longTaskNoticeAt: text("longTaskNoticeAt"),
    supersededBy: text("supersededBy"),
  };
}
