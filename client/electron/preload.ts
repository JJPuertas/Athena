import type { OrchestratorAction, OrchestratorSnapshot } from "./orchestrator-view-types.js";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { AgentCliKind, AgentCliStatus, PrivateAgentCopies } from "./agent-cli.js";
import type { AgentSession } from "./agent-sessions.js";
import type { AttentionActivatePayload, AttentionNotificationRequest } from "./attention-notifications.js";
import type { BackendState } from "./backend.js";
import type { ControlState } from "./control-server.js";
import type { EmbeddedTerminalRestoreResult, EmbeddedTerminalSession, EmbeddedTerminalSpawnOptions } from "./embedded-terminal.js";
import type { AthenaLaunchState } from "./launch-state.js";
import type { WorkspacePath } from "./platform.js";
import type { TerminalAttentionEvent } from "./terminal-attention.js";
import type { VoiceComponentsStatus, VoiceInstallProgress } from "./voice-install.js";
import type { VoiceEvent } from "./voice-worker.js";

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
  sessionIndex: {
    filesSeen: number;
    filesStatted: number;
    filesParsed: number;
    bytesParsed: number;
    cacheHits: number;
    durationMs: number;
    lastError: string | null;
  } | null;
  controlEvents: Array<{
    id: string;
    at: string;
    kind: string;
    source: string;
    terminalId: string | null;
    terminalTitle: string | null;
    terminalKind: string | null;
    detail: string | null;
    preview: string | null;
  }>;
  terminalControl: Array<{
    terminalId: string;
    title: string;
    kind: string;
    workspace: string;
    pid: number | null;
    status: string;
    lastSpawnAt: string | null;
    spawnSource: string | null;
    lastSpawnResult: string | null;
    lastInjectedAt: string | null;
    lastInjectedBy: string | null;
    lastInjectTextPreview: string | null;
    lastInjectResult: string | null;
    lastPtyWriteAt: string | null;
    lastOutputAt: string | null;
    attentionReason: string | null;
  }>;
  agentProcesses: Array<{
    pid: number;
    ppid: number | null;
    agent: string;
    command: string;
    managedTerminalId: string | null;
    managedTerminalTitle: string | null;
    workspace: string | null;
  }>;
};

export type EmbeddedTerminalStreamSnapshot = {
  id: string;
  epoch: string;
  buffer: string;
  throughSequence: number;
};

export type EmbeddedTerminalDataPayload = {
  id: string;
  epoch: string;
  fromSequence: number;
  sequence: number;
  data: string;
  reset: boolean;
};

export type EmbeddedTerminalExitPayload = {
  id: string;
  exitCode: number | null;
  epoch?: string;
  throughSequence?: number;
};

export type EmbeddedTerminalDataSubscriptionOptions = {
  ackMode?: "after-dispatch" | "manual";
};

export type GraphicsPreference = "auto" | "safe" | "accelerated";
export type GraphicsRuntimeStatus = {
  mode: "safe" | "accelerated";
  reason: string;
  quarantined: boolean;
  preference: GraphicsPreference;
  recommendedMode: "safe" | "accelerated";
  restartRequired: boolean;
  lastGpuCrashAt: string | null;
  lastGpuCrashReason: string | null;
};

export type WorkspaceApi = {
  getBackendState: () => Promise<BackendState>;
  checkBackendHealth: () => Promise<BackendState>;
  restartBackend: () => Promise<BackendState>;
  getControlState: () => Promise<ControlState>;
  checkControlHealth: () => Promise<ControlState>;
  restartControl: () => Promise<ControlState>;
  getLaunchState: () => Promise<AthenaLaunchState | null>;
  clearTerminalRestorePause: () => Promise<AthenaLaunchState>;
  getPreferences: () => Promise<Record<string, string>>;
  setPreference: (key: string, value: string) => Promise<Record<string, string>>;
  getGraphicsStatus: () => Promise<GraphicsRuntimeStatus>;
  setGraphicsPreference: (value: GraphicsPreference) => Promise<GraphicsRuntimeStatus>;
  toWorkspacePath: (workspace: string) => Promise<WorkspacePath>;
  listEmbeddedTerminals: () => Promise<EmbeddedTerminalSession[]>;
  getPendingAgentRestores: () => Promise<{ workspace: string; count: number }[]>;
  restoreEmbeddedTerminals: (allowedWorkspaces?: string[], previousSessionOnly?: boolean) => Promise<EmbeddedTerminalRestoreResult>;
  forgetEmbeddedTerminalRestores: (ids: string[]) => Promise<number>;
  spawnEmbeddedTerminal: (workspace: string, options?: EmbeddedTerminalSpawnOptions) => Promise<EmbeddedTerminalSession>;
  spawnEmbeddedTerminals: (workspace: string, options: EmbeddedTerminalSpawnOptions[]) => Promise<EmbeddedTerminalSession[]>;
  writeEmbeddedTerminal: (id: string, data: string) => Promise<EmbeddedTerminalSession>;
  submitDictation: (id: string, text: string) => Promise<void>;
  renameEmbeddedTerminal: (id: string, title: string) => Promise<EmbeddedTerminalSession>;
  setEmbeddedTerminalOrchestrator: (id: string, enabled: boolean) => Promise<EmbeddedTerminalSession>;
  orchestratorSnapshot: (id: string) => Promise<OrchestratorSnapshot | null>;
  orchestratorAction: (command: OrchestratorAction) => Promise<OrchestratorSnapshot>;
  onOrchestratorSnapshot: (callback: (view: OrchestratorSnapshot) => void) => () => void;
  resizeEmbeddedTerminal: (id: string, cols: number, rows: number) => Promise<EmbeddedTerminalSession>;
  attachEmbeddedTerminalStream: (id: string) => Promise<EmbeddedTerminalStreamSnapshot>;
  ackEmbeddedTerminalData: (id: string, epoch: string, sequence: number) => void;
  getEmbeddedTerminalBuffer: (id: string) => Promise<string>;
  getPerformanceDiagnostics: () => Promise<PerformanceDiagnostics>;
  killEmbeddedTerminal: (id: string) => Promise<EmbeddedTerminalSession>;
  listAgentSessions: (workspace: string) => Promise<AgentSession[]>;
  getAgentClis: () => Promise<{ agents: AgentCliStatus[]; privateCopies: PrivateAgentCopies | null }>;
  checkAgentCli: (kind: AgentCliKind) => Promise<AgentCliStatus>;
  refreshAgentPath: () => Promise<boolean>;
  getDroppedFilePaths: (files: File[]) => Promise<string[]>;
  readClipboardText: () => Promise<string>;
  writeClipboardText: (text: string) => Promise<void>;
  showTerminalContextMenu: (
    request: { hasSelection: boolean; link: string | null },
  ) => Promise<"copy" | "paste" | "selectAll" | "find" | "openLink" | "copyLink" | null>;
  openExternalUrl: (url: string) => Promise<boolean>;
  openFileLink: (url: string) => Promise<boolean>;
  resolveTerminalPaths: (workspace: string, candidates: string[]) => Promise<Array<string | null>>;
  revealPath: (path: string) => Promise<boolean>;
  confirmMultilinePaste: (request: { lines: number; preview: string }) => Promise<boolean>;
  openPath: (path: string) => Promise<boolean>;
  showAttentionNotification: (request: AttentionNotificationRequest) => Promise<boolean>;
  flashWindowForAttention: () => Promise<void>;
  onAttentionActivate: (callback: (payload: AttentionActivatePayload) => void) => () => void;
  onEmbeddedTerminalDataFor: (
    id: string,
    callback: (payload: EmbeddedTerminalDataPayload) => void,
    options?: EmbeddedTerminalDataSubscriptionOptions,
  ) => () => void;
  onEmbeddedTerminalAttention: (callback: (payload: TerminalAttentionEvent) => void) => () => void;
  onEmbeddedTerminalExit: (callback: (payload: EmbeddedTerminalExitPayload) => void) => () => void;
  onEmbeddedTerminalSession: (callback: (session: EmbeddedTerminalSession) => void) => () => void;
  selectWorkspace: () => Promise<WorkspacePath | null>;
  createWorkspaceFolder: () => Promise<WorkspacePath | null>;
  onWorkspaceOpen: (callback: (payload: { workspace: WorkspacePath; select: boolean }) => void) => () => void;
  onWorkspaceClose: (callback: (payload: { workspace: WorkspacePath }) => void) => () => void;
  minimizeWindow: () => Promise<void>;
  toggleMaximizeWindow: () => Promise<boolean>;
  closeWindow: () => Promise<void>;
  voiceStatus: () => Promise<VoiceComponentsStatus>;
  voiceInstall: (attemptId: string) => Promise<VoiceComponentsStatus & { attemptId: string }>;
  voiceCancelInstall: (attemptId: string) => Promise<void>;
  voiceRemove: () => Promise<VoiceComponentsStatus>;
  onVoiceInstallProgress: (callback: (progress: VoiceInstallProgress) => void) => () => void;
  voiceStart: (session: string, corrections: [string, string][]) => void;
  voiceAudio: (session: string, pcm: ArrayBuffer) => void;
  voiceFinish: (session: string) => void;
  voiceCancel: (session: string) => void;
  onVoiceEvent: (callback: (event: VoiceEvent) => void) => () => void;
};

function createIpcSubscription<T>(channel: string, afterDispatch?: (payload: T) => void) {
  const callbacks = new Set<(payload: T) => void>();
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    for (const callback of callbacks) callback(payload);
    afterDispatch?.(payload);
  };
  return (callback: (payload: T) => void) => {
    const wasEmpty = callbacks.size === 0;
    callbacks.add(callback);
    if (wasEmpty) ipcRenderer.on(channel, listener);
    return () => {
      callbacks.delete(callback);
      if (callbacks.size === 0) ipcRenderer.removeListener(channel, listener);
    };
  };
}

const embeddedTerminalDataCallbacksById = new Map<string, Set<(payload: EmbeddedTerminalDataPayload) => void>>();
const manualAckCallbacksById = new Map<string, Set<(payload: EmbeddedTerminalDataPayload) => void>>();
const acknowledgedTerminalSequences = new Map<string, { epoch: string; sequence: number }>();
let embeddedTerminalDataListenerInstalled = false;

const embeddedTerminalDataListener = (_event: Electron.IpcRendererEvent, payload: EmbeddedTerminalDataPayload) => {
  const acknowledged = acknowledgedTerminalSequences.get(payload.id);
  if (acknowledged?.epoch === payload.epoch && payload.sequence <= acknowledged.sequence) {
    ipcRenderer.send("embeddedTerminal:dataAck", payload.id, payload.epoch, payload.sequence);
    return;
  }
  const idCallbacks = embeddedTerminalDataCallbacksById.get(payload.id);
  if (idCallbacks) {
    for (const callback of idCallbacks) callback(payload);
  }
  if ((manualAckCallbacksById.get(payload.id)?.size ?? 0) === 0) {
    acknowledgeEmbeddedTerminalData(payload.id, payload.epoch, payload.sequence);
  }
};

function updateEmbeddedTerminalDataListener(): void {
  // Empty per-terminal callback sets are deleted on unsubscribe.
  const hasSubscribers = embeddedTerminalDataCallbacksById.size > 0;
  if (hasSubscribers && !embeddedTerminalDataListenerInstalled) {
    ipcRenderer.on("embedded-terminal:data", embeddedTerminalDataListener);
    embeddedTerminalDataListenerInstalled = true;
  } else if (!hasSubscribers && embeddedTerminalDataListenerInstalled) {
    ipcRenderer.removeListener("embedded-terminal:data", embeddedTerminalDataListener);
    embeddedTerminalDataListenerInstalled = false;
  }
}

function onEmbeddedTerminalDataFor(
  id: string,
  callback: (payload: EmbeddedTerminalDataPayload) => void,
  options: EmbeddedTerminalDataSubscriptionOptions = {},
) {
  let callbacks = embeddedTerminalDataCallbacksById.get(id);
  const wasEmpty = !callbacks || callbacks.size === 0;
  if (!callbacks) {
    callbacks = new Set();
    embeddedTerminalDataCallbacksById.set(id, callbacks);
  }
  callbacks.add(callback);
  if (options.ackMode === "manual") {
    let manualCallbacks = manualAckCallbacksById.get(id);
    if (!manualCallbacks) {
      manualCallbacks = new Set();
      manualAckCallbacksById.set(id, manualCallbacks);
    }
    manualCallbacks.add(callback);
  }
  updateEmbeddedTerminalDataListener();
  if (wasEmpty) ipcRenderer.send("embeddedTerminal:subscribe", id);
  return () => {
    const current = embeddedTerminalDataCallbacksById.get(id);
    if (current) {
      current.delete(callback);
      if (current.size === 0) {
        embeddedTerminalDataCallbacksById.delete(id);
        acknowledgedTerminalSequences.delete(id);
        ipcRenderer.send("embeddedTerminal:unsubscribe", id);
      }
    }
    const manualCallbacks = manualAckCallbacksById.get(id);
    if (manualCallbacks) {
      manualCallbacks.delete(callback);
      if (manualCallbacks.size === 0) manualAckCallbacksById.delete(id);
    }
    updateEmbeddedTerminalDataListener();
  };
}

function acknowledgeEmbeddedTerminalData(id: string, epoch: string, sequence: number): void {
  const current = acknowledgedTerminalSequences.get(id);
  if (!current || current.epoch !== epoch || sequence > current.sequence) {
    acknowledgedTerminalSequences.set(id, { epoch, sequence });
  }
  ipcRenderer.send("embeddedTerminal:dataAck", id, epoch, sequence);
}
const onEmbeddedTerminalExit = createIpcSubscription<EmbeddedTerminalExitPayload>("embedded-terminal:exit");
const onEmbeddedTerminalSession = createIpcSubscription<EmbeddedTerminalSession>("embedded-terminal:session");
const onOrchestratorSnapshot = createIpcSubscription<OrchestratorSnapshot>("embedded-terminal:orchestrator");
const onEmbeddedTerminalAttention = createIpcSubscription<TerminalAttentionEvent>("embedded-terminal:attention");
const onAttentionActivate = createIpcSubscription<AttentionActivatePayload>("attention:activate");
const onWorkspaceOpen = createIpcSubscription<{ workspace: WorkspacePath; select: boolean }>("workspace:open");
const onWorkspaceClose = createIpcSubscription<{ workspace: WorkspacePath }>("workspace:close");

const onVoiceEvent = createIpcSubscription<VoiceEvent>("voice:event");
const onVoiceInstallProgress = createIpcSubscription<VoiceInstallProgress>("voice:installProgress");

const api: WorkspaceApi = {
  getBackendState: () => ipcRenderer.invoke("backend:getState"),
  checkBackendHealth: () => ipcRenderer.invoke("backend:checkHealth"),
  restartBackend: () => ipcRenderer.invoke("backend:restart"),
  getControlState: () => ipcRenderer.invoke("control:getState"),
  checkControlHealth: () => ipcRenderer.invoke("control:checkHealth"),
  restartControl: () => ipcRenderer.invoke("control:restart"),
  getLaunchState: () => ipcRenderer.invoke("launchState:get"),
  clearTerminalRestorePause: () => ipcRenderer.invoke("launchState:clearTerminalRestorePause"),
  getPreferences: () => ipcRenderer.invoke("preferences:get"),
  setPreference: (key, value) => ipcRenderer.invoke("preferences:set", key, value),
  getGraphicsStatus: () => ipcRenderer.invoke("graphics:getStatus"),
  setGraphicsPreference: (value) => ipcRenderer.invoke("graphics:setPreference", value),
  toWorkspacePath: (workspace: string) => ipcRenderer.invoke("workspace:toPath", workspace),
  listEmbeddedTerminals: () => ipcRenderer.invoke("embeddedTerminal:list"),
  getPendingAgentRestores: () => ipcRenderer.invoke("embeddedTerminal:pendingAgents"),
  restoreEmbeddedTerminals: (allowedWorkspaces, previousSessionOnly) => ipcRenderer.invoke("embeddedTerminal:restore", allowedWorkspaces, previousSessionOnly),
  forgetEmbeddedTerminalRestores: (ids) => ipcRenderer.invoke("embeddedTerminal:forgetRestores", ids),
  spawnEmbeddedTerminal: (workspace, options) => ipcRenderer.invoke("embeddedTerminal:spawn", workspace, options),
  spawnEmbeddedTerminals: (workspace, options) => ipcRenderer.invoke("embeddedTerminal:spawnBatch", workspace, options),
  writeEmbeddedTerminal: (id, data) => ipcRenderer.invoke("embeddedTerminal:write", id, data),
  submitDictation: (id, text) => ipcRenderer.invoke("embeddedTerminal:submitDictation", id, text),
  renameEmbeddedTerminal: (id, title) => ipcRenderer.invoke("embeddedTerminal:rename", id, title),
  setEmbeddedTerminalOrchestrator: (id, enabled) => ipcRenderer.invoke("embeddedTerminal:setOrchestrator", id, enabled),
  resizeEmbeddedTerminal: (id, cols, rows) => ipcRenderer.invoke("embeddedTerminal:resize", id, cols, rows),
  attachEmbeddedTerminalStream: (id) => ipcRenderer.invoke("embeddedTerminal:attachStream", id),
  ackEmbeddedTerminalData: acknowledgeEmbeddedTerminalData,
  getEmbeddedTerminalBuffer: (id) => ipcRenderer.invoke("embeddedTerminal:buffer", id),
  getPerformanceDiagnostics: () => ipcRenderer.invoke("performance:diagnostics"),
  killEmbeddedTerminal: (id) => ipcRenderer.invoke("embeddedTerminal:kill", id),
  listAgentSessions: (workspace) => ipcRenderer.invoke("agentSessions:list", workspace),
  getAgentClis: () => ipcRenderer.invoke("agents:status"),
  checkAgentCli: (kind) => ipcRenderer.invoke("agents:check", kind),
  refreshAgentPath: () => ipcRenderer.invoke("agents:refreshPath"),
  getDroppedFilePaths: async (files) => files.map((file) => webUtils.getPathForFile(file)).filter(Boolean),
  readClipboardText: () => ipcRenderer.invoke("clipboard:readText"),
  writeClipboardText: (text) => ipcRenderer.invoke("clipboard:writeText", text),
  showTerminalContextMenu: (request) => ipcRenderer.invoke("terminal:contextMenu", request),
  openExternalUrl: (url) => ipcRenderer.invoke("shell:openExternal", url),
  openFileLink: (url) => ipcRenderer.invoke("shell:openFileLink", url),
  resolveTerminalPaths: (workspace, candidates) => ipcRenderer.invoke("shell:resolvePaths", workspace, candidates),
  revealPath: (path) => ipcRenderer.invoke("shell:revealPath", path),
  confirmMultilinePaste: (request) => ipcRenderer.invoke("terminal:confirmPaste", request),
  openPath: (path) => ipcRenderer.invoke("shell:openPath", path),
  showAttentionNotification: (request) => ipcRenderer.invoke("attention:notify", request),
  flashWindowForAttention: () => ipcRenderer.invoke("attention:flash"),
  onAttentionActivate,
  onEmbeddedTerminalDataFor,
  orchestratorSnapshot: id => ipcRenderer.invoke("embeddedTerminal:orchestratorSnapshot", id),
  orchestratorAction: command => ipcRenderer.invoke("embeddedTerminal:orchestratorAction", command),
  onOrchestratorSnapshot,
  onEmbeddedTerminalAttention,
  onEmbeddedTerminalExit,
  onEmbeddedTerminalSession,
  selectWorkspace: () => ipcRenderer.invoke("dialog:selectWorkspace"),
  createWorkspaceFolder: () => ipcRenderer.invoke("dialog:createWorkspaceFolder"),
  onWorkspaceOpen,
  onWorkspaceClose,
  minimizeWindow: () => ipcRenderer.invoke("window:minimize"),
  toggleMaximizeWindow: () => ipcRenderer.invoke("window:toggleMaximize"),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  voiceStatus: () => ipcRenderer.invoke("voice:status"),
  voiceInstall: (attemptId) => ipcRenderer.invoke("voice:install", attemptId),
  voiceCancelInstall: (attemptId) => ipcRenderer.invoke("voice:cancelInstall", attemptId),
  voiceRemove: () => ipcRenderer.invoke("voice:remove"),
  onVoiceInstallProgress,
  voiceStart: (session, corrections) => ipcRenderer.send("voice:start", session, corrections),
  voiceAudio: (session, pcm) => ipcRenderer.send("voice:audio", session, pcm),
  voiceFinish: (session) => ipcRenderer.send("voice:finish", session),
  voiceCancel: (session) => ipcRenderer.send("voice:cancel", session),
  onVoiceEvent,
};

contextBridge.exposeInMainWorld("contextWorkspace", api);
