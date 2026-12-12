import type { OrchestratorAction, OrchestratorSnapshot } from "./orchestrator-view-types.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { broadcastHostEvent, hostStatePath, type TerminalRenderer as WebContents } from "./host-runtime.js";
import { buildAgentContextPrompt, resolveAgentContextMode, type AgentContextMode } from "./agent-context.js";
import {
  buildClaudeMcpConfig,
  buildCodexMcpConfigArgs,
  buildOpenCodeMcpConfigContent,
  bundledMcpServerCommand,
  type AgentMcpLaunch,
  type McpServerCommand,
} from "./agent-mcp.js";
import {
  agentMessageEnvelope,
  agentMessageHold,
  agentMessageStatus,
  createAgentMessage,
  expireInFlightAgentMessages,
  expireQueuedAgentMessages,
  type AgentMessageHold,
  failQueuedAgentMessages,
  flushAgentMessages,
  listAgentMessages,
  markTerminalOutputForMessages,
  queuedAgentMessagesForTerminal,
  updateAgentMessageStatus,
  type AgentMessage,
  type AgentMessageStatus,
} from "./agent-messages.js";
import { agentHandle, agentHandleMap, resolveAgentTarget } from "./agent-routing.js";
import {
  recentControlEvents,
  recordInputFailed,
  recordInputRequested,
  recordInputWritten,
  recordSpawnFailed,
  recordSpawnRequested,
  recordSpawnSucceeded,
  recordTerminalExited,
  recordTerminalOutput,
  terminalControlStates,
  type ControlEvent,
  type TerminalControlState,
} from "./control-events.js";
import { getBackendState } from "./backend.js";
import { getControlState } from "./control-server.js";
import { dictationSubmitError, planDictationSubmit } from "./dictation-submit.js";
import { PaneInputGate } from "./agent-message-transport.js";
import { isTerminalRestorePaused, readAthenaLaunchState } from "./launch-state.js";
import {
  launchStaggerDelayMs,
  reserveLaunchAdmission,
  settleLaunchAdmission,
} from "./launch-admission.js";
import { ptyHost } from "./pty-host-client.js";
import {
  GEMINI_DISCOVERY_POLL_MS,
  geminiCliHome,
  geminiCompetitors,
  geminiConversationExists,
  geminiConversationIdForPane,
  GeminiConversationWatcher,
  runGeminiDiscovery,
  type GeminiPane,
} from "./gemini-sessions.js";
import {
  canBindDiscoveredSession,
  claudeProjectPathCandidates,
  codexSessionIdForWorkspace,
  effectiveCreationMs,
  hasMissingSavedRestoreIdentity,
  openCodeDatabaseCandidates,
  openCodeSessionExists,
  openCodeSessionIdForWorkspace,
  readLeadingLines,
  restoreResumeSessionId,
  selectDiscoveredSessionId,
  selectEmbeddedTerminalRestoreEntries,
  SESSION_DISCOVERY_GRACE_MS,
  restorableTerminalFromJson,
  shouldForgetRestoreEntryOnExit,
  unrestoredTerminal,
  type OrchestratorRestoreState,
  type RestorableTerminal,
  type RestoreSessionLookups,
  type SessionFileCandidate,
  type UnrestoredTerminal,
} from "./terminal-restore-policy.js";
import {
  newOrchestratorId,
  orchestratorIdOfRepliesPath,
  ORCHESTRATOR_MESSAGE_SOURCE,
  ORCHESTRATOR_UNSUPPORTED_MESSAGE,
  OrchestratorEngine,
  UnconfirmedWorkerLaunch,
  WorkerLaunchDeferred,
  supportsOrchestrator,
  type OrchestratorMessageState,
  type OrchestratorPane,
  type OrchestratorWorkerLaunch,
} from "./orchestrator.js";
import { closeWorkerProcess, type WorkerBinding } from "./orchestrator-workers.js";
import { defaultTerminalTitle as defaultTitle, isDefaultTitle, taskTitle, type PaneHeader } from "./terminal-titles.js";
import { mergeHeader, nativeHeader, type NativeHeader } from "./pane-header.js";
import { sanitizedTerminalEnv } from "./terminal-env.js";
import { rawInputPreview } from "./terminal-input.js";
import {
  clearTerminalActivity,
  PromptSubmission,
  isTerminalActive,
  recordTerminalInputActivity,
  recordTerminalOutputActivity,
  terminalLastOutputAt,
} from "./terminal-activity.js";
import { isTerminalReportInput, TerminalAttentionTracker } from "./terminal-attention.js";
import {
  TERMINAL_OUTPUT_CLEANUP_INTERVAL_MS,
  TERMINAL_OUTPUT_MAX_GRACE_MS,
  terminalOutputCleanupDecision,
} from "./terminal-output-cleanup.js";
import {
  TerminalFlowController,
  TerminalOutputStreamHub,
  type TerminalStreamAttachSnapshot,
  type TerminalStreamDelivery,
} from "./terminal-output-stream.js";
import { agentConfig, classifyAgentProcess, isAgentEffort, isOrchestratorRepliesPath, terminalLaunch, type AgentEffort } from "./terminal-launch.js";
import {
  AGENT_CLIS,
  agentCliStatus,
  isAgentCliKind,
  listAgentModels,
  resolveAgentSetupLaunch,
  type AgentCliKind,
  type AgentSetupAction,
} from "./agent-cli.js";
import { buildSessionClosure } from "./closed-sessions.js";
import {
  defaultPythonExecutable,
  resolveOpenCodeBaselineBinary,
  tempWorkspaceDirectory,
} from "./platform.js";

const execFileAsync = promisify(execFile);

export type EmbeddedTerminalKind = "shell" | "hermes" | "codex" | "opencode" | "claude" | "grok" | "gemini";

export type EmbeddedTerminalSession = {
  // Live presentation only. A restored pane starts idle unless launched with a new task.
  working?: boolean;
  orchestratorWorker?: boolean;
  header?: PaneHeader;
  id: string;
  title: string;
  kind: EmbeddedTerminalKind;
  workspace: string;
  pid: number | null;
  promptPath: string | null;
  initialTask: string | null;
  sessionLabel: string | null;
  providerSessionId: string | null;
  createdAt: string;
  status: "running" | "exited" | "failed";
  exitCode: number | null;
  error: string | null;
  // Orchestrator mode (orchestrator.ts): this pane's agent hands tasks to worker panes through a mailbox.
  orchestrator: boolean;
};

export type EmbeddedTerminalSpawnOptions = {
  kind?: EmbeddedTerminalKind;
  title?: string;
  task?: string;
  cols?: number;
  rows?: number;
  resumeSessionId?: string;
  sessionLabel?: string;
  providerSessionId?: string;
  contextMode?: AgentContextMode;
  contextText?: string;
  model?: string;
  // Reasoning effort, for Claude, Codex and Gemini panes (other agents have none). A pane launched with one keeps its
  // model and effort when it is restored.
  effort?: AgentEffort;
  // An orchestrator worker's replies folder, relative to the workspace: what marks a launch as a worker's. A Claude
  // worker is launched able to write there without asking; a Gemini or Codex worker, trusting the workspace for that
  // session (terminal-launch's sessionTrustPairs).
  repliesPath?: string;
  controlSource?: string;
  // A visible pane that installs, updates, or cleans up an agent CLI and exits with the command's status. The command
  // comes from agent-cli.ts, never from the caller. Such panes are not restored on the next start.
  setup?: { agent: AgentCliKind; action: AgentSetupAction };
};

export type SendAgentMessageRequest = {
  to: string;
  text: string;
  workspace?: string | null;
  fromTerminalId?: string | null;
  threadId?: string | null;
  replyRequested?: boolean;
  hopCount?: number;
  source?: string;
  // Opt-in: a queued message waits as long as its target keeps running instead of expiring after two minutes.
  waitWhileTargetRuns?: boolean;
};

export type SendAgentMessageResult = {
  message: AgentMessage;
  terminal: EmbeddedTerminalSession | null;
  queued: boolean;
};

export type { UnrestoredTerminal } from "./terminal-restore-policy.js";

/**
 * What restoring a workspace did: the panes it has running now (restored, or already live) and the saved panes that
 * did not come back, with why. Those stay saved. `inProgress` is true when another restore was still running, so this
 * one did nothing and has no news about saved panes.
 */
export type EmbeddedTerminalRestoreResult = {
  sessions: EmbeddedTerminalSession[];
  unrestored: UnrestoredTerminal[];
  inProgress: boolean;
};

type ManagedTerminal = {
  submission?: PromptSubmission;
  submittedAt?: number;
  headerTimer?: NodeJS.Timeout;
  input: PaneInputGate;
  session: EmbeddedTerminalSession;
  restore: RestorableTerminal;
  // Gemini panes without a conversation yet: when Enter was sent to them (see noteGeminiSubmit).
  geminiSubmitsMs?: number[];
  // Gemini panes launched with a task or context: the prompt agy received, which starts their first conversation.
  geminiLaunchPrompt?: string;
};

type RestoreAttemptState = {
  startedAt: string;
  entries: RestorableTerminal[];
};

let _appRoot: string | null = null;
let appQuitting = false;
let restoreInFlight = false;
let ptyHostListenersInstalled = false;

export function initEmbeddedTerminals(appRoot: string): void {
  _appRoot = appRoot;
  installPtyHostListeners();
  expireInFlightAgentMessages("Athena restarted before the message could be delivered.");
  quarantinePendingRestoreAttemptsAfterCrash();
  startEventLoopMonitor();
}

export function prepareEmbeddedTerminalRestoreForQuit(): Promise<void> {
  appQuitting = true;
  // Quitting ends every pane; orchestrator mailboxes keep their state for the next launch.
  orchestrators.shutdown();
  return ptyHost.shutdown();
}

/** Clear restore crash-loop evidence only after main confirms PTY shutdown. */
export function confirmEmbeddedTerminalRestoreShutdown(): void {
  clearRestoreAttempts();
}

/**
 * True while a restore attempt from this or a previous run has not yet been
 * confirmed stable. Read at launch (before the quarantine pass clears it) to
 * decide whether an unclean previous exit looks like a restore crash-loop.
 */
export function hasPendingEmbeddedTerminalRestoreAttempts(): boolean {
  return readRestoreAttempts() != null;
}

const terminals = new Map<string, ManagedTerminal>();
const MAX_BUFFER_CHARS = 200_000;
// One renderer delivery carries at most this much live output (always at
// least one sequence), so a consumer catching up parses bounded batches
// instead of one huge write that could outlive its ACK timeout.
const RENDERER_BATCH_MAX_CHARS = 64 * 1024;
const PTY_FLUSH_INTERVAL_MS = 16;
const EVENT_LOOP_SAMPLE_INTERVAL_MS = 1000;
// Provider session-id discovery polls with exponential backoff (~30s total,
// 8 probes) instead of 20 fixed 750ms probes; each OpenCode probe is a SQLite
// query and each Codex probe a session-directory scan.
const SESSION_DISCOVERY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000];
// Agent process diagnostics enumerate every system process; cache briefly so
// repeated/concurrent Settings polls share one sample.
const AGENT_PROCESS_CACHE_TTL_MS = 10_000;
// Grok stamps the session dir at creation; allow a little slack so a dir written
// just before our spawn timestamp (clock skew / startup latency) still matches.
const GROK_SESSION_DISCOVERY_SLACK_MS = 5_000;
const outputStream = new TerminalOutputStreamHub({ maxSnapshotChars: MAX_BUFFER_CHARS });
// PTY backpressure: pause reading a terminal's PTY while a live consumer is
// far behind, instead of letting its backlog overflow into reset snapshots.
const terminalFlow = new TerminalFlowController({
  setPaused: (id, paused) => ptyHost.setFlowPaused(id, paused),
});
const terminalAttention = new TerminalAttentionTracker((event) => {
  emit("embedded-terminal:attention", event);
  // A worker that finishes a turn without its reply is reported to its orchestrator.
  orchestrators.noteAttention(event);
  if (event.kind === "update" && (event.reason === "notification" || event.reason === "bell")) {
    const pane = terminals.get(event.id);
    if (pane?.submittedAt) {
      // A quick reply may send an explicit completion without a sustained busy period.
      const done = event.reason === "notification" && /^(?:agent )?(?:turn|task|response) (?:completed?|finished)[.!]?$/i.test(event.message ?? "");
      void refreshHeader(pane, done ? Date.now() : undefined);
    }
  }
}, {
  onSettledTurn(id) {
    const pane = terminals.get(id);
    if (pane?.submittedAt) void refreshHeader(pane, Date.now());
  },
});
// Orchestrator mode: panes whose agent hands tasks to worker panes through a mailbox in their workspace.
const orchestrators = new OrchestratorEngine({
  onSnapshot: view => emit("embedded-terminal:orchestrator", view),
  listPanes: () => Array.from(terminals.values()).filter((entry) => entry.session.status === "running")
    .map((entry) => orchestratorPane(entry.session, entry.restore)),
  agentInstalled: async (kind) => (await agentCliStatus(kind)).installed,
  listAgentModels: (kind) => listAgentModels(kind, 4000),
  canLaunchWorker: kind => {
    // Preview only. The actual spawn still needs its own reservation.
    const preview = reserveLaunchAdmission({ source: "internal", kind, count: 1 });
    settleLaunchAdmission(preview, 0);
    return preview.granted;
  },
  spawnWorker: spawnOrchestratorWorker,
  closeWorker: closeOrchestratorWorker,
  pendingRestores: () => readRestoreEntries()
    .filter(entry => entry.launchSettings?.repliesPath && !terminals.has(entry.id))
    .map(entry => orchestratorPane(entry, entry)),
  bindWorker: (id, binding) => {
    const entry = terminals.get(id);
    const settings = entry?.restore.launchSettings;
    if (!entry || !settings?.repliesPath || settings.binding) return;
    entry.restore = { ...entry.restore, launchSettings: { ...settings, binding } };
    upsertRestoreEntry(entry.restore);
  },
  cancelMessage: (id, target) => {
    const message = queuedAgentMessagesForTerminal(target).find(m => m.id === id && m.source === ORCHESTRATOR_MESSAGE_SOURCE);
    return !!message && !!updateAgentMessageStatus(message.id, "failed", "Cancelled by the orchestrator before delivery.");
  },
  sendMessage: async (paneId, text, key) => {
    const { message } = await sendAgentMessage({
      to: paneId, text, threadId: key, source: ORCHESTRATOR_MESSAGE_SOURCE, waitWhileTargetRuns: true,
    }, true);
    return message.id;
  },
  messageState: (messageId) => orchestratorMessageState(agentMessageStatus(messageId)),
  now: () => Date.now(),
});
// Renderer WebContents that own `renderer:<id>` stream consumers.
const rendererOutputSenders = new Map<number, WebContents>();
type ControlOutputConsumer = {
  terminalId: string;
  onDelivery: (delivery: TerminalStreamDelivery) => boolean;
  onExit: (payload: { exitCode: number | null; epoch: string; throughSequence: number }) => void;
};
const controlOutputConsumers = new Map<string, ControlOutputConsumer>();
const outputCleanupTimers = new Map<string, NodeJS.Timeout>();
const outputCleanupDeadlines = new Map<string, number>();
let outputFlushTimer: NodeJS.Timeout | null = null;
let outputFlushTimerDueAt = 0;
let eventLoopMonitorTimer: NodeJS.Timeout | null = null;
let eventLoopLagMs = 0;
let maxEventLoopLagMs = 0;
const perfCounters = {
  ptyChunks: 0,
  ptyBytes: 0,
  ipcBatches: 0,
  ipcBytes: 0,
  lastBatchAt: null as number | null,
  sampleStartedAt: Date.now(),
  rates: {
    ptyChunksPerSecond: 0,
    ptyBytesPerSecond: 0,
    ipcBatchesPerSecond: 0,
    ipcBytesPerSecond: 0,
  },
};

export type PerformanceDiagnostics = {
  activeTerminals: number;
  bufferedTerminalChars: number;
  pendingOutputBytes: number;
  maxBufferChars: number;
  ptyChunksPerSecond: number;
  ptyBytesPerSecond: number;
  ipcBatchesPerSecond: number;
  ipcBytesPerSecond: number;
  eventLoopLagMs: number;
  maxEventLoopLagMs: number;
  lastOutputBatchAt: string | null;
  rendererTerminalSubscribers: number;
  terminalOutputRetries: number;
  terminalOutputResets: number;
  terminalOutputFlowPauses: number;
  terminalOutputFlowForcedResumes: number;
  terminalOutputDroppedChars: number;
  terminalOutputDeliveredChars: number;
  terminalOutputAcknowledgedChars: number;
  terminalReplayCount: number;
  terminalReplayBytes: number;
  terminalReplayDurationMs: number;
  terminalReplayMaxDurationMs: number;
  controlEvents: ControlEvent[];
  terminalControl: TerminalControlState[];
  agentProcesses: AgentProcessDiagnostic[];
};

export type AgentProcessDiagnostic = {
  pid: number;
  ppid: number | null;
  agent: EmbeddedTerminalKind;
  command: string;
  managedTerminalId: string | null;
  managedTerminalTitle: string | null;
  workspace: string | null;
};

export function listEmbeddedTerminals(): EmbeddedTerminalSession[] {
  return Array.from(terminals.values())
    .filter((entry) => entry.session.status === "running")
    .map((entry) => ({ ...entry.session }));
}

export function snapshotEmbeddedTerminalClosure() {
  return buildSessionClosure(terminals.values(), new Date().toISOString(), AGENT_CLIS);
}

export function listEmbeddedAgentMessages(workspace?: string | null, limit?: number): AgentMessage[] {
  return listAgentMessages(workspace, limit);
}

export function getEmbeddedTerminalBuffer(id: string): string {
  return outputStream.getBuffer(id);
}

// A pane's terminal attaches once and then keeps reading (live-terminal.ts), so it is replayed everything
// retained: what it missed before attaching is the start of its conversation.
const RENDERER_STREAM_OPTIONS = {
  maxBatchChars: RENDERER_BATCH_MAX_CHARS,
};

export function attachEmbeddedTerminalStream(id: string, sender: WebContents): TerminalStreamAttachSnapshot {
  registerRendererOutputSender(sender);
  const snapshot = outputStream.attach(id, rendererConsumerId(sender.id), RENDERER_STREAM_OPTIONS);
  // A rebase drops this consumer's backlog; lift any backpressure it caused.
  updateTerminalFlow(id);
  return snapshot;
}

export type EmbeddedTerminalControlStream = {
  snapshot: TerminalStreamAttachSnapshot;
  start: () => void;
  close: () => void;
};

/**
 * Atomically attach a distinct non-renderer consumer. The consumer starts
 * paused so its snapshot can be queued first; output produced in that window is
 * retained by sequence and released only after `start()`.
 */
export function attachEmbeddedTerminalControlStream(
  id: string,
  consumerId: string,
  replayMaxChars: number,
  onDelivery: ControlOutputConsumer["onDelivery"],
  onExit: ControlOutputConsumer["onExit"],
): EmbeddedTerminalControlStream {
  if (controlOutputConsumers.has(consumerId)) {
    throw new Error(`Terminal output consumer already exists: ${consumerId}`);
  }
  controlOutputConsumers.set(consumerId, { terminalId: id, onDelivery, onExit });
  const snapshot = outputStream.attach(id, consumerId, { replayMaxChars, paused: true });
  let closed = false;
  return {
    snapshot,
    start: () => {
      if (closed || !outputStream.resumeConsumer(id, consumerId)) return;
      flushOutput(id);
    },
    close: () => {
      if (closed) return;
      closed = true;
      controlOutputConsumers.delete(consumerId);
      outputStream.detach(id, consumerId);
      updateTerminalFlow(id);
      if (!outputStream.hasPendingDeliveries()) clearOutputFlushTimer();
    },
  };
}

export function subscribeEmbeddedTerminalOutput(id: string, sender: WebContents): void {
  registerRendererOutputSender(sender);
  outputStream.subscribe(id, rendererConsumerId(sender.id), RENDERER_STREAM_OPTIONS);
}

export function unsubscribeEmbeddedTerminalOutput(id: string, senderId: number): void {
  if (!rendererOutputSenders.has(senderId)) return;
  outputStream.detach(id, rendererConsumerId(senderId));
  updateTerminalFlow(id);
}

function registerRendererOutputSender(sender: WebContents): void {
  const senderId = sender.id;
  if (rendererOutputSenders.has(senderId)) return;
  rendererOutputSenders.set(senderId, sender);
  // A reloaded or crashed page never ACKs its old consumers; their stuck
  // gates would keep counting backlog (and pausing busy PTYs). Drop them once
  // the main frame commits a new document or the renderer process dies; the
  // new page resubscribes and reattaches from a snapshot. `did-navigate` (not
  // `did-start-navigation`) so a cancelled navigation keeps its live views.
  const dropConsumers = () => detachRendererConsumer(senderId);
  sender.on("did-navigate", dropConsumers);
  sender.on("render-process-gone", dropConsumers);
  sender.once("destroyed", () => {
    sender.removeListener("did-navigate", dropConsumers);
    sender.removeListener("render-process-gone", dropConsumers);
    rendererOutputSenders.delete(senderId);
    detachRendererConsumer(senderId);
  });
}

function detachRendererConsumer(senderId: number): void {
  outputStream.detachConsumer(rendererConsumerId(senderId));
  updatePausedTerminalFlows();
}

function rendererConsumerId(senderId: number): string {
  return `renderer:${senderId}`;
}

function rendererTerminalSubscriberCount(): number {
  return outputStream.countConsumers((consumerId) => consumerId.startsWith("renderer:"));
}

function updateTerminalFlow(id: string): void {
  // Exited terminals keep their output state for a grace period while views
  // drain it, but there is no PTY left to pause.
  if (!terminals.has(id)) {
    terminalFlow.forget(id);
    return;
  }
  terminalFlow.update(id, outputStream.backlogChars(id));
}

function updatePausedTerminalFlows(): void {
  for (const id of terminalFlow.pausedTerminalIds()) updateTerminalFlow(id);
}

export function findEmbeddedTerminal(target: string): EmbeddedTerminalSession | null {
  try {
    return { ...resolveAgentTarget(target, listEmbeddedTerminals()) };
  } catch {
    return null;
  }
}

export async function restoreEmbeddedTerminals(allowedWorkspaces?: string[]): Promise<EmbeddedTerminalRestoreResult> {
  if (isTerminalRestorePaused()) {
    console.warn("[Athena] Terminal restore is paused because the previous launch did not exit cleanly.");
    return { sessions: listEmbeddedTerminals(), unrestored: [], inProgress: false };
  }
  if (restoreInFlight) return { sessions: listEmbeddedTerminals(), unrestored: [], inProgress: true };
  restoreInFlight = true;
  try {
    const restored: EmbeddedTerminalSession[] = [];
    const entries = readRestoreEntries();
    const plan = selectEmbeddedTerminalRestoreEntries(entries, allowedWorkspaces, terminals.keys(), workspaceAvailable);
    // Keep every reservation visible until the successful spawn replaces its saved id.
    // A coordinator can start polling while later entries are still being restored.
    const unrestored: UnrestoredTerminal[] = plan.unavailable.map((entry) => unrestoredTerminal(entry, "workspace-unavailable"));
    for (const entry of plan.live) {
      const liveSession = terminals.get(entry.id)?.session;
      if (liveSession) restored.push({ ...liveSession });
    }
    let attemptedRestore = false;
    for (let index = 0; index < plan.restore.length; index += 1) {
      const entry = plan.restore[index];
      if (!workspaceAvailable(entry.workspace)) {
        // Gone since the plan was made: the drive was unplugged while earlier panes were launching.
        preserveDeferredRestoreEntries([entry]);
        unrestored.push(unrestoredTerminal(entry, "workspace-unavailable"));
        continue;
      }
      const admission = reserveLaunchAdmission({ source: "restore", kind: entry.kind, count: 1 });
      if (!admission.granted) {
        const deferred = plan.restore.slice(index);
        preserveDeferredRestoreEntries(deferred);
        unrestored.push(...deferred.map((item) => unrestoredTerminal(item, "launch-deferred", admission.message)));
        console.warn(`[Athena] ${admission.message} Saved restore entries were preserved for a later retry.`);
        break;
      }

      let launched = 0;
      let stopAfterAttempt = false;
      try {
        const resumeSessionId = await resolveRestoreResumeSessionId(entry, entries);
        if (hasMissingSavedRestoreIdentity(entry, resumeSessionId)) {
          // A known conversation disappearing from the provider store is not
          // permission to silently replace it with a fresh conversation. Keep
          // this entry for explicit user recovery while restoring independent
          // entries after it.
          preserveDeferredRestoreEntries([entry]);
          unrestored.push(unrestoredTerminal(entry, "session-missing"));
          console.warn(
            `[Athena] Restore deferred for ${entry.title}: saved provider session identity is unavailable. `
            + "No fresh session was launched.",
          );
        } else {
          attemptedRestore = true;
          recordRestoreAttempts([entry]);
          const session = await spawnEmbeddedTerminal(entry.workspace, {
            kind: entry.kind,
            title: entry.title,
            cols: 96,
            rows: 28,
            resumeSessionId: resumeSessionId ?? undefined,
            sessionLabel: entry.sessionLabel ?? undefined,
            // Without a resumable session the spawn starts a fresh provider
            // session, so a saved provider id would be a stale, wrong binding.
            providerSessionId: resumeSessionId ? entry.providerSessionId ?? resumeSessionId : undefined,
            contextMode: "none",
            controlSource: "restore",
            // Only panes launched with an effort (orchestrator workers) saved these; others restore as before.
            ...(entry.launchSettings ? {
              model: entry.launchSettings.model ?? undefined,
              effort: entry.launchSettings.effort,
              ...(entry.launchSettings.repliesPath ? { repliesPath: entry.launchSettings.repliesPath } : {}),
            } : {}),
          }, { header: entry.header, orchestrator: entry.orchestrator, previousId: entry.id, binding: entry.launchSettings?.binding,
            restoredFrom: entry.launchSettings?.restoredFrom ?? entry.id });
          if (session.status === "running") {
            launched = 1;
            restored.push(session);
            const settleMs = launchStaggerDelayMs(entry.kind, index + 1);
            if (settleMs > 0 && index < plan.restore.length - 1) await delay(settleMs);
          } else {
            preserveDeferredRestoreEntries(plan.restore.slice(index));
            unrestored.push(unrestoredTerminal(entry, "launch-failed", session.error));
            unrestored.push(...plan.restore.slice(index + 1).map((item) => unrestoredTerminal(item, "launch-deferred")));
            stopAfterAttempt = true;
          }
        }
      } catch (error) {
        // A provider/session-store failure must not consume the current entry or
        // every entry after it. Preserve the unstarted plan and report it, so the
        // user can retry; the existing idempotency filter prevents a retry from
        // duplicating any terminal that did start.
        preserveDeferredRestoreEntries(plan.restore.slice(index));
        console.warn(`[Athena] Restore of ${entry.title} failed:`, error);
        unrestored.push(unrestoredTerminal(entry, "launch-failed", error instanceof Error ? error.message : String(error)));
        unrestored.push(...plan.restore.slice(index + 1).map((item) => unrestoredTerminal(item, "launch-deferred")));
        stopAfterAttempt = true;
      } finally {
        settleLaunchAdmission(admission, launched);
      }
      if (stopAfterAttempt) break;
    }
    if (attemptedRestore) scheduleRestoreAttemptClear();
    return { sessions: restored, unrestored, inProgress: false };
  } finally {
    restoreInFlight = false;
  }
}

function preserveDeferredRestoreEntries(entries: RestorableTerminal[]): void {
  const byId = new Map<string, RestorableTerminal>();
  for (const entry of entries) byId.set(entry.id, entry);
  for (const entry of readRestoreEntries()) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  writeRestoreEntries(Array.from(byId.values()).slice(0, 40));
}

/**
 * The user chose to drop these saved panes (they did not come back and will not be waited for). Only saved panes
 * that are not running go; returns how many did.
 */
export function forgetEmbeddedTerminalRestores(ids: readonly string[]): number {
  const forget = new Set(ids.filter((id) => typeof id === "string" && !terminals.has(id)));
  if (forget.size === 0) return 0;
  const entries = readRestoreEntries();
  const kept = entries.filter((entry) => !forget.has(entry.id));
  if (kept.length === entries.length) return 0;
  writeRestoreEntries(kept);
  return entries.length - kept.length;
}

// Whether a workspace folder is there to launch in. A drive that is not plugged in, or a folder moved or deleted,
// is not; restore keeps such a workspace's saved panes for when it is back.
function workspaceAvailable(workspace: string): boolean {
  try {
    return fs.statSync(path.resolve(workspace)).isDirectory();
  } catch {
    return false;
  }
}

// The session a saved pane resumes (restoreResumeSessionId): what each
// provider's store says about a saved id, and how Codex and OpenCode entries
// saved without one find theirs. `planEntries` are every saved entry, so a
// discovery never takes an id another entry will resume.
async function resolveRestoreResumeSessionId(entry: RestorableTerminal, planEntries: readonly RestorableTerminal[]): Promise<string | null> {
  const startedAtMs = Date.parse(entry.createdAt);
  const spawnedAtMs = Number.isFinite(startedAtMs) ? startedAtMs : 0;
  const lookups: RestoreSessionLookups = {};
  if (entry.kind === "claude") {
    // A pre-assigned --session-id only becomes resumable once Claude has
    // written its session file; without one, `claude --resume` would fail and
    // strand the pane, so restore launches fresh instead.
    lookups.sessionExists = (sessionId) => claudeSessionFileExists(entry.workspace, sessionId);
  } else if (isOpenCodeKind(entry.kind)) {
    // A session deleted inside the TUI would make `--session` fail and strand
    // the pane, so restore confirms the id is still in the session store.
    lookups.sessionExists = (sessionId) => openCodeSessionExists(openCodeDatabaseCandidates(), sessionId);
    lookups.discoverSessionId = (exclude) => openCodeSessionIdForWorkspace(openCodeDatabaseCandidates(), entry.workspace, spawnedAtMs, exclude);
  } else if (entry.kind === "gemini") {
    // `agy --conversation` on a cleaned-up conversation would strand the pane.
    lookups.sessionExists = (sessionId) => geminiConversationExists(geminiCliHome(), sessionId);
    const workerAttempt = entry.launchSettings?.binding?.attempt;
    if (workerAttempt) lookups.discoverWorkerSessionId = async exclude => (await geminiConversationIdForPane(
      geminiCliHome(), { id: entry.id, workspace: entry.workspace, running: false, bound: false,
        spawnedAtMs, launchPrompt: null, submitsMs: [], workerAttempt }, [], exclude,
    )).sessionId;
  } else if (entry.kind === "codex") {
    const sessions = path.join(os.homedir(), ".codex", "sessions");
    lookups.discoverSessionId = (exclude) => codexSessionIdForWorkspace(sessions, entry.workspace, spawnedAtMs, exclude);
    const attempt = entry.launchSettings?.binding?.attempt;
    if (attempt) lookups.discoverWorkerSessionId = (exclude) =>
      codexSessionIdForWorkspace(sessions, entry.workspace, spawnedAtMs, exclude, attempt);
  }
  return restoreResumeSessionId(entry, planEntries, attachedProviderSessionIds(entry.id), lookups);
}

async function claudeSessionFileExists(workspace: string, sessionId: string): Promise<boolean> {
  const projectsDir = path.join(os.homedir(), ".claude", "projects");
  for (const dir of claudeProjectPathCandidates(projectsDir, workspace)) {
    try {
      await fs.promises.access(path.join(dir, `${sessionId}.jsonl`));
      return true;
    } catch {
      // Try the next encoding candidate.
    }
  }
  return false;
}

export function clearSavedEmbeddedTerminalRestores(): number {
  const entries = readRestoreEntries();
  if (entries.length === 0) return 0;
  archiveRestoreEntries(entries);
  writeRestoreEntries([]);
  return entries.length;
}

export async function getPerformanceDiagnostics(): Promise<PerformanceDiagnostics> {
  updatePerformanceRates();
  const pendingOutputBytes = outputStream.pendingChars();
  const bufferedTerminalChars = outputStream.bufferedChars();
  const streamDiagnostics = outputStream.diagnostics();
  const flowDiagnostics = terminalFlow.diagnostics();
  const agentProcesses = await detectAgentProcesses();
  return {
    activeTerminals: terminals.size,
    bufferedTerminalChars,
    pendingOutputBytes,
    maxBufferChars: MAX_BUFFER_CHARS,
    ptyChunksPerSecond: perfCounters.rates.ptyChunksPerSecond,
    ptyBytesPerSecond: perfCounters.rates.ptyBytesPerSecond,
    ipcBatchesPerSecond: perfCounters.rates.ipcBatchesPerSecond,
    ipcBytesPerSecond: perfCounters.rates.ipcBytesPerSecond,
    eventLoopLagMs,
    maxEventLoopLagMs,
    lastOutputBatchAt: perfCounters.lastBatchAt == null ? null : new Date(perfCounters.lastBatchAt).toISOString(),
    rendererTerminalSubscribers: rendererTerminalSubscriberCount(),
    terminalOutputRetries: streamDiagnostics.retries,
    terminalOutputResets: streamDiagnostics.resets,
    terminalOutputFlowPauses: flowDiagnostics.pauses,
    terminalOutputFlowForcedResumes: flowDiagnostics.forcedResumes,
    terminalOutputDroppedChars: streamDiagnostics.droppedOrTruncatedChars,
    terminalOutputDeliveredChars: streamDiagnostics.deliveredChars,
    terminalOutputAcknowledgedChars: streamDiagnostics.acknowledgedChars,
    terminalReplayCount: streamDiagnostics.replayCount,
    terminalReplayBytes: streamDiagnostics.replayBytes,
    terminalReplayDurationMs: streamDiagnostics.replayDurationMs,
    terminalReplayMaxDurationMs: streamDiagnostics.maxReplayDurationMs,
    controlEvents: recentControlEvents(),
    terminalControl: terminalControlStates(),
    agentProcesses,
  };
}

type ManagedProcessOwner = { id: string; title: string; workspace: string };

async function detectAgentProcesses(): Promise<AgentProcessDiagnostic[]> {
  const snapshot = await systemProcessSnapshot();
  if (snapshot.processes.length === 0) return [];
  const managedByPid = new Map<number, ManagedProcessOwner>();
  for (const entry of terminals.values()) {
    const { pid, id, title, workspace } = entry.session;
    if (pid != null) managedByPid.set(pid, { id, title, workspace });
  }

  const agents: AgentProcessDiagnostic[] = [];
  for (const processInfo of snapshot.processes) {
    const agent = classifyAgentProcess(processInfo.command);
    if (!agent) continue;
    const owner = findManagedOwner(processInfo.pid, snapshot.byPid, managedByPid);
    agents.push({
      pid: processInfo.pid,
      ppid: processInfo.ppid,
      agent,
      command: processInfo.command,
      managedTerminalId: owner?.id ?? null,
      managedTerminalTitle: owner?.title ?? null,
      workspace: owner?.workspace ?? extractWorkspaceFromCommand(processInfo.command),
    });
  }
  return agents
    .sort((left, right) => Number(Boolean(left.managedTerminalId)) - Number(Boolean(right.managedTerminalId)) || left.pid - right.pid)
    .slice(0, 80);
}

type ProcessInfo = {
  pid: number;
  ppid: number | null;
  command: string;
};

type ProcessSnapshot = {
  processes: ProcessInfo[];
  byPid: Map<number, ProcessInfo>;
};

let processSnapshotCache: { sampledAt: number; snapshot: Promise<ProcessSnapshot> } | null = null;

/** One system process sample (list + PID index), shared for a short TTL. */
function systemProcessSnapshot(): Promise<ProcessSnapshot> {
  const now = Date.now();
  if (processSnapshotCache && now - processSnapshotCache.sampledAt < AGENT_PROCESS_CACHE_TTL_MS) {
    return processSnapshotCache.snapshot;
  }
  const snapshot = listSystemProcesses().then((processes) => ({
    processes,
    byPid: new Map(processes.map((entry) => [entry.pid, entry])),
  }));
  processSnapshotCache = { sampledAt: now, snapshot };
  return snapshot;
}

async function listSystemProcesses(): Promise<ProcessInfo[]> {
  if (process.platform === "linux") return listLinuxProcesses();
  // Windows has no `ps`; spawning it only ever failed. Enumerating via WMI or
  // PowerShell costs far more than this optional diagnostic is worth.
  if (process.platform === "win32") return [];
  return listPsProcesses();
}

async function listLinuxProcesses(): Promise<ProcessInfo[]> {
  try {
    const entries = await fs.promises.readdir("/proc", { withFileTypes: true });
    const pids = entries
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => Number(entry.name));
    const results = await Promise.all(pids.map((pid) => readLinuxProcess(pid)));
    return results.filter((entry): entry is ProcessInfo => Boolean(entry));
  } catch {
    return listPsProcesses();
  }
}

async function readLinuxProcess(pid: number): Promise<ProcessInfo | null> {
  try {
    const cmdline = await fs.promises.readFile(`/proc/${pid}/cmdline`, "utf8");
    const command = cmdline.replace(/\0/g, " ").trim();
    // Kernel threads have no command line; skip their second read entirely.
    if (!command) return null;
    const stat = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
    return { pid, ppid: parseLinuxStatPpid(stat), command };
  } catch {
    return null;
  }
}

/** `/proc/<pid>/stat` is "pid (comm) state ppid ..."; comm may contain ") ". */
function parseLinuxStatPpid(stat: string): number | null {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 2);
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) ? ppid : null;
}

async function listPsProcesses(): Promise<ProcessInfo[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 2_000_000 });
    return stdout.split("\n").map((line): ProcessInfo | null => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) return null;
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        command: match[3],
      };
    }).filter((entry): entry is ProcessInfo => Boolean(entry));
  } catch {
    return [];
  }
}

function findManagedOwner(
  pid: number,
  byPid: Map<number, ProcessInfo>,
  managedByPid: Map<number, ManagedProcessOwner>,
): ManagedProcessOwner | null {
  const seen = new Set<number>();
  let current: number | null = pid;
  while (current && !seen.has(current)) {
    seen.add(current);
    const managed = managedByPid.get(current);
    if (managed) return managed;
    current = byPid.get(current)?.ppid ?? null;
  }
  return null;
}

function extractWorkspaceFromCommand(command: string): string | null {
  const cdMatch = command.match(/\bcd\s+'([^']+)'/);
  if (cdMatch) return cdMatch[1];
  const codexCdMatch = command.match(/--cd\s+('([^']+)'|"([^"]+)"|([^\s]+))/);
  if (codexCdMatch) return codexCdMatch[2] ?? codexCdMatch[3] ?? codexCdMatch[4] ?? null;
  return null;
}

// `restored` carries what only a restored pane brings back (never set from the renderer or the control API).
export async function spawnEmbeddedTerminal(
  workspace: string,
  options: EmbeddedTerminalSpawnOptions = {},
  restored: { header?: PaneHeader; orchestrator?: OrchestratorRestoreState; previousId?: string; binding?: WorkerBinding; restoredFrom?: string } = {},
): Promise<EmbeddedTerminalSession> {
  const cwd = path.resolve(workspace);
  const stat = fs.existsSync(cwd) ? fs.statSync(cwd) : null;
  if (!stat?.isDirectory()) {
    throw new Error(`Workspace does not exist: ${cwd}`);
  }

  const setup = normalizeSetupRequest(options.setup);
  const kind = setup ? "shell" : options.kind ?? "shell";
  if (options.effort !== undefined && !isAgentEffort(options.effort)) throw new Error(`Unknown effort level: ${String(options.effort)}`);
  // Agents without an effort setting ignore it.
  const effort = options.effort && (kind === "claude" || kind === "codex" || kind === "gemini") ? options.effort : null;
  if (options.repliesPath !== undefined && !isOrchestratorRepliesPath(options.repliesPath)) throw new Error(`Not an orchestrator replies folder: ${String(options.repliesPath)}`);
  const repliesPath = effort ? options.repliesPath ?? null : null;
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const contextMode = resolveAgentContextMode(options.contextMode, options.task, options.contextText);
  const backendUrl = getBackendState().baseUrl;
  const controlUrl = getControlState().baseUrl;
  // A resumed conversation is given no prompt, except a restarted orchestrator worker (a resume with an effort),
  // whose next task goes in with the launch.
  const contextPrompt = kind === "shell" || kind === "hermes" || (options.resumeSessionId && !effort) || contextMode === "none"
    ? null
    : writeAgentContextPrompt(
        cwd,
        kind,
        contextMode,
        options.title,
        options.task,
        options.contextText,
      );
  const promptPath = contextPrompt?.path ?? null;
  const mcpWiring = resolveAgentMcpWiring(kind, backendUrl, controlUrl);
  // Fresh Claude panes get their session id assigned up front (claude
  // --session-id <uuid>) instead of inferred from session-file mtimes after
  // launch. Inference mis-attached a neighbor pane's session when two panes
  // shared a workspace, which routed injected input to the wrong agent (#137).
  const assignedSessionId = kind === "claude" && !options.resumeSessionId && !options.providerSessionId
    ? randomUUID()
    : null;
  const setupLaunch = setup ? await resolveAgentSetupLaunch(setup.agent, setup.action, cwd) : null;
  const launch = setupLaunch ?? terminalLaunch(kind, cwd, promptPath, options.resumeSessionId, mcpWiring.launch, assignedSessionId, options.model, effort, repliesPath);
  const sessionLabel = options.sessionLabel ?? defaultSessionLabel(kind, options.resumeSessionId ?? assignedSessionId ?? undefined);
  const providerSessionId = isAgentKind(kind) ? options.providerSessionId ?? options.resumeSessionId ?? assignedSessionId : null;
  const paneName = options.title ?? setupLaunch?.title ?? defaultTitle(kind);
  const automatic = isDefaultTitle(kind, paneName) && !restored.header?.renamed;
  const resumedTitle = options.resumeSessionId && sessionLabel !== providerSessionId && sessionLabel !== "New" ? sessionLabel : null;
  const initialTitle = automatic && isAgentKind(kind) && kind !== "hermes" ? taskTitle(options.task ?? resumedTitle) : undefined;
  const header = restored.header ?? (initialTitle ? { title: initialTitle } : undefined);
  const restoreEntry: RestorableTerminal = {
    id,
    title: paneName,
    ...(header ? { header } : {}),
    kind,
    workspace: cwd,
    sessionLabel,
    providerSessionId,
    resumeSessionId: isAgentKind(kind) ? options.resumeSessionId ?? providerSessionId : null,
    createdAt: new Date().toISOString(),
    ...(restored.orchestrator && supportsOrchestrator(kind) ? { orchestrator: { ...restored.orchestrator } } : {}),
    ...(effort ? { launchSettings: {
      model: options.model ?? null, effort, ...(repliesPath ? { repliesPath } : {}),
      ...(repliesPath && restored.binding ? { binding: restored.binding } : {}),
      ...(repliesPath && restored.restoredFrom ? { restoredFrom: restored.restoredFrom } : {}),
    } } : {}),
  };

  const session: EmbeddedTerminalSession = {
    id,
    title: restoreEntry.title,
    ...(header ? { header } : {}),
    kind,
    workspace: cwd,
    pid: null,
    promptPath,
    initialTask: options.task?.trim() || null,
    ...(repliesPath ? { orchestratorWorker: true } : {}),
    ...(isAgentKind(kind) && options.task?.trim() ? { working: true } : {}),
    sessionLabel: restoreEntry.sessionLabel,
    providerSessionId,
    createdAt: restoreEntry.createdAt,
    status: "running",
    exitCode: null,
    error: null,
    orchestrator: false,
  };
  const controlSource = options.controlSource ?? "ui";
  recordSpawnRequested({
    terminalId: session.id,
    title: session.title,
    kind: session.kind,
    workspace: session.workspace,
    source: controlSource,
    preview: session.initialTask,
  });

  try {
    const openCodeBaseline = kind === "opencode" ? resolveOpenCodeBaselineBinary() : null;
    const baseEnv = stringEnv(sanitizedTerminalEnv());
    const pid = await ptyHost.spawn({
      id,
      command: launch.command,
      args: launch.args,
      cwd,
      cols: options.cols ?? 96,
      rows: options.rows ?? 28,
      env: {
        ...baseEnv,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        CONTEXT_WORKSPACE_TERMINAL_ID: id,
        ...(promptPath ? { CONTEXT_WORKSPACE_HERMES_PROMPT: promptPath } : {}),
        ...(openCodeBaseline ? { OPENCODE_BIN_PATH: openCodeBaseline } : {}),
        ...(backendUrl ? { CONTEXT_WORKSPACE_BACKEND_URL: backendUrl } : {}),
        ...(controlUrl ? { CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL: controlUrl } : {}),
        ...mcpWiring.env,
      },
    });

    session.pid = pid;
    // A Gemini pane recognizes its conversation by this text (gemini-sessions.ts), kept now rather than re-read later.
    terminals.set(id, {
      session, input: new PaneInputGate(), restore: restoreEntry,
      ...(session.working ? { submittedAt: Date.parse(session.createdAt) } : {}),
      ...(kind === "gemini" && contextPrompt ? { geminiLaunchPrompt: contextPrompt.text } : {}),
    });
    // A launch task starts the first turn without any input, so report when it finishes.
    terminalAttention.register(id, { agent: isAgentKind(kind), armed: Boolean(session.initialTask) });
    if (!setup) upsertRestoreEntry(restoreEntry, restored.previousId);
    recordSpawnSucceeded({
      terminalId: session.id,
      title: session.title,
      kind: session.kind,
      workspace: session.workspace,
      source: controlSource,
      pid,
    });

    if (restoreEntry.orchestrator?.enabled) await resumeOrchestrator(id);
    const current = terminals.get(id)?.session ?? session;
    emit("embedded-terminal:session", current);
    maybeDiscoverProviderSessionId(session.id, cwd, restoreEntry.createdAt);
    const pane = terminals.get(id);
    if (pane && providerSessionId && (options.resumeSessionId || session.initialTask)) void refreshHeader(pane);
    return { ...current };
  } catch (error) {
    const failed = { ...session, status: "failed" as const, error: String(error) };
    recordSpawnFailed({
      terminalId: failed.id,
      title: failed.title,
      kind: failed.kind,
      workspace: failed.workspace,
      source: controlSource,
      error: failed.error ?? "Terminal spawn failed.",
    });
    emit("embedded-terminal:session", failed);
    return failed;
  }
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export async function writeEmbeddedTerminal(id: string, data: string): Promise<EmbeddedTerminalSession> {
  const entry = requireTerminal(id);
  if (data && !isTerminalReportInput(data)) {
    entry.input.externalInput(true);
  }
  await writePaneInput(entry, data);
  return { ...entry.session };
}

// No keystroke capture or history polling. Inspect the bound session at startup, on submit
// and after output settles. A slow read cannot affect a closed, rebound or renamed pane.
async function refreshHeader(pane: ManagedTerminal, endedAt?: number): Promise<void> {
  const { id, kind, providerSessionId } = pane.session;
  if (appQuitting || terminals.get(id) !== pane || pane.session.status !== "running") return;
  const submittedAt = pane.submittedAt;
  const native = await nativeHeader(pane.session).catch((): NativeHeader => ({}));
  if (appQuitting || terminals.get(id) !== pane || pane.session.status !== "running" || pane.session.providerSessionId !== providerSessionId) return;
  const fallback = kind === "gemini" || kind === "grok" || kind === "hermes" || !providerSessionId;
  const current = pane.session.header;
  const title = isDefaultTitle(kind, pane.session.title) ? native.title : undefined;
  // An old read can finish after the next task has already started.
  const sameTurn = submittedAt != null && submittedAt === pane.submittedAt;
  const completedAt = fallback && sameTurn && endedAt && (native.completedAt ?? 0) < submittedAt
    ? endedAt : native.completedAt;
  const finished = sameTurn && Math.max(completedAt ?? 0, native.interruptedAt ?? 0) >= submittedAt;
  const header = kind === "hermes" ? current : mergeHeader(current, { title, completedAt });
  if (!finished && header === current) return;
  if (finished) pane.submittedAt = undefined;
  pane.session = { ...pane.session, working: pane.submittedAt != null, header };
  if (header !== current) {
    pane.restore = { ...pane.restore, header };
    // Updating a caption must not change restore order or bring back a forgotten pane.
    const saved = readRestoreEntries();
    const index = saved.findIndex(item => item.id === id);
    if (index >= 0) {
      saved[index] = { ...saved[index], header };
      writeRestoreEntries(saved);
    }
  }
  emit("embedded-terminal:session", pane.session);
}

// Short replies and long tool pauses do not always produce a turn-complete notification.
// A trailing read checks the provider's final record, never treating silence alone as a reply.
function afterOutput(pane: ManagedTerminal): void {
  if (pane.headerTimer) {
    pane.headerTimer.refresh();
    return;
  }
  pane.headerTimer = setTimeout(() => {
    pane.headerTimer = undefined;
    if (pane.submittedAt) void refreshHeader(pane);
  }, 2_500);
  pane.headerTimer.unref();
}

// Typed, dictated and orchestrator-delivered tasks all pass through this write.
async function writePaneInput(entry: ManagedTerminal, data: string): Promise<void> {
  const { id, kind } = entry.session;
  const sentAt = Date.now();
  const answering = !!terminalAttention.awaitsUser(id);
  recordTerminalInputActivity(id, sentAt);
  terminalAttention.noteInput(id, data);
  noteGeminiSubmit(entry, data);
  await ptyHost.write(id, data);
  if (appQuitting || terminals.get(id) !== entry || entry.session.status !== "running") return;
  if (!isAgentKind(kind) || isTerminalReportInput(data)) return;
  // Only count text that reached the terminal. A failed paste must leave Enter empty.
  if (!(entry.submission ??= new PromptSubmission()).accept(data, answering)) return;
  entry.submittedAt = sentAt;
  if (!entry.session.working) {
    entry.session = { ...entry.session, working: true };
    emit("embedded-terminal:session", entry.session);
  }
  if (entry.session.providerSessionId && !entry.session.header?.title && !entry.session.header?.renamed) {
    setTimeout(() => void refreshHeader(entry), 650).unref();
  }
}

// Sends dictated text to an agent pane as its own prompt. It goes straight to the pty: no agent message, no control
// event and no log line carries it, and every error below leaves it out. Each write first checks that the agent is
// not asking the user something, because the Enter that ends a prompt would answer it.
export async function submitDictation(id: string, text: string): Promise<void> {
  const entry = requireTerminal(id);
  const title = entry.session.title;
  const plan = planDictationSubmit({
    kind: entry.session.kind,
    status: entry.session.status,
    awaitsUser: terminalAttention.holdsDictation(id),
    text,
    platform: process.platform,
  });
  if (!plan.ok) throw new Error(dictationSubmitError(plan.reason, title));
  const outcome = await entry.input.dictate(plan.writes, paneTransport(entry));
  if (outcome === "busy") throw new Error("Check the pane for pending input before dictating again.");
  if (outcome !== "sent") throw new Error(dictationSubmitError(outcome, title));
}

const GEMINI_SUBMITS_KEPT = 16;

// agy creates a conversation the moment its first message is submitted, so the
// times Enter reached a Gemini pane tell its new conversation apart from one
// started in a neighbouring pane of the same folder (selectGeminiConversation).
function noteGeminiSubmit(entry: ManagedTerminal, data: string): void {
  if (entry.session.kind !== "gemini" || entry.session.providerSessionId || !data.includes("\r")) return;
  const submits = entry.geminiSubmitsMs ?? [];
  submits.push(Date.now());
  entry.geminiSubmitsMs = submits.slice(-GEMINI_SUBMITS_KEPT);
}

export function renameEmbeddedTerminal(id: string, title: string): EmbeddedTerminalSession {
  const entry = requireTerminal(id);
  const nextTitle = title.trim();
  if (!nextTitle) throw new Error("Session title cannot be empty.");
  const header = { ...entry.session.header, title: undefined, renamed: true };
  entry.session = { ...entry.session, title: nextTitle, header };
  entry.restore = { ...entry.restore, title: nextTitle, header };
  upsertRestoreEntry(entry.restore);
  emit("embedded-terminal:session", entry.session);
  return { ...entry.session };
}

export function orchestratorSnapshot(id: string): OrchestratorSnapshot | null {
  return terminals.get(id)?.session.orchestrator ? orchestrators.snapshot(id) : null;
}

export async function orchestratorAction(command: OrchestratorAction): Promise<OrchestratorSnapshot> {
  if (!terminals.get(command?.paneId)?.session.orchestrator) throw new Error("Coordinator unavailable.");
  try {
    return await orchestrators.action(command);
  } catch {
    // OS and provider errors may include local paths or launch details.
    throw new Error("Could not apply this action. Check the latest mailbox state.");
  }
}

/**
 * Turns orchestrator mode on or off for an agent pane (see orchestrator.ts). The pane keeps one mailbox id on its
 * restore entry, so turning the mode off and on again, or restarting ATHENA, reuses the same mailbox. Asking for
 * the state the pane is already in changes nothing and sends nothing.
 */
export async function setEmbeddedTerminalOrchestrator(id: string, enabled: boolean): Promise<EmbeddedTerminalSession> {
  const entry = requireTerminal(id);
  if (typeof enabled !== "boolean") throw new Error("enabled must be true or false.");
  if (enabled && !supportsOrchestrator(entry.session.kind)) throw new Error(ORCHESTRATOR_UNSUPPORTED_MESSAGE);
  if (entry.session.orchestrator === enabled) return { ...entry.session };
  const mailboxId = entry.restore.orchestrator?.id ?? newOrchestratorId();
  if (enabled) await orchestrators.enable(orchestratorPane(entry.session), mailboxId);
  else await orchestrators.disable(id);
  // The pane may have closed meanwhile (its exit already stopped the mailbox), or a concurrent call finished first.
  if (terminals.get(id) !== entry || entry.session.orchestrator === enabled) return { ...entry.session };
  entry.session = { ...entry.session, orchestrator: enabled };
  entry.restore = { ...entry.restore, orchestrator: { id: mailboxId, enabled } };
  upsertRestoreEntry(entry.restore);
  emit("embedded-terminal:session", entry.session);
  return { ...entry.session };
}

// A restored pane that was orchestrating picks its mailbox up again, without telling its agent anything.
async function resumeOrchestrator(id: string): Promise<void> {
  const entry = terminals.get(id);
  const saved = entry?.restore.orchestrator;
  if (!entry || !saved?.enabled) return;
  try {
    await orchestrators.enable(orchestratorPane(entry.session), saved.id, { restored: true });
  } catch (error) {
    console.warn(`[Athena] Orchestrator mode could not resume for ${entry.session.title}:`, error);
    if (terminals.get(id) !== entry) return;
    entry.restore = { ...entry.restore, orchestrator: { id: saved.id, enabled: false } };
    upsertRestoreEntry(entry.restore);
    return;
  }
  if (terminals.get(id) !== entry) return;
  entry.session = { ...entry.session, orchestrator: true };
}

// Workers open like any other agent pane, with the model and effort their task chose, and pass the same memory
// admission. Each gets its task at launch, a restarted one along with the conversation it reopens. The pane label
// shows `<model> · <effort>`, and survives the session id being discovered.
async function spawnOrchestratorWorker(workspace: string, launch: OrchestratorWorkerLaunch): Promise<OrchestratorPane> {
  const admission = reserveLaunchAdmission({ source: "internal", kind: launch.kind, count: 1 });
  if (admission.decision === "defer") throw new WorkerLaunchDeferred(admission.message);
  if (!admission.granted) throw new Error(admission.message);
  let launched = 0;
  try {
    const session = await spawnEmbeddedTerminal(workspace, {
      kind: launch.kind,
      title: launch.title,
      task: launch.task,
      contextMode: launch.task ? "task" : "none",
      ...(launch.resumeSessionId ? { resumeSessionId: launch.resumeSessionId } : {}),
      ...(launch.model ? { model: launch.model } : {}),
      effort: launch.effort,
      repliesPath: launch.repliesPath,
      sessionLabel: launch.sessionLabel,
      controlSource: "orchestrator",
    }, { binding: launch.binding });
    if (session.status !== "running") {
      if (session.pid != null) throw new UnconfirmedWorkerLaunch("The worker started but its pane was not confirmed.");
      throw new Error(session.error ?? `Failed to launch ${session.title}.`);
    }
    launched = 1;
    return orchestratorPane(session, terminals.get(session.id)?.restore);
  } finally {
    settleLaunchAdmission(admission, launched);
  }
}

// Only the PTY exit event retires a worker and removes its restore entry.
async function closeOrchestratorWorker(id: string): Promise<void> {
  if (!terminals.get(id)?.restore.launchSettings?.repliesPath) throw new Error("Worker is no longer available.");
  await closeWorkerProcess(ptyHost, id);
}

// A worker's pane keeps, with its launch settings, the replies folder of the mailbox it was opened for: that names
// its orchestrator, also after a restore.
function orchestratorPane(session: EmbeddedTerminalSession | RestorableTerminal, restore?: RestorableTerminal): OrchestratorPane {
  return {
    id: session.id,
    kind: session.kind,
    title: session.title,
    workspace: session.workspace,
    createdAt: session.createdAt,
    providerSessionId: session.providerSessionId,
    workerOf: orchestratorIdOfRepliesPath(restore?.launchSettings?.repliesPath),
    binding: restore?.launchSettings?.binding,
    restoredFrom: restore?.launchSettings?.restoredFrom,
    question: terminalAttention.awaitsUser(session.id) ?? (terminalAttention.holdsAutomaticInput(session.id) ? "question" : null),
    lastOutputAt: terminalLastOutputAt(session.id),
  };
}

function orchestratorMessageState(status: AgentMessageStatus | null): OrchestratorMessageState {
  if (status === null) return "unknown";
  if (status === "queued") return "pending";
  if (status === "injecting") return "writing";
  if (status === "failed" || status === "uncertain") return status;
  return "delivered";
}

export async function submitEmbeddedTerminalInput(target: string, text: string): Promise<EmbeddedTerminalSession> {
  const entry = requireTerminalTarget(target);
  if (!text.trim()) throw new Error("Input text cannot be empty.");
  // Text submitted to an agent ends in an Enter, and on a prompt that Enter is an answer.
  if (isAgentKind(entry.session.kind) && terminalAttention.holdsAutomaticInput(entry.session.id)) {
    throw new Error(`${entry.session.title} is asking the user a question in its pane; nothing was typed into it.`);
  }
  const message = createAgentMessage({
    workspace: entry.session.workspace,
    from: "external",
    to: agentHandle(entry.session, listEmbeddedTerminals()),
    toTerminalId: entry.session.id,
    toKind: entry.session.kind,
    text,
    source: "terminal-injection",
    status: "injecting",
  });
  recordInputRequested({ terminalId: entry.session.id, source: "electron-control", preview: text });
  const result = await guardedEnvelope(entry, text);
  if (result !== "written") {
    const error = result === "uncertain" ? "Input may have been pasted. Check the pane before retrying." : "Input held. Check the target pane.";
    recordInputFailed({ terminalId: entry.session.id, source: "electron-control", preview: text, error });
    updateAgentMessageStatus(message.id, result === "uncertain" ? result : "failed", error);
    throw new Error(error);
  }
  recordInputWritten({ terminalId: entry.session.id, source: "electron-control", preview: text });
  updateAgentMessageStatus(message.id, "written");
  return { ...entry.session };
}

function paneTransport(entry: ManagedTerminal) {
  const { id } = entry.session;
  return {
    current: () => terminals.get(id) === entry && entry.session.status === "running",
    asking: () => terminalAttention.holdsAutomaticInput(id),
    write: async (data: string) => {
      await writePaneInput(entry, data);
    },
    delay,
  };
}

function guardedEnvelope(entry: ManagedTerminal, text: string) {
  return entry.input.send(entry.session.kind, text, process.platform, paneTransport(entry));
}

function messageHold(terminalId: string): AgentMessageHold | null {
  const hold = terminals.get(terminalId)?.input.hold;
  if (hold) return hold;
  return agentMessageHold({ active: isTerminalActive(terminalId), awaitsUser: terminalAttention.holdsAutomaticInput(terminalId) ? "question" : null });
}

export async function sendAgentMessage(request: SendAgentMessageRequest, exactPane = false): Promise<SendAgentMessageResult> {
  const sessions = listEmbeddedTerminals();
  const fromSession = request.fromTerminalId ? findEmbeddedTerminal(request.fromTerminalId) : null;
  const workspace = request.workspace ?? fromSession?.workspace ?? null;
  const target = exactPane ? requireTerminal(request.to) : requireTerminalTarget(request.to, workspace);
  if (target.session.status !== "running") throw new Error("Target is no longer running.");
  const handles = agentHandleMap(sessions);
  const message = createAgentMessage({
    workspace: target.session.workspace,
    from: fromSession ? handles.get(fromSession.id) ?? fromSession.title : request.source ?? "human",
    fromTerminalId: fromSession?.id ?? request.fromTerminalId ?? null,
    to: handles.get(target.session.id) ?? target.session.title,
    toTerminalId: target.session.id,
    toKind: target.session.kind,
    text: request.text,
    threadId: request.threadId,
    replyRequested: request.replyRequested,
    hopCount: request.hopCount,
    source: request.source ?? "athena",
    status: exactPane || messageHold(target.session.id) || terminalsWithQueuedMessages.has(target.session.id) ? "queued" : "injecting",
    waitWhileTargetRuns: request.waitWhileTargetRuns,
  });
  if (message.status === "queued") {
    terminalsWithQueuedMessages.add(target.session.id);
    scheduleQueueDrain(target.session.id);
    return { message, terminal: { ...target.session }, queued: true };
  }

  const delivered = await deliverAgentMessage(target, message, "agent-message");
  if (delivered.status === "queued") {
    terminalsWithQueuedMessages.add(target.session.id);
    scheduleQueueDrain(target.session.id);
  }
  return { message: delivered, terminal: { ...target.session }, queued: delivered.status === "queued" };
}

/** Inject a single message envelope into a terminal and record the outcome. */
async function deliverAgentMessage(entry: ManagedTerminal, message: AgentMessage, source: string): Promise<AgentMessage> {
  const envelope = agentMessageEnvelope(message);
  if (message.toTerminalId !== entry.session.id || !agentMessageStatus(message.id)) throw new Error("Message target changed.");
  const injecting = updateAgentMessageStatus(message.id, "injecting") ?? message;
  // Never recover a possibly written envelope from an older "queued" snapshot.
  if (message.source === ORCHESTRATOR_MESSAGE_SOURCE && !flushAgentMessages()) {
    return updateAgentMessageStatus(message.id, "failed", "Could not save delivery intent.") ?? injecting;
  }
  recordInputRequested({ terminalId: entry.session.id, source, preview: envelope });
  const result = await guardedEnvelope(entry, envelope);
  if (result !== "written") {
    const error = result === "uncertain" ? "Text may have reached the pane. Check it before retrying." : "Delivery held before input.";
    if (result !== "queued") recordInputFailed({ terminalId: entry.session.id, source, preview: envelope, error });
    return updateAgentMessageStatus(message.id, result, error) ?? injecting;
  }
  recordInputWritten({ terminalId: entry.session.id, source, preview: envelope });
  return updateAgentMessageStatus(message.id, "written") ?? injecting;
}

// Queued messages wait for the target terminal to return to an idle prompt
// before they are injected, so a message sent to a busy agent is never typed
// into the middle of its current turn. Delivery is retried on a short debounce
// after each burst of terminal output (the agent finishing a turn), and exactly
// one queued message is injected per idle window so they arrive in order without
// piling up. Messages that never find an idle window are expired so they fail
// visibly instead of sitting "queued" forever (expireQueuedAgentMessages), except
// those sent to wait while their target runs.
const QUEUE_DRAIN_DEBOUNCE_MS = 1200;
type QueueDrainTimer = { timer: NodeJS.Timeout; dueAt: number };
const queueDrainTimers = new Map<string, QueueDrainTimer>();
const terminalsWithQueuedMessages = new Set<string>();
const drainInFlight = new Set<string>();

// Called for every output batch of a terminal with queued messages, so the
// debounce only moves a deadline; the armed timer re-arms itself for the
// remainder instead of clearing/creating a timer per PTY batch.
function scheduleQueueDrain(terminalId: string): void {
  const dueAt = Date.now() + QUEUE_DRAIN_DEBOUNCE_MS;
  const existing = queueDrainTimers.get(terminalId);
  if (existing) {
    existing.dueAt = dueAt;
    return;
  }
  const entry: QueueDrainTimer = { dueAt, timer: undefined as unknown as NodeJS.Timeout };
  const fire = () => {
    if (queueDrainTimers.get(terminalId) !== entry) return;
    const remainingMs = entry.dueAt - Date.now();
    if (remainingMs > 0) {
      entry.timer = setTimeout(fire, remainingMs);
      entry.timer.unref?.();
      return;
    }
    queueDrainTimers.delete(terminalId);
    void drainQueuedAgentMessages(terminalId);
  };
  entry.timer = setTimeout(fire, QUEUE_DRAIN_DEBOUNCE_MS);
  entry.timer.unref?.();
  queueDrainTimers.set(terminalId, entry);
}

function clearQueueDrain(terminalId: string): void {
  const entry = queueDrainTimers.get(terminalId);
  if (entry) clearTimeout(entry.timer);
  queueDrainTimers.delete(terminalId);
  terminalsWithQueuedMessages.delete(terminalId);
}

async function drainQueuedAgentMessages(terminalId: string): Promise<void> {
  if (drainInFlight.has(terminalId)) return;
  drainInFlight.add(terminalId);
  try {
    const entry = terminals.get(terminalId);
    if (!entry || entry.session.status !== "running") {
      failQueuedAgentMessages(terminalId, "Target terminal is no longer running.");
      terminalsWithQueuedMessages.delete(terminalId);
      return;
    }
    expireQueuedAgentMessages(terminalId);
    const pending = queuedAgentMessagesForTerminal(terminalId);
    if (pending.length === 0) {
      terminalsWithQueuedMessages.delete(terminalId);
      return;
    }
    if (messageHold(terminalId)) {
      scheduleQueueDrain(terminalId);
      return;
    }
    // Injecting the oldest message makes the terminal busy again, so any
    // remaining messages wait for the next idle window and stay ordered.
    await deliverAgentMessage(entry, pending[0], "agent-message-queue");
    if (queuedAgentMessagesForTerminal(terminalId).length > 0) scheduleQueueDrain(terminalId);
    else terminalsWithQueuedMessages.delete(terminalId);
  } finally {
    drainInFlight.delete(terminalId);
  }
}

/**
 * Write raw bytes straight to the PTY with no line-submit sequencing. Unlike
 * {@link submitEmbeddedTerminalInput}, nothing is appended — the caller controls
 * every byte. This backs interactive input from control API clients,
 * where keystrokes, arrows, and control codes must reach the agent TUI verbatim.
 */
export async function writeEmbeddedTerminalInputRaw(target: string, data: string): Promise<EmbeddedTerminalSession> {
  const entry = requireTerminalTarget(target);
  if (!data) throw new Error("Input data cannot be empty.");
  if (!isTerminalReportInput(data)) entry.input.externalInput(false);
  const preview = rawInputPreview(data);
  recordInputRequested({ terminalId: entry.session.id, source: "electron-control", preview });
  try {
    await writePaneInput(entry, data);
  } catch (error) {
    recordInputFailed({ terminalId: entry.session.id, source: "electron-control", preview, error: String(error) });
    throw error;
  }
  recordInputWritten({ terminalId: entry.session.id, source: "electron-control", preview });
  return { ...entry.session };
}

export async function resizeEmbeddedTerminal(id: string, cols: number, rows: number): Promise<EmbeddedTerminalSession> {
  const entry = terminals.get(id);
  if (!entry) return missingSession(id);
  await ptyHost.resize(id, Math.max(20, Math.floor(cols)), Math.max(6, Math.floor(rows)));
  return { ...entry.session };
}

export async function killEmbeddedTerminal(id: string): Promise<EmbeddedTerminalSession> {
  const entry = requireTerminal(id);
  if (entry.restore.launchSettings?.repliesPath) {
    await closeOrchestratorWorker(id);
    return { ...entry.session };
  }
  await ptyHost.kill(id);
  terminalFlow.forget(id);
  entry.session = { ...entry.session, status: "exited", exitCode: null };
  failQueuedAgentMessages(id, "Target terminal was stopped before delivery.");
  clearQueueDrain(id);
  terminals.delete(id);
  clearTerminalActivity(id);
  // Stopped by Athena, so nothing to report.
  terminalAttention.clear(id);
  removeRestoreEntry(id);
  emitTerminalExit(id, null);
  scheduleTerminalOutputStateCleanup(id);
  noteOrchestratorPaneExit(id);
  return { ...entry.session };
}

// A closed orchestrator stops polling; a closed worker's unanswered tasks get a reply from ATHENA. Its workers are
// the user's panes and keep running.
function noteOrchestratorPaneExit(id: string): void {
  if (appQuitting) return;
  orchestrators.paneExited(id).catch((error) => console.warn("[Athena] Orchestrator could not record a closed pane:", error));
}

function installPtyHostListeners(): void {
  if (ptyHostListenersInstalled) return;
  ptyHostListenersInstalled = true;
  // Hot path: runs for every PTY batch of every terminal, visible or not.
  // Terminals without a mounted consumer only append to their ring buffer.
  ptyHost.on("data", ({ id, data }) => {
    recordTerminalOutput(id);
    recordTerminalOutputActivity(id);
    markTerminalOutputForMessages(id);
    queueOutput(id, data);
    // Emits embedded-terminal:attention when the terminal needs the user (prompt, finished turn, notification).
    terminalAttention.observe(id, data);
    const pane = terminals.get(id);
    if (pane?.submittedAt && pane.session.providerSessionId) afterOutput(pane);
    // Output usually means the agent finished a turn; retry queued delivery
    // once it settles back to an idle prompt.
    if (terminalsWithQueuedMessages.has(id)) scheduleQueueDrain(id);
  });
  ptyHost.on("exit", ({ id, exitCode }) => {
    flushOutput(id);
    const entry = terminals.get(id);
    if (!entry) {
      terminalFlow.forget(id);
      return;
    }
    entry.session = { ...entry.session, status: "exited", exitCode };
    recordTerminalExited(id, exitCode);
    failQueuedAgentMessages(id, "Target terminal exited before delivery.");
    clearQueueDrain(id);
    emitTerminalExit(id, exitCode);
    // Exited on its own (a kill removes the entry first); quitting Athena ends every terminal, which is not news.
    if (appQuitting) terminalAttention.clear(id);
    else terminalAttention.noteExit(id, exitCode);
    terminals.delete(id);
    terminalFlow.forget(id);
    clearTerminalActivity(id);
    forgetRestoreEntryAfterExit(id, entry.session.workspace);
    scheduleTerminalOutputStateCleanup(id);
    noteOrchestratorPaneExit(id);
  });
  ptyHost.on("error", ({ id, error }) => {
    if (!id) {
      console.error("[Athena] PTY host error:", error);
      return;
    }
    const entry = terminals.get(id);
    if (!entry) return;
    entry.session = { ...entry.session, status: "failed", error };
    recordSpawnFailed({
      terminalId: entry.session.id,
      title: entry.session.title,
      kind: entry.session.kind,
      workspace: entry.session.workspace,
      source: "pty-host",
      error,
    });
    failQueuedAgentMessages(id, "Target terminal failed before delivery.");
    clearQueueDrain(id);
    emit("embedded-terminal:session", entry.session);
  });
  ptyHost.on("crash", ({ ids, error }) => {
    console.error("[Athena] PTY host crashed:", error);
    for (const id of ids) {
      flushOutput(id);
      const entry = terminals.get(id);
      if (!entry) {
        terminalFlow.forget(id);
        continue;
      }
      entry.session = { ...entry.session, status: "failed", error };
      recordSpawnFailed({
        terminalId: entry.session.id,
        title: entry.session.title,
        kind: entry.session.kind,
        workspace: entry.session.workspace,
        source: "pty-host",
        error,
      });
      failQueuedAgentMessages(id, "Target terminal crashed before delivery.");
      clearQueueDrain(id);
      emit("embedded-terminal:session", entry.session);
      emitTerminalExit(id, null);
      terminalAttention.clear(id);
      terminals.delete(id);
      terminalFlow.forget(id);
      clearTerminalActivity(id);
      forgetRestoreEntryAfterExit(id, entry.session.workspace);
      scheduleTerminalOutputStateCleanup(id);
      noteOrchestratorPaneExit(id);
    }
  });
}

// A pane that ended on its own is done, so it is not restored next time; unless Athena is quitting, or its folder
// is gone (its drive was unplugged under it), in which case it comes back with the folder.
function forgetRestoreEntryAfterExit(id: string, workspace: string): void {
  if (shouldForgetRestoreEntryOnExit({ appQuitting, workspaceAvailable: !appQuitting && workspaceAvailable(workspace) })) {
    removeRestoreEntry(id);
  }
}

function clearTerminalOutputState(id: string): void {
  const cleanupTimer = outputCleanupTimers.get(id);
  if (cleanupTimer) clearTimeout(cleanupTimer);
  outputCleanupTimers.delete(id);
  outputCleanupDeadlines.delete(id);
  outputStream.clearTerminal(id);
  terminalAttention.clear(id);
  terminalFlow.forget(id);
  for (const [consumerId, consumer] of controlOutputConsumers) {
    if (consumer.terminalId === id) controlOutputConsumers.delete(consumerId);
  }
  if (!outputStream.hasPendingDeliveries()) clearOutputFlushTimer();
}

function scheduleTerminalOutputStateCleanup(id: string): void {
  const current = outputCleanupTimers.get(id);
  if (current) clearTimeout(current);
  const now = Date.now();
  const existingDeadline = outputCleanupDeadlines.get(id);
  const deadline = existingDeadline ?? now + TERMINAL_OUTPUT_MAX_GRACE_MS;
  outputCleanupDeadlines.set(id, deadline);
  // Always retain a newly exited terminal for one ordinary grace interval so
  // a renderer mounting just after the exit can still obtain its final screen.
  const decision = existingDeadline == null
    ? { clear: false, delayMs: Math.min(TERMINAL_OUTPUT_CLEANUP_INTERVAL_MS, deadline - now) }
    : terminalOutputCleanupDecision(
        now,
        deadline,
        outputStream.hasPendingDeliveriesForTerminal(id),
      );
  if (decision.clear) {
    clearTerminalOutputState(id);
    return;
  }
  // Give a renderer that is parsing a large final batch enough time for its
  // drain ACK (including several lost-ACK retries) before releasing replay
  // state. The previous immediate cleanup could discard the process's final
  // output whenever it exited while another batch was in flight.
  const timer = setTimeout(() => {
    outputCleanupTimers.delete(id);
    // Pending final sequences extend retention only to the hard tombstone
    // deadline. A dead renderer can therefore neither lose ordinary slow-drain
    // recovery nor retain buffers/retry timers forever.
    scheduleTerminalOutputStateCleanup(id);
  }, decision.delayMs);
  timer.unref?.();
  outputCleanupTimers.set(id, timer);
}

function emitTerminalExit(id: string, exitCode: number | null): void {
  // Publish any incomplete final UTF-16 code unit as a sequenced replacement
  // character, then flush it before taking the exit cursor. The renderer can
  // therefore hold the exit marker until every final output sequence drains.
  outputStream.finalize(id);
  flushOutput(id);
  const cursor = outputStream.cursor(id);
  const payload = {
    id,
    exitCode,
    epoch: cursor.epoch,
    throughSequence: cursor.sequence,
  };
  emit("embedded-terminal:exit", payload);
  for (const consumer of Array.from(controlOutputConsumers.values())) {
    if (consumer.terminalId !== id) continue;
    try {
      consumer.onExit({
        exitCode,
        epoch: cursor.epoch,
        throughSequence: cursor.sequence,
      });
    } catch {
      // Stream cleanup is owned by the consumer; one failed control client must
      // not interfere with renderer exit delivery or other terminals.
    }
  }
}

function restoreFilePath(): string {
  return hostStatePath("embedded-terminals.json");
}

function restoreAttemptsFilePath(): string {
  return hostStatePath("embedded-terminal-restore-attempts.json");
}

function readRestoreEntries(): RestorableTerminal[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(restoreFilePath(), "utf8"));
    if (!Array.isArray(parsed)) return [];
    return restorableTerminals(parsed);
  } catch {
    return [];
  }
}

function readRestoreAttempts(): RestoreAttemptState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(restoreAttemptsFilePath(), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const state = parsed as Partial<RestoreAttemptState>;
    if (typeof state.startedAt !== "string" || !Array.isArray(state.entries)) return null;
    const entries = restorableTerminals(state.entries);
    return entries.length > 0 ? { startedAt: state.startedAt, entries } : null;
  } catch {
    return null;
  }
}

function writeRestoreAttempts(state: RestoreAttemptState): void {
  try {
    const filePath = restoreAttemptsFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Restore attempt state is a crash-loop guard; app startup must continue.
  }
}

function recordRestoreAttempts(entries: RestorableTerminal[]): void {
  if (entries.length === 0) return;
  const previous = readRestoreAttempts();
  const byId = new Map<string, RestorableTerminal>();
  for (const entry of previous?.entries ?? []) byId.set(entry.id, entry);
  for (const entry of entries) byId.set(entry.id, entry);
  writeRestoreAttempts({
    startedAt: previous?.startedAt ?? new Date().toISOString(),
    entries: Array.from(byId.values()),
  });
}

function clearRestoreAttempts(): void {
  try {
    fs.unlinkSync(restoreAttemptsFilePath());
  } catch {
    // Missing or unreadable attempt state should not block clean shutdown.
  }
}

// Attempt state exists to catch restores that crash the app right back down
// (the SIGBUS loop). Once restored terminals have survived this long, the
// restore itself is proven safe, so the attempt record is cleared; a later
// crash then neither quarantines those terminals nor pauses future restores.
const RESTORE_ATTEMPT_STABILITY_MS = 120_000;
let restoreAttemptClearTimer: NodeJS.Timeout | null = null;

function scheduleRestoreAttemptClear(): void {
  if (restoreAttemptClearTimer) clearTimeout(restoreAttemptClearTimer);
  restoreAttemptClearTimer = setTimeout(() => {
    restoreAttemptClearTimer = null;
    if (!appQuitting) clearRestoreAttempts();
  }, RESTORE_ATTEMPT_STABILITY_MS);
  restoreAttemptClearTimer.unref?.();
}

function quarantinePendingRestoreAttemptsAfterCrash(): void {
  const launchState = readAthenaLaunchState();
  if (!launchState?.terminalRestorePaused && launchState?.cleanExit !== false) return;
  const attempts = readRestoreAttempts();
  if (!attempts) return;

  const attemptedIds = new Set(attempts.entries.map((entry) => entry.id));
  const currentEntries = readRestoreEntries();
  const quarantined = currentEntries.filter((entry) => attemptedIds.has(entry.id));
  if (quarantined.length > 0) {
    archiveRestoreEntries(quarantined, "quarantine", {
      reason: "Previous launch ended before restored terminals exited cleanly.",
      attemptedAt: attempts.startedAt,
      quarantinedAt: new Date().toISOString(),
    });
    writeRestoreEntries(currentEntries.filter((entry) => !attemptedIds.has(entry.id)));
    console.warn(`[Athena] Quarantined ${quarantined.length} embedded terminal restore entries after an unclean launch.`);
  }
  clearRestoreAttempts();
}

function writeRestoreEntries(entries: RestorableTerminal[]): void {
  try {
    const filePath = restoreFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(entries, null, 2), "utf8");
  } catch {
    // Restore state is best-effort; live PTY control remains authoritative.
  }
}

function archiveRestoreEntries(entries: RestorableTerminal[], suffix = "bak", metadata?: Record<string, unknown>): void {
  try {
    const filePath = restoreFilePath();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const archivePath = `${filePath}.${stamp}.${suffix}`;
    const payload = metadata ? { ...metadata, entries } : entries;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(archivePath, JSON.stringify(payload, null, 2), "utf8");
  } catch {
    // Archiving is best-effort. Clearing stale restore state should still proceed.
  }
}

function upsertRestoreEntry(entry: RestorableTerminal, previousId?: string): void {
  const entries = readRestoreEntries().filter((item) => item.id !== entry.id && item.id !== previousId);
  writeRestoreEntries([entry, ...entries].slice(0, 40));
}

function removeRestoreEntry(id: string): void {
  writeRestoreEntries(readRestoreEntries().filter((entry) => entry.id !== id));
}

function restorableTerminals(values: unknown[]): RestorableTerminal[] {
  return values.map(restorableTerminalFromJson).filter((entry): entry is RestorableTerminal => entry !== null);
}

function queueOutput(id: string, data: string): void {
  updatePerformanceRates();
  perfCounters.ptyChunks += 1;
  perfCounters.ptyBytes += Buffer.byteLength(data);
  const now = Date.now();
  // Always retained in the terminal's bounded ring buffer (for later attach
  // replay). Only mounted consumers receive live output, so a terminal with no
  // pane open costs no IPC and schedules no flush.
  outputStream.append(id, data);
  if (outputStream.consumerCount(id) > 0) {
    // A consumer awaiting an ACK is woken by that ACK or its retry timer.
    if (outputStream.hasSendableConsumer(id, now)) scheduleOutputFlush(PTY_FLUSH_INTERVAL_MS, now);
    updateTerminalFlow(id);
  } else if (terminalFlow.isPaused(id)) {
    updateTerminalFlow(id);
  }
}

function clearOutputFlushTimer(): void {
  if (outputFlushTimer) clearTimeout(outputFlushTimer);
  outputFlushTimer = null;
  outputFlushTimerDueAt = 0;
}

function scheduleOutputFlush(delayMs: number, now: number = Date.now()): void {
  const delay = Math.max(0, Math.floor(delayMs));
  const dueAt = now + delay;
  if (outputFlushTimer && outputFlushTimerDueAt <= dueAt) return;
  clearOutputFlushTimer();
  outputFlushTimerDueAt = dueAt;
  outputFlushTimer = setTimeout(() => flushOutput(), delay);
}

function flushOutput(id?: string): void {
  updatePerformanceRates();
  clearOutputFlushTimer();

  const now = Date.now();
  const deliveries = id ? outputStream.pollTerminal(id, now) : outputStream.poll(now);
  for (const delivery of deliveries) {
    if (!sendTerminalDelivery(delivery)) continue;
    perfCounters.ipcBatches += 1;
    // Structured-clone IPC carries UTF-16 code units, so the string length is
    // the honest (and O(1)) measure; the UTF-8 byte count is taken once, at
    // PTY ingress.
    perfCounters.ipcBytes += delivery.data.length;
    perfCounters.lastBatchAt = now;
  }

  // Delivered/acknowledged batches shrink consumer backlogs: lift PTY
  // backpressure as soon as a consumer is back under the low-water mark.
  if (id) updateTerminalFlow(id);
  else updatePausedTerminalFlows();

  const nextDelay = outputStream.nextFlushDelayMs(now, PTY_FLUSH_INTERVAL_MS);
  if (nextDelay != null) scheduleOutputFlush(nextDelay, now);
}

function sendTerminalDelivery(delivery: TerminalStreamDelivery): boolean {
  const controlConsumer = controlOutputConsumers.get(delivery.consumerId);
  if (controlConsumer) {
    let accepted = false;
    try {
      accepted = controlConsumer.onDelivery(delivery);
    } catch {
      accepted = false;
    }
    if (accepted) {
      outputStream.acknowledge(
        delivery.id,
        delivery.consumerId,
        delivery.epoch,
        delivery.sequence,
      );
      return true;
    }
    controlOutputConsumers.delete(delivery.consumerId);
    outputStream.detach(delivery.id, delivery.consumerId);
    return false;
  }
  const senderId = Number(delivery.consumerId.slice("renderer:".length));
  const sender = rendererOutputSenders.get(senderId);
  if (!sender || sender.isDestroyed()) {
    rendererOutputSenders.delete(senderId);
    outputStream.detachConsumer(delivery.consumerId);
    return false;
  }
  try {
    // Renderer protocol payload: keep this shape stable.
    sender.send("embedded-terminal:data", {
      id: delivery.id,
      epoch: delivery.epoch,
      fromSequence: delivery.fromSequence,
      sequence: delivery.sequence,
      data: delivery.data,
      reset: delivery.reset,
    });
    return true;
  } catch {
    rendererOutputSenders.delete(senderId);
    outputStream.detachConsumer(delivery.consumerId);
    return false;
  }
}

export function acknowledgeEmbeddedTerminalOutput(
  id: string,
  senderId: number,
  epoch: string,
  sequence: number,
): void {
  if (!outputStream.acknowledge(id, rendererConsumerId(senderId), epoch, sequence)) return;
  flushOutput(id);
}

function roundRate(value: number): number {
  return Math.round(value * 10) / 10;
}

function updatePerformanceRates(): void {
  const now = Date.now();
  const elapsedMs = now - perfCounters.sampleStartedAt;
  if (elapsedMs < 1000) return;
  const elapsedSeconds = elapsedMs / 1000;
  perfCounters.rates = {
    ptyChunksPerSecond: roundRate(perfCounters.ptyChunks / elapsedSeconds),
    ptyBytesPerSecond: roundRate(perfCounters.ptyBytes / elapsedSeconds),
    ipcBatchesPerSecond: roundRate(perfCounters.ipcBatches / elapsedSeconds),
    ipcBytesPerSecond: roundRate(perfCounters.ipcBytes / elapsedSeconds),
  };
  perfCounters.ptyChunks = 0;
  perfCounters.ptyBytes = 0;
  perfCounters.ipcBatches = 0;
  perfCounters.ipcBytes = 0;
  perfCounters.sampleStartedAt = now;
}

function startEventLoopMonitor(): void {
  if (eventLoopMonitorTimer) return;
  let expectedAt = Date.now() + EVENT_LOOP_SAMPLE_INTERVAL_MS;
  const sample = () => {
    const now = Date.now();
    eventLoopLagMs = Math.max(0, now - expectedAt);
    maxEventLoopLagMs = Math.max(maxEventLoopLagMs, eventLoopLagMs);
    expectedAt = now + EVENT_LOOP_SAMPLE_INTERVAL_MS;
    eventLoopMonitorTimer = setTimeout(sample, EVENT_LOOP_SAMPLE_INTERVAL_MS);
    eventLoopMonitorTimer.unref?.();
  };
  eventLoopMonitorTimer = setTimeout(sample, EVENT_LOOP_SAMPLE_INTERVAL_MS);
  eventLoopMonitorTimer.unref?.();
}

function requireTerminal(id: string): ManagedTerminal {
  const entry = terminals.get(id);
  if (!entry) throw new Error(`Embedded terminal not found: ${id}`);
  return entry;
}

function requireTerminalTarget(target: string, workspace?: string | null): ManagedTerminal {
  const session = resolveAgentTarget(target, listEmbeddedTerminals(), workspace);
  return requireTerminal(session.id);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function missingSession(id: string): EmbeddedTerminalSession {
  return {
    id,
    title: "Unknown terminal",
    kind: "shell",
    workspace: "",
    pid: null,
    promptPath: null,
    initialTask: null,
    sessionLabel: null,
    providerSessionId: null,
    createdAt: new Date().toISOString(),
    status: "exited",
    exitCode: null,
    error: "Embedded terminal not found.",
    orchestrator: false,
  };
}

function resolveMcpServerCommand(): McpServerCommand | null {
  if (!_appRoot) return null;
  const parent = _appRoot.includes(".asar") ? path.dirname(_appRoot) : path.resolve(_appRoot, "..");
  const bundledRuntime = bundledMcpServerCommand(_appRoot);
  if (bundledRuntime) {
    return fs.existsSync(bundledRuntime.command)
      ? bundledRuntime
      : null;
  }
  const serverPath = path.join(parent, "mcp_server", "server.py");
  return fs.existsSync(serverPath)
    ? { command: defaultPythonExecutable(), args: [serverPath] }
    : null;
}

// MCP wiring split: `launch` is threaded into the command builders (Claude's
// --mcp-config file, Codex's -c overrides), while `env` is merged into the spawn
// environment (opencode reads OPENCODE_CONFIG_CONTENT). Each agent uses
// exactly one of the two; the other stays empty.
function normalizeSetupRequest(value: unknown): { agent: AgentCliKind; action: AgentSetupAction } | null {
  if (value === undefined || value === null) return null;
  const { agent, action } = (typeof value === "object" ? value : {}) as { agent?: unknown; action?: unknown };
  if (!isAgentCliKind(agent) || (action !== "install" && action !== "update" && action !== "cleanup")) {
    throw new Error("Unknown agent setup request.");
  }
  return { agent, action };
}

type AgentMcpWiring = { launch: AgentMcpLaunch | null; env: Record<string, string> };

function resolveAgentMcpWiring(kind: EmbeddedTerminalKind, backendUrl: string | null, controlUrl: string | null): AgentMcpWiring {
  const empty: AgentMcpWiring = { launch: null, env: {} };
  if (!isAgentKind(kind) || !backendUrl || !controlUrl) return empty;
  const server = resolveMcpServerCommand();
  if (!server) return empty;
  const discovery = { backend: hostStatePath("backend.json"), control: hostStatePath("electron-control.json") };
  try {
    if (kind === "claude") {
      return { launch: { configPath: writeClaudeMcpConfigFile(server, backendUrl, controlUrl) }, env: {} };
    }
    if (kind === "codex") {
      return { launch: { codexConfigArgs: buildCodexMcpConfigArgs(server, backendUrl, controlUrl, discovery) }, env: {} };
    }
    if (kind === "opencode") {
      return { launch: null, env: { OPENCODE_CONFIG_CONTENT: buildOpenCodeMcpConfigContent(server, backendUrl, controlUrl, discovery) } };
    }
    // Hermes is intentionally unwired: the context_workspace server proxies into
    // the backend (i.e. Hermes itself), so its memory/ask tools would be circular.
    // Hermes also registers MCP servers persistently via `hermes mcp add` rather
    // than through an ephemeral per-launch flag, and bypasses the agentConfig path.
    //
    // Grok has no per-launch MCP flag or config env var; it reads persistent
    // `.grok/settings.json` (`mcpServers`) from the project, so it stays unwired
    // here and picks up context_workspace from that file when present.
    //
    // Gemini (agy 1.5) has none either: its per-session `--settings` rejects
    // `mcpServers`, and `agy mcp add` writes the user's global
    // ~/.gemini/config/mcp_config.json, so it stays unwired too.
  } catch {
    // Non-fatal: agent launches without MCP wiring if config generation fails.
  }
  return empty;
}

function writeClaudeMcpConfigFile(server: McpServerCommand, backendUrl: string, controlUrl: string): string {
  const configPath = path.join(tempWorkspaceDirectory(), `athena-claude-mcp-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const config = buildClaudeMcpConfig(server, backendUrl, controlUrl, {
    backend: hostStatePath("backend.json"), control: hostStatePath("electron-control.json"),
  });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600 });
  return configPath;
}

function writeAgentContextPrompt(
  cwd: string,
  kind: EmbeddedTerminalKind,
  mode: AgentContextMode,
  title?: string,
  task?: string,
  contextText?: string,
): { path: string; text: string } {
  const directory = tempWorkspaceDirectory();
  const promptPath = path.join(directory, `athena-agent-context-${Date.now()}-${Math.random().toString(16).slice(2)}.md`);
  const prompt = buildAgentContextPrompt({
    mode,
    workspace: cwd,
    agentLabel: agentConfig(kind).label,
    title,
    task,
    contextText,
  });
  if (!prompt) throw new Error("Agent context prompt cannot be empty.");
  fs.writeFileSync(promptPath, prompt, { encoding: "utf8", mode: 0o600 });
  return { path: promptPath, text: prompt };
}

function defaultSessionLabel(kind: EmbeddedTerminalKind, resumeSessionId?: string): string | null {
  if (kind === "shell") return null;
  if (kind === "hermes") return resumeSessionId ? resumeSessionId : null;
  return resumeSessionId ? resumeSessionId : "New";
}

/** Backoff before discovery probe `attempt + 1`, or null once exhausted. */
function sessionDiscoveryDelayMs(attempt: number): number | null {
  return attempt < SESSION_DISCOVERY_DELAYS_MS.length ? SESSION_DISCOVERY_DELAYS_MS[attempt] : null;
}

function maybeDiscoverProviderSessionId(terminalId: string, workspace: string, createdAt: string): void {
  const entry = terminals.get(terminalId);
  if (!entry || entry.session.providerSessionId) return;
  if (entry.session.kind === "claude") void discoverClaudeSessionId(terminalId, workspace, createdAt);
  else if (entry.session.kind === "codex") void discoverCodexSessionId(terminalId, workspace, createdAt);
  else if (entry.session.kind === "grok") void discoverGrokSessionId(terminalId, workspace, createdAt);
  else if (entry.session.kind === "gemini") void discoverGeminiSessionId(terminalId);
  else if (isOpenCodeKind(entry.session.kind)) void discoverOpenCodeSessionId(terminalId, workspace, createdAt);
}

// agy cannot be given a conversation id at launch, and a conversation only
// exists once its first message is sent, which may be long after the pane
// opened. So after the usual fast probes a Gemini pane keeps looking every
// GEMINI_DISCOVERY_POLL_MS while it runs without one (GeminiConversationWatcher
// re-reads agy's files only when something changed or is still undecided). It
// takes a conversation only with evidence it started it (gemini-sessions.ts),
// judged against the other Gemini panes of its folder; ids already bound to
// other live panes are excluded, as for the other agents.
async function discoverGeminiSessionId(terminalId: string): Promise<void> {
  const watcher = new GeminiConversationWatcher(geminiCliHome());
  const searching = (): GeminiPane | null => {
    const entry = terminals.get(terminalId);
    if (!entry || entry.session.kind !== "gemini" || entry.session.providerSessionId || entry.session.status !== "running") return null;
    return geminiPane(entry);
  };
  await runGeminiDiscovery({
    isSearching: () => searching() !== null,
    probe: async () => {
      const self = searching();
      if (!self) return null;
      return watcher.poll(self, geminiCompetitors(geminiPanes(), self), attachedProviderSessionIds(terminalId));
    },
    attach: (sessionId) => attachProviderSessionId(terminalId, sessionId),
    wait: delay,
    delayMs: (attempt) => sessionDiscoveryDelayMs(attempt) ?? GEMINI_DISCOVERY_POLL_MS,
  });
}

function geminiPane(entry: ManagedTerminal): GeminiPane {
  const startedAtMs = Date.parse(entry.session.createdAt);
  return {
    id: entry.session.id,
    workspace: entry.session.workspace,
    running: entry.session.status === "running",
    bound: Boolean(entry.session.providerSessionId),
    spawnedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : 0,
    launchPrompt: entry.geminiLaunchPrompt ?? null,
    workerAttempt: entry.restore.launchSettings?.binding?.attempt,
    submitsMs: entry.geminiSubmitsMs ?? [],
  };
}

function geminiPanes(): GeminiPane[] {
  return [...terminals.values()].filter((entry) => entry.session.kind === "gemini").map(geminiPane);
}

// Grok writes one directory per session under ~/.grok/sessions/<urlencoded-cwd>/<id>,
// so the freshest session dir created after the pane spawned is this pane's session.
// Ids already bound to other live panes are excluded so co-located Grok panes don't
// claim each other's session.
async function discoverGrokSessionId(terminalId: string, workspace: string, createdAt: string): Promise<void> {
  const startedAtMs = Date.parse(createdAt);
  const spawnedAtMs = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
  const sessionsDir = path.join(os.homedir(), ".grok", "sessions", encodeURIComponent(path.resolve(workspace)));

  for (let attempt = 0; ; attempt += 1) {
    const entry = terminals.get(terminalId);
    if (!entry || entry.session.kind !== "grok" || entry.session.providerSessionId || entry.session.status !== "running") return;
    const sessionId = grokSessionIdForWorkspace(sessionsDir, spawnedAtMs, attachedProviderSessionIds(terminalId));
    if (sessionId) {
      attachProviderSessionId(terminalId, sessionId);
      return;
    }
    const waitMs = sessionDiscoveryDelayMs(attempt);
    if (waitMs == null) return;
    await delay(waitMs);
  }
}

function grokSessionIdForWorkspace(sessionsDir: string, spawnedAtMs: number, exclude: Set<string>): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best: { id: string; mtimeMs: number } | null = null;
  for (const dirent of entries) {
    if (!dirent.isDirectory() || exclude.has(dirent.name)) continue;
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(path.join(sessionsDir, dirent.name)).mtimeMs;
    } catch {
      continue;
    }
    if (mtimeMs + GROK_SESSION_DISCOVERY_SLACK_MS < spawnedAtMs) continue;
    if (!best || mtimeMs > best.mtimeMs) best = { id: dirent.name, mtimeMs };
  }
  return best?.id ?? null;
}

// Ids bound to other live panes are excluded, which keeps OpenCode panes
// sharing a workspace from claiming each other's session.
async function discoverOpenCodeSessionId(terminalId: string, workspace: string, createdAt: string): Promise<void> {
  const startedAtMs = Date.parse(createdAt);
  const spawnedAtMs = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();

  for (let attempt = 0; ; attempt += 1) {
    const entry = terminals.get(terminalId);
    if (!entry || !isOpenCodeKind(entry.session.kind) || entry.session.providerSessionId || entry.session.status !== "running") return;
    const sessionId = await openCodeSessionIdForWorkspace(openCodeDatabaseCandidates(), workspace, spawnedAtMs, attachedProviderSessionIds(terminalId));
    if (sessionId) {
      attachProviderSessionId(terminalId, sessionId);
      return;
    }
    const waitMs = sessionDiscoveryDelayMs(attempt);
    if (waitMs == null) return;
    await delay(waitMs);
  }
}

async function discoverCodexSessionId(terminalId: string, workspace: string, createdAt: string): Promise<void> {
  const startedAtMs = Date.parse(createdAt);
  const spawnedAtMs = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
  const sessionsDir = path.join(os.homedir(), ".codex", "sessions");

  for (let attempt = 0; ; attempt += 1) {
    const entry = terminals.get(terminalId);
    if (!entry || entry.session.kind !== "codex" || entry.session.providerSessionId || entry.session.status !== "running") return;
    const sessionId = await codexSessionIdForWorkspace(sessionsDir, workspace, spawnedAtMs,
      attachedProviderSessionIds(terminalId), entry.restore.launchSettings?.binding?.attempt);
    if (sessionId) {
      attachProviderSessionId(terminalId, sessionId);
      return;
    }
    const waitMs = sessionDiscoveryDelayMs(attempt);
    if (waitMs == null) return;
    await delay(waitMs);
  }
}

// Fallback only: fresh Claude panes are assigned an explicit --session-id at
// spawn, so this discovery now runs just for terminals that predate that
// change (restored entries without a saved provider session id).
async function discoverClaudeSessionId(terminalId: string, workspace: string, createdAt: string): Promise<void> {
  const startedAtMs = Date.parse(createdAt);
  const spawnedAtMs = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();

  for (let attempt = 0; ; attempt += 1) {
    const entry = terminals.get(terminalId);
    if (!entry || entry.session.kind !== "claude" || entry.session.providerSessionId || entry.session.status !== "running") return;
    const sessionId = await claudeSessionIdForWorkspace(workspace, spawnedAtMs, attachedProviderSessionIds(terminalId));
    if (sessionId) {
      attachProviderSessionId(terminalId, sessionId);
      return;
    }
    const waitMs = sessionDiscoveryDelayMs(attempt);
    if (waitMs == null) return;
    await delay(waitMs);
  }
}

// Session ids already bound to other live terminals must never be discovered
// again: a neighbor pane's session claiming a second terminal is exactly the
// crossed-registry failure from issue #137.
function attachedProviderSessionIds(excludeTerminalId: string): Set<string> {
  const ids = new Set<string>();
  for (const [terminalId, entry] of terminals) {
    if (terminalId === excludeTerminalId) continue;
    if (entry.session.providerSessionId) ids.add(entry.session.providerSessionId);
  }
  return ids;
}

async function claudeSessionIdForWorkspace(
  workspace: string,
  spawnedAtMs: number,
  excludeSessionIds?: ReadonlySet<string>,
): Promise<string | null> {
  const projectsDir = path.join(os.homedir(), ".claude", "projects");
  const candidates: SessionFileCandidate[] = [];
  for (const dir of claudeProjectPathCandidates(projectsDir, workspace)) {
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const filePath = path.join(dir, name);
      try {
        const stat = await fs.promises.stat(filePath);
        const createdMs = effectiveCreationMs(stat);
        if (createdMs < spawnedAtMs - SESSION_DISCOVERY_GRACE_MS) continue;
        const id = await claudeSessionIdFromFile(filePath, path.basename(name, ".jsonl"));
        if (id) candidates.push({ id, createdMs });
      } catch {
        // Claude session discovery is best-effort; restore still falls back to a fresh Claude launch.
      }
    }
  }
  return selectDiscoveredSessionId(candidates, spawnedAtMs, excludeSessionIds);
}

async function claudeSessionIdFromFile(filePath: string, fallback: string): Promise<string | null> {
  try {
    // The sessionId sits in the first few lines; read progressively (32 KiB
    // first) and stop as soon as one is found instead of a 512 KB prefix.
    const { lines } = await readLeadingLines(filePath, {
      maxBytes: 512_000,
      maxLines: 20,
      separator: "\n",
      dropEmpty: true,
      enough: (read) => read.some((line) => Boolean(stringProperty(parseJsonObject(line), "sessionId"))),
    });
    for (const line of lines) {
      const entry = parseJsonObject(line);
      const sessionId = stringProperty(entry, "sessionId");
      if (sessionId) return sessionId;
    }
  } catch {
    return null;
  }
  return fallback || null;
}

/** Binds a discovered provider session to a pane; false when it could not (see canBindDiscoveredSession). */
function attachProviderSessionId(terminalId: string, providerSessionId: string): boolean {
  const entry = terminals.get(terminalId);
  if (!entry || !isSessionDiscoveryKind(entry.session.kind)) return false;
  // Two concurrent discoveries can race to the same candidate; only the first
  // may bind it. A probe can also finish after its pane stopped: a stopped
  // pane keeps no late id.
  if (!canBindDiscoveredSession(entry.session, providerSessionId, attachedProviderSessionIds(terminalId))) return false;
  entry.session = {
    ...entry.session,
    providerSessionId,
    sessionLabel: entry.session.sessionLabel === "New" || !entry.session.sessionLabel ? providerSessionId : entry.session.sessionLabel,
  };
  entry.restore = {
    ...entry.restore,
    providerSessionId,
    resumeSessionId: providerSessionId,
    sessionLabel: entry.restore.sessionLabel === "New" || !entry.restore.sessionLabel ? providerSessionId : entry.restore.sessionLabel,
  };
  upsertRestoreEntry(entry.restore);
  emit("embedded-terminal:session", entry.session);
  void refreshHeader(entry);
  return true;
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
  return typeof item === "string" && item.trim() ? item : null;
}

function isAgentKind(kind: EmbeddedTerminalKind): boolean {
  return kind === "codex" || kind === "opencode" || kind === "claude" || kind === "hermes" || kind === "grok" || kind === "gemini";
}

function isOpenCodeKind(kind: EmbeddedTerminalKind): boolean {
  return kind === "opencode";
}

function isSessionDiscoveryKind(kind: EmbeddedTerminalKind): boolean {
  return kind === "claude" || kind === "codex" || kind === "grok" || kind === "gemini" || isOpenCodeKind(kind);
}

function emit(channel: string, payload: unknown): void {
  broadcastHostEvent(channel, payload);
}
