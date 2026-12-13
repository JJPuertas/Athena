import type { PaneHeader } from "../electron/terminal-titles";
import type { OrchestratorAction, OrchestratorSnapshot } from "../electron/orchestrator-view-types";
import type { BackendStatus, ElectronControlStatus } from "./api";
import type { TerminalAttentionEvent } from "./workspace-attention";

export type EmbeddedTerminalKind = "shell" | "hermes" | "codex" | "opencode" | "claude" | "grok" | "gemini";
export type AgentSessionProvider = "codex" | "opencode" | "claude" | "hermes" | "grok" | "gemini";
export type WorkspacePath = {
  nativePath: string;
  wslPath: string | null;
  displayPath: string;
};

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
  // Orchestrator mode: this pane's agent can open other agents and hand them tasks. A main process
  // that predates the mode leaves it out, which counts as false (orchestratorModeOn).
  orchestrator: boolean;
};

// Why a saved pane of the workspace being restored did not come back (terminal-restore-policy.ts). It stays saved.
export type RestoreProblem = "workspace-unavailable" | "session-missing" | "launch-deferred" | "launch-failed";
export type UnrestoredEmbeddedTerminal = {
  id: string;
  kind: EmbeddedTerminalKind;
  title: string;
  workspace: string;
  problem: RestoreProblem;
  detail: string | null;
};
// What restoring a workspace did. `inProgress`: another restore was still running, so this one has no news.
export type EmbeddedTerminalRestoreResult = {
  sessions: EmbeddedTerminalSession[];
  unrestored: UnrestoredEmbeddedTerminal[];
  inProgress: boolean;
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

export type AttentionNotificationRequest = {
  title: string;
  body: string;
  workspace: string;
  sessionId: string;
};

export type EmbeddedTerminalExitPayload = {
  id: string;
  exitCode: number | null;
  epoch?: string;
  throughSequence?: number;
};

// What a right click in a pane's terminal can offer, and what the user picked from the native menu.
export type TerminalContextMenuRequest = { hasSelection: boolean; link: string | null };
export type TerminalContextMenuChoice = "copy" | "paste" | "selectAll" | "find" | "openLink" | "copyLink" | null;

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

export type AgentCliKind = Exclude<EmbeddedTerminalKind, "shell">;
export type AgentSetupAction = "install" | "update" | "cleanup";

export type EmbeddedTerminalSpawnOptions = {
  kind?: EmbeddedTerminalKind;
  title?: string;
  task?: string;
  cols?: number;
  rows?: number;
  resumeSessionId?: string;
  sessionLabel?: string;
  providerSessionId?: string;
  // a pane that installs, updates or cleans up an agent CLI (the command comes from the main process)
  setup?: { agent: AgentCliKind; action: AgentSetupAction };
};

// One coding-agent CLI as the terminals would find it (electron/agent-cli.ts).
export type AgentCliStatus = {
  kind: AgentCliKind;
  label: string;
  executable: string;
  installed: boolean;
  path: string | null;
  installCommand: string;
  updateCommand: string;
  docsUrl: string;
  needsNpm: boolean;
  npmAvailable: boolean;
};

// Agent packages an older Athena installed into its private npm prefix, which it no longer uses.
export type PrivateAgentCopies = {
  prefix: string;
  kinds: AgentCliKind[];
  packages: string[];
  labels: string[];
  command: string;
};

export type AgentCliReport = { agents: AgentCliStatus[]; privateCopies: PrivateAgentCopies | null };

export type AgentSession = {
  id: string;
  provider: AgentSessionProvider;
  title: string;
  workspace: string;
  branch: string | null;
  model: string | null;
  agent: string | null;
  createdAt: string;
  updatedAt: string;
  status: "running" | "exited" | "historical";
  terminalId: string | null;
  pid: number | null;
  resumeCommand: string | null;
  metadata: Record<string, string>;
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
  sessionIndex: {
    filesSeen: number;
    filesStatted: number;
    filesParsed: number;
    bytesParsed: number;
    cacheHits: number;
    durationMs: number;
    lastError: string | null;
  } | null;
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

export type ControlEvent = {
  id: string;
  at: string;
  kind: string;
  source: string;
  terminalId: string | null;
  terminalTitle: string | null;
  terminalKind: string | null;
  detail: string | null;
  preview: string | null;
};

export type TerminalControlState = {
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
};

export type AthenaLaunchState = {
  pid: number;
  startedAt: string;
  cleanExit: boolean;
  terminalRestorePaused: boolean;
  previousCrashAt: string | null;
};

type WorkspaceApi = {
  getBackendState: () => Promise<BackendStatus>;
  checkBackendHealth: () => Promise<BackendStatus>;
  restartBackend: () => Promise<BackendStatus>;
  getControlState: () => Promise<ElectronControlStatus>;
  checkControlHealth: () => Promise<ElectronControlStatus>;
  restartControl: () => Promise<ElectronControlStatus>;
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
  // Drops saved panes that did not come back; resolves with how many went.
  forgetEmbeddedTerminalRestores: (ids: string[]) => Promise<number>;
  spawnEmbeddedTerminal: (workspace: string, options?: EmbeddedTerminalSpawnOptions) => Promise<EmbeddedTerminalSession>;
  spawnEmbeddedTerminals: (workspace: string, options: EmbeddedTerminalSpawnOptions[]) => Promise<EmbeddedTerminalSession[]>;
  writeEmbeddedTerminal: (id: string, data: string) => Promise<EmbeddedTerminalSession>;
  submitDictation: (id: string, text: string) => Promise<void>;
  renameEmbeddedTerminal: (id: string, title: string) => Promise<EmbeddedTerminalSession>;
  // Resolves with the updated session, which embedded-terminal:session also carries; rejects for a kind without the mode.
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
  getAgentClis: () => Promise<AgentCliReport>;
  checkAgentCli: (kind: AgentCliKind) => Promise<AgentCliStatus>;
  refreshAgentPath: () => Promise<boolean>;
  getDroppedFilePaths: (files: File[]) => Promise<string[]>;
  // The system clipboard, through the main process: it works whatever has the focus, with no permission prompt.
  readClipboardText: () => Promise<string>;
  writeClipboardText: (text: string) => Promise<void>;
  showTerminalContextMenu: (request: TerminalContextMenuRequest) => Promise<TerminalContextMenuChoice>;
  openExternalUrl: (url: string) => Promise<boolean>;
  // Shows the file a `file:` link names in its folder (or opens the folder it names). Never opens the file.
  openFileLink: (url: string) => Promise<boolean>;
  // Which of these texts, printed in a pane of `workspace`, are files or folders that exist: each one's full
  // path, or null.
  resolveTerminalPaths: (workspace: string, candidates: string[]) => Promise<Array<string | null>>;
  // Shows a file in its folder, or opens a folder. Never opens the file.
  revealPath: (path: string) => Promise<boolean>;
  // Asks before a paste that a plain shell would run line by line.
  confirmMultilinePaste: (request: { lines: number; preview: string }) => Promise<boolean>;
  openPath: (path: string) => Promise<boolean>;
  // Native notification; clicking it raises the window and fires onAttentionActivate.
  showAttentionNotification: (request: AttentionNotificationRequest) => Promise<boolean>;
  flashWindowForAttention: () => Promise<void>;
  onAttentionActivate: (callback: (payload: { workspace: string; sessionId: string }) => void) => () => void;
  onWorkspaceOpen: (callback: (payload: { workspace: WorkspacePath; select: boolean }) => void) => () => void;
  onWorkspaceClose: (callback: (payload: { workspace: WorkspacePath }) => void) => () => void;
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

// Mirrors electron/voice-install.ts and electron/voice-worker.ts, which the renderer cannot import.
export type VoiceComponentsStatus = {
  supported: boolean;
  installed: boolean;
  bytes: number;
  downloadBytes: number;
  directory: string;
};
export type VoiceInstallProgress = { attemptId: string; done: number; total: number; file: string };
export type VoiceEvent =
  | { event: "status"; state: "loading" | "ready" | "stopped"; device?: "cuda" | "cpu" | "fake" }
  | { event: "provisional" | "final"; session: string; text: string }
  | { event: "finished"; session: string }
  | { event: "error"; session: string | null; message: string };

declare global {
  interface Window {
    contextWorkspace?: WorkspaceApi;
  }
}

let previewTerminalCounter = 0;

const browserFallback: WorkspaceApi = {
  async getBackendState() { return fallbackBackendState(); },
  async checkBackendHealth() { return fallbackBackendState(); },
  async restartBackend() { return fallbackBackendState(); },
  async getControlState() { return fallbackControlState(); },
  async checkControlHealth() { return fallbackControlState(); },
  async restartControl() { return fallbackControlState(); },
  async getLaunchState() { return null; },
  async clearTerminalRestorePause() {
    return {
      pid: 0,
      startedAt: new Date().toISOString(),
      cleanExit: true,
      terminalRestorePaused: false,
      previousCrashAt: null,
    };
  },
  async getPreferences() { return {}; },
  async setPreference() { return {}; },
  async getGraphicsStatus() {
    return {
      mode: "safe" as const,
      reason: "Browser preview uses safe graphics mode.",
      quarantined: false,
      preference: "auto" as const,
      recommendedMode: "safe" as const,
      restartRequired: false,
      lastGpuCrashAt: null,
      lastGpuCrashReason: null,
    };
  },
  async setGraphicsPreference() { return this.getGraphicsStatus(); },
  async toWorkspacePath(workspace: string) { return toFallbackWorkspacePath(workspace); },
  async listEmbeddedTerminals() { return []; },
  async getPendingAgentRestores() { return []; },
  async restoreEmbeddedTerminals(): Promise<EmbeddedTerminalRestoreResult> { return { sessions: [], unrestored: [], inProgress: false }; },
  async forgetEmbeddedTerminalRestores() { return 0; },
  async spawnEmbeddedTerminal(workspace: string, options = {}) {
    return {
      id: `preview-${Date.now()}-${++previewTerminalCounter}`,
      title: options.title ?? fallbackTerminalTitle(options.kind ?? "shell"),
      kind: options.kind ?? "shell",
      workspace,
      pid: null,
      promptPath: null,
      initialTask: options.task?.trim() || null,
      sessionLabel: options.sessionLabel ?? (options.kind && options.kind !== "shell" && options.kind !== "hermes" ? "New" : null),
      providerSessionId: options.providerSessionId ?? options.resumeSessionId ?? null,
      createdAt: new Date().toISOString(),
      status: "running",
      exitCode: null,
      error: null,
      orchestrator: false,
    };
  },
  async spawnEmbeddedTerminals(workspace: string, options: EmbeddedTerminalSpawnOptions[]) {
    const sessions: EmbeddedTerminalSession[] = [];
    for (const item of options) sessions.push(await this.spawnEmbeddedTerminal(workspace, item));
    return sessions;
  },
  async writeEmbeddedTerminal() { return this.spawnEmbeddedTerminal("/preview"); },
  async submitDictation() {
    throw new Error("Dictation needs the desktop app.");
  },
  async renameEmbeddedTerminal(id: string, title: string) {
    return { ...(await this.spawnEmbeddedTerminal("/preview")), id, title };
  },
  // Unlike a rename, this cannot be faked with a placeholder session: the App applies the session it gets
  // back, and one from another workspace would make the pane disappear. The preview has no agents to hand
  // tasks to anyway, so it says so.
  async orchestratorSnapshot() { return null; },
  async orchestratorAction() { throw new Error("Orchestrator mode needs the desktop app."); },
  onOrchestratorSnapshot() { return () => undefined; },
  async setEmbeddedTerminalOrchestrator() {
    throw new Error("Orchestrator mode needs the desktop app.");
  },
  async resizeEmbeddedTerminal() { return this.spawnEmbeddedTerminal("/preview"); },
  async attachEmbeddedTerminalStream(id: string) {
    return {
      id,
      epoch: "preview",
      buffer: "[preview terminal buffer]\r\n$ ",
      throughSequence: 0,
    };
  },
  ackEmbeddedTerminalData() {},
  async getEmbeddedTerminalBuffer() { return "[preview terminal buffer]\r\n$ "; },
  async getPerformanceDiagnostics() {
    return {
      activeTerminals: 0,
      bufferedTerminalChars: 0,
      pendingOutputBytes: 0,
      maxBufferChars: 200_000,
      ptyChunksPerSecond: 0,
      ptyBytesPerSecond: 0,
      ipcBatchesPerSecond: 0,
      ipcBytesPerSecond: 0,
      eventLoopLagMs: 0,
      maxEventLoopLagMs: 0,
      lastOutputBatchAt: null,
      rendererTerminalSubscribers: 0,
      terminalOutputRetries: 0,
      terminalOutputResets: 0,
      terminalOutputFlowPauses: 0,
      terminalOutputFlowForcedResumes: 0,
      terminalOutputDroppedChars: 0,
      terminalOutputDeliveredChars: 0,
      terminalOutputAcknowledgedChars: 0,
      terminalReplayCount: 0,
      terminalReplayBytes: 0,
      terminalReplayDurationMs: 0,
      terminalReplayMaxDurationMs: 0,
      sessionIndex: null,
      controlEvents: [],
      terminalControl: [],
      agentProcesses: [],
    };
  },
  async killEmbeddedTerminal() { return { ...(await this.spawnEmbeddedTerminal("/preview")), status: "exited" }; },
  async listAgentSessions(workspace: string) {
    return [
      {
        id: "preview-codex",
        provider: "codex" as const,
        title: "Preview Codex session",
        workspace,
        branch: "main",
        model: "gpt-5.5",
        agent: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: "historical" as const,
        terminalId: null,
        pid: null,
        resumeCommand: "codex resume preview-codex",
        metadata: {},
      },
    ];
  },
  // The browser preview cannot look at the machine: report every agent as installed.
  async getAgentClis() {
    const kinds: AgentCliKind[] = ["claude", "codex", "opencode", "hermes", "grok", "gemini"];
    return { agents: await Promise.all(kinds.map((kind) => this.checkAgentCli(kind))), privateCopies: null };
  },
  async checkAgentCli(kind: AgentCliKind) {
    return {
      kind, label: kind, executable: kind, installed: true, path: null, installCommand: "", updateCommand: "",
      docsUrl: "", needsNpm: false, npmAvailable: true,
    };
  },
  async refreshAgentPath() { return false; },
  async getDroppedFilePaths(files: File[]) { return files.map((file) => file.name).filter(Boolean); },
  async readClipboardText() { return navigator.clipboard?.readText().catch(() => "") ?? ""; },
  async writeClipboardText(text: string) { await navigator.clipboard?.writeText(text).catch(() => undefined); },
  // The preview has no native menus.
  async showTerminalContextMenu() { return null; },
  async openFileLink() { return false; },
  async resolveTerminalPaths(_workspace: string, candidates: string[]) { return candidates.map(() => null); },
  async revealPath() { return false; },
  async confirmMultilinePaste() { return true; },
  async openExternalUrl(url: string) {
    if (!/^https?:\/\//i.test(url)) return false;
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  },
  async openPath() { return false; },
  async showAttentionNotification() { return false; },
  async flashWindowForAttention() { return undefined; },
  onAttentionActivate() { return () => undefined; },
  onWorkspaceOpen() { return () => undefined; },
  onWorkspaceClose() { return () => undefined; },
  onEmbeddedTerminalDataFor() { return () => undefined; },
  onEmbeddedTerminalAttention() { return () => undefined; },
  onEmbeddedTerminalExit() { return () => undefined; },
  onEmbeddedTerminalSession() { return () => undefined; },
  async selectWorkspace() { return fallbackWorkspacePath(); },
  async createWorkspaceFolder() { return null; },
  async minimizeWindow() { return undefined; },
  async toggleMaximizeWindow() { return false; },
  async closeWindow() { return undefined; },
  async voiceStatus() { return fallbackVoiceStatus(); },
  async voiceInstall(attemptId) { return { ...fallbackVoiceStatus(), attemptId }; },
  async voiceCancelInstall() { return undefined; },
  async voiceRemove() { return fallbackVoiceStatus(); },
  onVoiceInstallProgress() { return () => undefined; },
  voiceStart() { return undefined; },
  voiceAudio() { return undefined; },
  voiceFinish() { return undefined; },
  voiceCancel() { return undefined; },
  onVoiceEvent() { return () => undefined; },
};

function fallbackVoiceStatus(): VoiceComponentsStatus {
  // The downloadBytes literal mirrors voice-install.ts, which the renderer cannot import.
  return { supported: false, installed: false, bytes: 0, downloadBytes: 3_643_998_598, directory: "" };
}

function fallbackBackendState(): BackendStatus {
  return {
    baseUrl: null,
    healthy: false,
    running: false,
    port: null,
    lastError: "Electron preload is unavailable in browser preview. Run the desktop app for live backend control.",
  };
}

function fallbackControlState(): ElectronControlStatus {
  return {
    baseUrl: null,
    running: false,
    port: null,
    lastError: "Electron preload is unavailable in browser preview. Run the desktop app for Electron control.",
  };
}

export const desktop = window.contextWorkspace ?? browserFallback;

function fallbackWorkspacePath(): WorkspacePath {
  return toFallbackWorkspacePath("/preview/context-workspace");
}

function toFallbackWorkspacePath(workspace: string): WorkspacePath {
  return {
    nativePath: workspace,
    wslPath: null,
    displayPath: workspace,
  };
}

function fallbackTerminalTitle(kind: EmbeddedTerminalKind): string {
  if (kind === "hermes") return "Hermes";
  if (kind === "codex") return "Codex";
  if (kind === "opencode") return "OpenCode";
  if (kind === "claude") return "Claude";
  if (kind === "grok") return "Grok";
  if (kind === "gemini") return "Gemini";
  return "Shell";
}
