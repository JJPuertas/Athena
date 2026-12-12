import type { OrchestratorAgentKind } from "./orchestrator.js";
import type { Delivery } from "./orchestrator-delivery.js";
import { OversizedMailboxFile, readCheckpoint, type Loaded } from "./orchestrator-store.js";
import { newBinding, validBinding, type WorkerLease } from "./orchestrator-workers.js";
import { parseTaskFileName, normalizedEdit, WORKER_KEY_PATTERN, MODEL_PATTERN } from "./orchestrator-protocol.js";
import { isAgentEffort, type AgentEffort } from "./terminal-launch.js";

export type TaskState =
  | "launch-pending"
  | "replacement-failed"
  | "rollback-pending"
  | "rolled-back"
  | "close-pending"
  | "dispatched"
  | "replied"
  | "not-dispatched"
  | "worker-exited"
  | "already-answered"
  // ATHENA closed the worker (a restart, a replacement, a stop) before it replied: no reply comes.
  | "superseded"
  | "obsolete-stop"
  // A stop task, carried out; ATHENA wrote its reply.
  | "stopped";

export type TaskRecord = {
  attempt?: string;
  previous?: WorkerLease;
  recoveredLaunch?: boolean;
  resumeRequested?: boolean;
  protocol?: 2;
  dependencies?: string[];
  publication?: "complete" | "legacy" | "late" | "engine" | "incomplete";
  resultDigest?: string;
  receivedAt?: string;
  verifiedAt?: string;
  preparedAt?: string;
  confirmedModel?: string;
  objective?: string;
  edits?: string[];
  briefDigest?: string;
  evidence?: string;
  conclusion?: string;
  files?: string;
  tests?: string;
  blockers?: string;
  verdict?: "accept" | "reject" | "conflict";
  requiresContrast?: boolean;
  reviewIssue?: string;
  inputIssue?: string;
  verification?: string;
  discriminatingTest?: string;
  decision?: string;
  taskDigest?: string;
  closeKind?: "stop" | "replace";
  // Written only after the previous process exited and no successor started.
  replacementAbsent?: boolean;
  reason?: string;
  attention?: string;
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

export type MailboxState = {
  version: 2;
  paused?: boolean;
  events: Array<{ at: string; file?: string; text: string }>;
  id: string;
  tasks: Record<string, TaskRecord>;
  // What each worker (`<agent>-<name>`) was last launched with.
  workers: Record<string, WorkerLease>;
  ignored: string[];
  deliveries: Record<string, Delivery>;
};


const TASK_STATES: ReadonlySet<string> = new Set<TaskState>([
  "dispatched", "replied", "not-dispatched", "worker-exited", "already-answered", "superseded", "stopped",
  "close-pending", "launch-pending", "replacement-failed", "rollback-pending", "rolled-back", "obsolete-stop",
]);

function dictionary(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validLease(role: string, value: unknown): value is WorkerLease {
  if (!dictionary(value) || typeof value.model !== "string" || !MODEL_PATTERN.test(value.model) || !isAgentEffort(value.effort)) return false;
  return validBinding({ role, attempt: value.attempt }, role.split("-")[0]) &&
    (value.paneId === null || typeof value.paneId === "string") &&
    (value.sessionId === null || (typeof value.sessionId === "string" && /^[\w.:/-]{1,256}$/.test(value.sessionId))) &&
    (!value.closing || (typeof value.closing === "string" && !!parseTaskFileName(value.closing)));
}

function validTask(file: string, row: unknown): row is TaskRecord {
  const name = parseTaskFileName(file);
  if (!name || !dictionary(row) || name.agent !== row.agent || name.name !== row.name) return false;
  if (typeof row.worker !== "string" || typeof row.state !== "string" || !TASK_STATES.has(row.state)) return false;
  if (typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))) return false;
  for (const key of ["workerPaneId", "handoffMessageId", "announcedAt", "announceMessageId", "noReplyNoticeAt",
    "stalledNoticeAt", "longTaskNoticeAt", "supersededBy", "reason", "attention", "resultDigest", "taskDigest",
    "evidence", "decision", "receivedAt", "verifiedAt", "preparedAt", "confirmedModel", "objective", "briefDigest", "conclusion", "files", "tests",
    "blockers", "verification", "discriminatingTest", "reviewIssue", "inputIssue"]) {
    if (row[key] != null && typeof row[key] !== "string") return false;
  }
  if (row.model != null && (typeof row.model !== "string" || !MODEL_PATTERN.test(row.model))) return false;
  if (row.effort != null && !isAgentEffort(row.effort)) return false;
  if (row.edits !== undefined && (!Array.isArray(row.edits) || row.edits.length > 50 ||
    row.edits.some(name => typeof name !== "string" || normalizedEdit(name) !== name))) return false;
  if (row.verdict !== undefined && (typeof row.verdict !== "string" || !["accept", "reject", "conflict"].includes(row.verdict))) return false;
  if (row.closeKind !== undefined && row.closeKind !== "replace" && row.closeKind !== "stop") return false;
  if (row.publication !== undefined && (typeof row.publication !== "string" ||
    !["complete", "legacy", "late", "engine", "incomplete"].includes(row.publication))) return false;
  if (row.recoveredLaunch !== undefined && typeof row.recoveredLaunch !== "boolean") return false;
  if (row.resumeRequested !== undefined && typeof row.resumeRequested !== "boolean") return false;
  if (row.attention !== undefined && !["turn-complete", "approval", "trust", "yes-no", "question"].includes(String(row.attention))) return false;
  if (row.supersededBy != null && !parseTaskFileName(String(row.supersededBy))) return false;
  if (row.requiresContrast !== undefined && typeof row.requiresContrast !== "boolean") return false;
  if (row.protocol !== undefined && row.protocol !== 2) return false;
  if (row.attempt !== undefined && (typeof row.attempt !== "string" || !/^[a-f0-9]{24}$/.test(row.attempt))) return false;
  if (row.previous && !validLease(name.agent + "-" + name.name, row.previous)) return false;
  if (row.replacementAbsent !== undefined && (row.replacementAbsent !== true || !row.previous ||
    row.workerPaneId != null || !row.attempt || !["replacement-failed", "superseded"].includes(row.state))) return false;
  return !row.dependencies || (Array.isArray(row.dependencies) && row.dependencies.every(dep => typeof dep === "string" && parseTaskFileName(dep)));
}

function decodeState(raw: unknown, id: string): MailboxState | null {
  if (!dictionary(raw) || (raw.version !== 1 && raw.version !== 2) || raw.id !== id ||
    !dictionary(raw.tasks) || !dictionary(raw.workers) || !Array.isArray(raw.ignored) || !raw.ignored.every(x => typeof x === "string")) return null;
  const tasks: Record<string, TaskRecord> = {};
  for (const [file, value] of Object.entries(raw.tasks)) {
    if (!validTask(file, value)) return null;
    tasks[file] = value;
  }
  const workers: Record<string, WorkerLease> = {};
  for (const [key, worker] of Object.entries(raw.workers)) {
    if (!WORKER_KEY_PATTERN.test(key) || !dictionary(worker) || typeof worker.model !== "string" ||
      !MODEL_PATTERN.test(worker.model) || !isAgentEffort(worker.effort)) return null;
    if (raw.version === 1) {
      const earlier = Object.values(tasks).reverse().find(t => t.agent + "-" + t.name === key && t.workerPaneId);
      workers[key] = { model: worker.model, effort: worker.effort, paneId: earlier?.workerPaneId ?? null,
        attempt: newBinding(key).attempt, sessionId: null };
      for (const row of Object.values(tasks)) {
        if (row.state === "dispatched" && row.agent + "-" + row.name === key) row.attempt = workers[key].attempt;
      }
    } else {
      if (!validLease(key, worker)) return null;
      workers[key] = worker;
    }
  }
  const result: MailboxState = { version: 2, id, tasks, workers, deliveries: {}, ignored: raw.ignored, events: [] };
  if (raw.version === 1) return result;
  if (!dictionary(raw.deliveries) || !Array.isArray(raw.events) || (raw.paused != null && typeof raw.paused !== "boolean")) return null;
  for (const [key, d] of Object.entries(raw.deliveries)) {
    const [type, file, extra] = key.split(":");
    if (key !== "activation" && (!["question", "turn", "stall", "long", "reply", "handoff", "resume"].includes(type)
      || extra !== undefined || !file || !parseTaskFileName(file) || !Object.hasOwn(tasks, file))) return null;
    if (!dictionary(d) || typeof d.key !== "string" ||
      typeof d.target !== "string" || (d.id !== null && typeof d.id !== "string") || !Number.isSafeInteger(d.attempts) ||
      Number(d.attempts) < 0 || !Number.isFinite(d.lastAt) || typeof d.stage !== "string" ||
      !["intent", "queued", "writing", "written", "failed", "uncertain"].includes(d.stage)) return null;
    result.deliveries[key] = d as Delivery;
  }
  for (const event of raw.events) {
    if (!dictionary(event) || typeof event.at !== "string" || typeof event.text !== "string" ||
      (event.file !== undefined && (typeof event.file !== "string" || !parseTaskFileName(event.file)))) return null;
    result.events.push({ at: event.at, text: event.text, file: event.file });
  }
  result.paused = raw.paused === true;
  return result;
}

export async function readMailboxState(file: string, id: string): Promise<Loaded<MailboxState>> {
  const fresh: MailboxState = { version: 2, id, tasks: {}, workers: {}, ignored: [], deliveries: {}, events: [] };
  try { return await readCheckpoint(file, id, fresh, raw => decodeState(raw, id)); }
  catch (error) {
    if (!(error instanceof OversizedMailboxFile) || (error.file !== file && error.file !== file + ".bak")) throw error;
    return { state: fresh, recovery: "Recovery paused. Oversized checkpoint. Preserve the files and verify state before reopening." };
  }
}
