// Orchestrator mode: one agent pane (the orchestrator) hands tasks to other agent panes (its workers) through a
// mailbox of files inside its workspace, and ATHENA carries them.
//
//   <workspace>/.athena/orchestrator/<id>/
//     tasks/NN-<agent>-<name>.md   written by the orchestrator: one prompt per file
//     replies/<same name>          written by the worker (or by ATHENA when no worker can answer)
//     README.md                    the protocol, for the orchestrator agent
//     status.md                    every task with its worker, state and reply path
//     state.json                   what ATHENA already did, so a restart repeats nothing
//
// The same files work for Codex, Claude and Gemini (Gemini panes have no per-session MCP tools). ATHENA polls the
// mailboxes, opens a visible worker pane per task (or messages the worker that already has that name), and tells the
// orchestrator when a reply is ready. This module holds no PTY or Electron state: it reaches panes through a small
// host interface, which embedded-terminal.ts implements.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultTerminalTitle } from "./terminal-titles.js";

export type OrchestratorAgentKind = "codex" | "claude" | "gemini";

export const ORCHESTRATOR_AGENT_KINDS: readonly OrchestratorAgentKind[] = ["codex", "claude", "gemini"];
export const ORCHESTRATOR_UNSUPPORTED_MESSAGE = "Orchestrator mode is available for Codex, Claude and Gemini panes.";
export const ORCHESTRATOR_MESSAGE_SOURCE = "athena-orchestrator";
export const ORCHESTRATOR_MAX_WORKERS = 4;
export const ORCHESTRATOR_POLL_MS = 1_500;
// A pane that has just opened is still starting its agent CLI, and input typed into it then can be lost.
export const ORCHESTRATOR_FOLLOW_UP_GRACE_MS = 10_000;
// How long after the mode is turned on (or restored) a working task's worker may be missing before ATHENA answers
// for it. After a restart the workers come back one by one, possibly after their orchestrator.
export const ORCHESTRATOR_MISSING_WORKER_GRACE_MS = 120_000;

const TASK_FILE_PATTERN = /^(\d{2,})-(codex|claude|gemini)-([a-z0-9][a-z0-9-]{0,39})\.md$/i;
const MAILBOX_ID_PATTERN = /^[0-9a-f]{8}$/;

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
};

export type OrchestratorMessageState = "pending" | "delivered" | "failed" | "unknown";

export type OrchestratorHost = {
  /** The panes that are running now. */
  listPanes(): OrchestratorPane[];
  agentInstalled(kind: OrchestratorAgentKind): Promise<boolean>;
  /** Opens a visible worker pane; throws when it could not start. */
  spawnWorker(workspace: string, request: { kind: OrchestratorAgentKind; title: string; task: string }): Promise<OrchestratorPane>;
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
  setTimer?: (callback: () => unknown, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string, error?: unknown) => void;
};

export type OrchestratorAttentionEvent = { id: string; reason: string };

type TaskState = "dispatched" | "replied" | "not-dispatched" | "worker-exited" | "already-answered";

type TaskRecord = {
  agent: OrchestratorAgentKind;
  name: string;
  worker: string;
  state: TaskState;
  at: string;
  // A follow-up handed over as a message; a new worker gets its task at launch and has none.
  handoffMessageId: string | null;
  workerPaneId: string | null;
  announcedAt: string | null;
  announceMessageId: string | null;
  noReplyNoticeAt: string | null;
};

type MailboxState = {
  version: 1;
  id: string;
  tasks: Record<string, TaskRecord>;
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
  // Valid, stable tasks waiting for their turn (one new worker per pass, a just-opened worker).
  waiting: Set<string>;
  // Tasks whose worker finished a turn after receiving them; checked for a reply on the next pass.
  turnsEnded: Set<string>;
  dirty: boolean;
  lastStatus: string | null;
};

type DispatchOutcome = "done" | "spawned" | "waiting";
type SendResult = { ok: boolean; id: string | null };

/**
 * Carries tasks and replies for every pane in orchestrator mode. One shared, unref'd timer polls the mailboxes while
 * at least one pane orchestrates; every operation runs in order, so a pass never overlaps a toggle or an exit.
 */
export class OrchestratorEngine {
  private readonly mailboxes = new Map<string, Mailbox>();
  private readonly pollMs: number;
  private readonly maxWorkers: number;
  private readonly followUpGraceMs: number;
  private readonly missingWorkerGraceMs: number;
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

  /** Attention events from the panes; a worker finishing a turn may have stopped without writing its reply. */
  noteAttention(event: OrchestratorAttentionEvent): void {
    if (event.reason !== "turn-complete") return;
    for (const mailbox of this.mailboxes.values()) {
      for (const [file, task] of Object.entries(mailbox.state.tasks)) {
        if (task.state !== "dispatched" || task.announcedAt || task.noReplyNoticeAt) continue;
        if (task.workerPaneId !== event.id || !this.handoffDelivered(task)) continue;
        mailbox.turnsEnded.add(file);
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
      dirty: true,
      lastStatus: null,
    };
    this.recoverLostMessages(mailbox);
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
    await this.dispatchNewTasks(mailbox, panes);
    await this.followTasks(mailbox, panes);
    await this.persist(mailbox);
  }

  private async dispatchNewTasks(mailbox: Mailbox, panes: OrchestratorPane[]): Promise<void> {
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
    let spawned = false;
    for (const task of ready) {
      const outcome = await this.dispatch(mailbox, task, panes, spawned);
      if (outcome === "spawned") spawned = true;
      else if (outcome === "waiting") mailbox.waiting.add(task.file);
    }
    if (ignored.length > 0) await this.send(mailbox.pane.id, ignoredTasksMessage(ignored, paths.tasksDir));
  }

  private async dispatch(mailbox: Mailbox, task: ParsedTaskFile, panes: OrchestratorPane[], spawnedThisPass: boolean): Promise<DispatchOutcome> {
    const now = this.host.now();
    const taskPath = path.join(mailbox.paths.tasksDir, task.file);
    const replyPath = path.join(mailbox.paths.repliesDir, task.file);
    const worker = orchestratorWorkerTitle(task.agent, task.name);
    const record = (state: TaskState, fields: Partial<TaskRecord> = {}) => {
      mailbox.state.tasks[task.file] = {
        agent: task.agent,
        name: task.name,
        worker,
        state,
        at: new Date(now).toISOString(),
        handoffMessageId: null,
        workerPaneId: null,
        announcedAt: null,
        announceMessageId: null,
        noReplyNoticeAt: null,
        ...fields,
      };
      mailbox.dirty = true;
    };

    // Answered before ATHENA knew about it (a state.json lost or from elsewhere): never hand it out again.
    if (await statFile(replyPath)) {
      record("already-answered", { announcedAt: new Date(now).toISOString() });
      return "done";
    }

    const existing = panes.find((pane) => pane.id !== mailbox.pane.id && pane.kind === task.agent && pane.title === worker
      && samePath(pane.workspace, mailbox.workspace));
    if (existing) {
      const openedAt = Date.parse(existing.createdAt);
      if (Number.isFinite(openedAt) && now - openedAt < this.followUpGraceMs) return "waiting";
      const sent = await this.send(existing.id, followUpMessage(mailbox.pane, taskPath, replyPath));
      if (!sent.ok) {
        await this.writeAthenaReply(replyPath, `ATHENA could not hand this task to the worker "${worker}". Write a new task file to try again.`);
        record("not-dispatched");
        return "done";
      }
      record("dispatched", { handoffMessageId: sent.id, workerPaneId: existing.id });
      return "done";
    }

    // New workers open one per pass, so heavy agent launches do not start all at once.
    if (spawnedThisPass) return "waiting";
    if (this.runningWorkerCount(mailbox, panes) >= this.maxWorkers) {
      await this.writeAthenaReply(replyPath, [
        `ATHENA did not start a worker for this task: "${worker}" would be one more worker, and an orchestrator can have`,
        `at most ${this.maxWorkers} running at once. Give the task to a running worker (same <agent>-<name> in the file name)`,
        "or ask the user to close a worker pane, then write a new task file.",
      ].join(" "));
      record("not-dispatched");
      return "done";
    }
    if (!await this.agentInstalled(task.agent)) {
      await this.writeAthenaReply(replyPath, `ATHENA did not start a worker for this task: the ${defaultTerminalTitle(task.agent)} CLI is not installed on this machine. Give the task to another agent, or ask the user to install it.`);
      record("not-dispatched");
      return "done";
    }
    try {
      const pane = await this.host.spawnWorker(mailbox.workspace, { kind: task.agent, title: worker, task: workerHandoff(mailbox.pane, taskPath, replyPath) });
      panes.push(pane);
      record("dispatched", { workerPaneId: pane.id });
      return "spawned";
    } catch (error) {
      await this.writeAthenaReply(replyPath, `ATHENA could not start the worker "${worker}": ${errorText(error)}. Write a new task file to try again.`);
      record("not-dispatched");
      return "done";
    }
  }

  private async followTasks(mailbox: Mailbox, panes: OrchestratorPane[]): Promise<void> {
    const now = this.host.now();
    for (const [file, task] of Object.entries(mailbox.state.tasks)) {
      if (task.announcedAt || task.state === "already-answered") continue;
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
        mailbox.dirty = true;
        continue;
      }
      if (task.state === "dispatched" && mailbox.turnsEnded.delete(file) && !task.noReplyNoticeAt) {
        // The worker may have written its reply as its turn ended; that one is announced when it settles.
        if ((await statFile(replyPath))?.size) continue;
        const sent = await this.send(mailbox.pane.id, noReplyMessage(task.worker, replyPath));
        if (!sent.ok) continue;
        task.noReplyNoticeAt = new Date(now).toISOString();
        mailbox.dirty = true;
      }
    }
  }

  private findWorker(mailbox: Mailbox, panes: OrchestratorPane[], task: TaskRecord): OrchestratorPane | null {
    const others = panes.filter((pane) => pane.id !== mailbox.pane.id);
    return others.find((pane) => pane.id === task.workerPaneId)
      ?? others.find((pane) => pane.kind === task.agent && pane.title === task.worker && samePath(pane.workspace, mailbox.workspace))
      ?? null;
  }

  private runningWorkerCount(mailbox: Mailbox, panes: OrchestratorPane[]): number {
    const running = new Set<string>();
    for (const task of Object.values(mailbox.state.tasks)) {
      if (task.state === "already-answered" || task.state === "not-dispatched") continue;
      const worker = this.findWorker(mailbox, panes, task);
      if (worker) running.add(worker.id);
    }
    return running.size;
  }

  // The worker can no longer answer: ATHENA writes the reply instead, unless the worker already wrote one.
  private async answerForWorker(mailbox: Mailbox, file: string, task: TaskRecord, text: string): Promise<void> {
    const replyPath = path.join(mailbox.paths.repliesDir, file);
    if ((await statFile(replyPath))?.size) return;
    await this.writeAthenaReply(replyPath, text);
    task.state = "worker-exited";
    mailbox.turnsEnded.delete(file);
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
    const installed = await Promise.all(ORCHESTRATOR_AGENT_KINDS.map(async (kind) => [kind, await this.agentInstalled(kind)] as const));
    return readmeDocument(mailbox.paths, mailbox.workspace, this.maxWorkers,
      installed.filter(([, yes]) => yes).map(([kind]) => kind),
      installed.filter(([, yes]) => !yes).map(([kind]) => kind));
  }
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

function noReplyMessage(worker: string, replyPath: string): string {
  return `ATHENA orchestrator: ${worker} finished a turn without writing its reply to ${replyPath}. It may be waiting for input or permission in its pane; ATHENA tells you when the reply appears.`;
}

function ignoredTasksMessage(files: string[], tasksDir: string): string {
  return [
    `ATHENA orchestrator: ignored ${files.join(", ")} in ${tasksDir}.`,
    "A task file must be named NN-<agent>-<name>.md (NN: two or more digits; agent: codex, claude or gemini; name: lowercase letters, digits and hyphens).",
    "Write a new file with a valid name.",
  ].join(" ");
}

function workerHandoff(orchestrator: OrchestratorPane, taskPath: string, replyPath: string): string {
  return [
    `You are a worker for an orchestrator agent: the ${agentLabel(orchestrator.kind)} pane "${orchestrator.title}" in ATHENA, working in this same folder. It sent you a task.`,
    `Read the task in: ${taskPath}`,
    `Do it, then write your complete answer to: ${replyPath}`,
    "The orchestrator reads only that reply file, not your terminal, so put everything it needs there. If you cannot finish, write in that same file what you did and why you stopped.",
  ].join("\n");
}

function followUpMessage(orchestrator: OrchestratorPane, taskPath: string, replyPath: string): string {
  return [
    `New task from your orchestrator, the ${agentLabel(orchestrator.kind)} pane "${orchestrator.title}". Read it in: ${taskPath}`,
    `Then write your complete answer to: ${replyPath}`,
    "The orchestrator reads only that file; if you cannot finish, write in that same file what you did and why you stopped.",
  ].join("\n");
}

function workerExitedReply(worker: string): string {
  return `The worker "${worker}" closed before writing its reply to this task, so ATHENA wrote this instead. Write a new task file to try again; it opens a new worker.`;
}

function workerMissingReply(worker: string): string {
  return `The worker "${worker}" is no longer open, so this task will not be answered; ATHENA wrote this instead. Write a new task file to try again; it opens a new worker.`;
}

function readmeDocument(
  paths: OrchestratorMailboxPaths,
  workspace: string,
  maxWorkers: number,
  installed: OrchestratorAgentKind[],
  missing: OrchestratorAgentKind[],
): string {
  const availability = [
    `Installed now: ${installed.length > 0 ? installed.join(", ") : "none"}.`,
    missing.length > 0 ? ` Not installed: ${missing.join(", ")}.` : "",
  ].join("");
  return [
    "# ATHENA orchestrator mode",
    "",
    `You are the orchestrator. ATHENA, the app running your terminal, opens other AI coding agents (workers) as visible panes in this same folder (${workspace}), hands them your tasks and brings back their replies.`,
    "",
    "## Give a task",
    "",
    `1. Write the prompt to a new file in: ${paths.tasksDir}`,
    "2. Name it `NN-<agent>-<name>.md`, for example `01-codex-review.md`:",
    "   - `NN`: two or more digits; use a new, higher number for every task.",
    "   - `<agent>`: `codex`, `claude` or `gemini`.",
    "   - `<name>`: a short worker name: lowercase letters, digits and hyphens, up to 40 characters.",
    "3. The file content is the whole prompt. The worker does not see your conversation, so make it self-contained: the goal, the files involved, the constraints and what the answer must contain.",
    "",
    "Write each task file once and do not edit it afterwards. A later task with the same `<agent>-<name>` goes to the same worker, which keeps its conversation; a new name opens a new worker.",
    "",
    "## Get the reply",
    "",
    `- The worker writes its answer to ${path.join(paths.repliesDir, "<same file name>")}`,
    "- ATHENA sends you a message when a reply is ready, or when a worker stops without writing one. Do not poll: when you have nothing else to do, end your turn, and the message arrives as your next input.",
    "- If ATHENA cannot hand over a task, it writes that reply itself, saying why.",
    `- ${paths.statusPath} lists every task with its worker, state and reply path.`,
    "",
    "## Limits",
    "",
    `- At most ${maxWorkers} workers running at once. A task that would need another worker gets a reply from ATHENA instead; reuse a running worker or ask the user to close one.`,
    "- Workers ask the user for their own permissions in their panes; nothing is approved for them in advance.",
    `- Agent CLIs: ${availability}`,
    "- Files in the tasks folder whose names do not follow the pattern are ignored, and you are told once.",
    "",
  ].join("\n");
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
  switch (task.state) {
    case "dispatched":
      return task.noReplyNoticeAt ? "working; a turn ended without a reply" : "working";
    case "replied":
      return "replied";
    case "not-dispatched":
      return task.announcedAt ? "not handed over (ATHENA replied)" : "not handed over";
    case "worker-exited":
      return "worker gone (ATHENA replied)";
    case "already-answered":
      return "answered before";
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
  const fresh: MailboxState = { version: 1, id, tasks: {}, ignored: [] };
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
  const ignored = Array.isArray(saved.ignored) ? saved.ignored.filter((file): file is string => typeof file === "string") : [];
  return { version: 1, id, tasks, ignored };
}

const TASK_STATES: ReadonlySet<string> = new Set(["dispatched", "replied", "not-dispatched", "worker-exited", "already-answered"]);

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
    handoffMessageId: text("handoffMessageId"),
    workerPaneId: text("workerPaneId"),
    announcedAt: text("announcedAt"),
    announceMessageId: text("announceMessageId"),
    noReplyNoticeAt: text("noReplyNoticeAt"),
  };
}
