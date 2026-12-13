import React from "react";
import { createRoot } from "react-dom/client";
// The fonts of the Classic and Daylight themes, so screenshots look like the app.
import "@fontsource-variable/manrope/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "../../src/styles/tokens.css";
import "../../src/styles/themes.css";
import "../../src/styles.css";
// Pure (no electron import): what the main process's IPC breadcrumb file keeps of a call.
import { isRedactedIpcChannel, summarizeIpcArgs } from "../../electron/ipc-redaction";

// The whole App on the browser fallback of the desktop API (no Electron), with the workspaces an
// older Athena left behind: two open tabs and a last workspace, but no project catalog yet.
// A reload keeps whatever the App stored, like a restart would.
const tabs = [
  { nativePath: "/srv/work/athena-fork", wslPath: null, displayPath: "/srv/work/athena-fork" },
  { nativePath: "/srv/work/client-portal", wslPath: null, displayPath: "/srv/work/client-portal" },
];
if (localStorage.getItem("context-workspace:workspaces") === null) {
  localStorage.setItem("context-workspace:workspaces", JSON.stringify(tabs));
  localStorage.setItem("context-workspace:lastWorkspace", JSON.stringify(tabs[0]));
}
// What an agent does over the control API: close a workspace (desktop.onWorkspaceClose).
const { desktop } = await import("../../src/electron");
type Session = Awaited<ReturnType<typeof desktop.spawnEmbeddedTerminal>>;
const closeListeners = new Set<(payload: { workspace: (typeof tabs)[number] }) => void>();
desktop.onWorkspaceClose = (listener) => {
  closeListeners.add(listener);
  return () => closeListeners.delete(listener);
};

// A main process that remembers the panes it opened: it lists them, kills them, emits their
// session events and answers Orchestrator mode requests with the updated session. A request does
// not emit the event as well, so the tests see the App apply the session the call resolves with.
const panes = new Map<string, Session>();
const spawnPane = desktop.spawnEmbeddedTerminal.bind(desktop);
desktop.spawnEmbeddedTerminal = async (workspace, options) => {
  const session = await spawnPane(workspace, options);
  panes.set(session.id, session);
  return session;
};
desktop.listEmbeddedTerminals = async () => [...panes.values()];
desktop.killEmbeddedTerminal = async (id) => {
  const session = panes.get(id);
  if (!session) throw new Error(`Embedded terminal not found: ${id}`);
  panes.delete(id);
  return { ...session, status: "exited" };
};
const sessionListeners = new Set<(session: Session) => void>();
desktop.onEmbeddedTerminalSession = (listener) => {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
};
const orchestrator = {
  calls: [] as Array<{ id: string; enabled: boolean }>,
  // A reason to reject the next requests with, as Electron reports a rejected IPC call.
  failWith: null as string | null,
  // While true, requests wait for release().
  hold: false,
  release: () => {},
};
desktop.setEmbeddedTerminalOrchestrator = async (id, enabled) => {
  orchestrator.calls.push({ id, enabled });
  if (orchestrator.hold) await new Promise<void>((resolve) => { orchestrator.release = resolve; });
  if (orchestrator.failWith) {
    throw new Error(`Error invoking remote method 'embeddedTerminal:setOrchestrator': Error: ${orchestrator.failWith}`);
  }
  const session = panes.get(id);
  if (!session) throw new Error(`Embedded terminal not found: ${id}`);
  const updated = { ...session, orchestrator: enabled };
  panes.set(id, updated);
  return updated;
};

// Orchestrator board browser tests can bridge these three calls to the real
// engine running in Playwright's temporary Node workspace.
type View = NonNullable<Awaited<ReturnType<typeof desktop.orchestratorSnapshot>>>;
const boardListeners = new Set<(view: View) => void>();
desktop.onOrchestratorSnapshot = listener => {
  boardListeners.add(listener);
  return () => boardListeners.delete(listener);
};
desktop.orchestratorSnapshot = id => (window as any).readBoard?.(id) ?? Promise.resolve(null);
desktop.orchestratorAction = command => (window as any).boardCommand(command);

// The output side of that main process. It keeps everything a pane printed, but a view that attaches is
// replayed only the last `retainedChars` of it, as the real one does (embedded-terminal.ts). Whatever the
// user types, pastes or the terminal answers lands in `written`.
type DataListener = Parameters<typeof desktop.onEmbeddedTerminalDataFor>[1];
const streams = new Map<string, { all: string; sequence: number; listeners: Set<DataListener> }>();
const streamOf = (id: string) => {
  let stream = streams.get(id);
  if (!stream) {
    stream = { all: "", sequence: 0, listeners: new Set() };
    streams.set(id, stream);
  }
  return stream;
};
const terminalIo = {
  retainedChars: 200_000,
  attaches: [] as string[],
  written: [] as Array<{ id: string; data: string }>,
  // The system clipboard, and the native menu a right click opens: what it was asked to offer and what the
  // user picks from it.
  clipboard: "",
  menus: [] as unknown[],
  menuChoice: null as string | null,
  // What the pane asked the system to open: web addresses, and files or folders.
  opened: [] as string[],
  openedFiles: [] as string[],
};
// Pasting several lines where each one would run asks first; the files a pane names exist or not, and the ones
// that do can be shown in their folder.
Object.assign(terminalIo, {
  pasteQuestions: [] as unknown[],
  pasteAnswer: true,
  existingPaths: {} as Record<string, string>,
  revealed: [] as string[],
});
const more = terminalIo as typeof terminalIo & {
  pasteQuestions: unknown[]; pasteAnswer: boolean; existingPaths: Record<string, string>; revealed: string[];
};
desktop.confirmMultilinePaste = async (request) => { more.pasteQuestions.push(request); return more.pasteAnswer; };
desktop.resolveTerminalPaths = async (_workspace, paths) => paths.map((path) => more.existingPaths[path] ?? null);
desktop.revealPath = async (path) => { more.revealed.push(path); return true; };
desktop.openExternalUrl = async (url) => { terminalIo.opened.push(url); return true; };
desktop.openFileLink = async (url) => { terminalIo.openedFiles.push(url); return true; };
desktop.readClipboardText = async () => terminalIo.clipboard;
desktop.writeClipboardText = async (text) => { terminalIo.clipboard = text; };
desktop.showTerminalContextMenu = async (request) => {
  terminalIo.menus.push(request);
  return terminalIo.menuChoice as Awaited<ReturnType<typeof desktop.showTerminalContextMenu>>;
};
desktop.attachEmbeddedTerminalStream = async (id) => {
  const stream = streamOf(id);
  terminalIo.attaches.push(id);
  const cut = stream.all.length > terminalIo.retainedChars;
  return {
    id,
    epoch: "harness",
    buffer: cut ? `\x1bc[cut]\r\n${stream.all.slice(-terminalIo.retainedChars)}` : stream.all,
    throughSequence: stream.sequence,
  };
};
desktop.onEmbeddedTerminalDataFor = (id, listener) => {
  streamOf(id).listeners.add(listener);
  return () => streamOf(id).listeners.delete(listener);
};
desktop.ackEmbeddedTerminalData = () => {};
desktop.writeEmbeddedTerminal = async (id, data) => {
  terminalIo.written.push({ id, data });
  return panes.get(id)!;
};
desktop.resizeEmbeddedTerminal = async (id) => panes.get(id)!;

// The saved panes of that main process (embedded-terminals.json) and the folders that are not there right now (a
// drive that is not plugged in). Opening a project restores its saved panes, or reports them as waiting for the folder
// and keeps them saved; Forget drops them.
type SavedPane = { id: string; kind: Session["kind"]; title: string; workspace: string; atLastClose?: boolean };
type Unrestored = Awaited<ReturnType<typeof desktop.restoreEmbeddedTerminals>>["unrestored"];
const restoreSetup = JSON.parse(sessionStorage.getItem("appTest:restoreSetup") ?? "{}") as {
  saved?: SavedPane[]; paused?: boolean;
};
const restore = {
  saved: restoreSetup.saved ?? [],
  paused: restoreSetup.paused ?? false,
  missingFolders: [] as string[],
  busyResponses: 0,
  // What the next restore reports instead of restoring anything (agents that did not start).
  failNext: null as Unrestored | null,
  calls: [] as string[],
  forgotten: [] as string[],
};
if (restore.paused) {
  const launch = { pid: 1, startedAt: new Date().toISOString(), cleanExit: false, previousCrashAt: null };
  desktop.getLaunchState = async () => ({ ...launch, terminalRestorePaused: restore.paused });
  desktop.clearTerminalRestorePause = async () => {
    restore.paused = false;
    return { ...launch, terminalRestorePaused: false };
  };
}
// The main process freezes the last closure before the renderer mounts. A
// project added later in the test cannot retroactively belong to that close.
const lastClose = new Set(restore.saved.filter(pane => pane.atLastClose !== false && pane.kind !== "shell").map(pane => pane.id));
const pendingAtStartup = (pane: SavedPane) => lastClose.has(pane.id) && !panes.has(pane.id);
desktop.getPendingAgentRestores = async () => {
  const counts = new Map<string, number>();
  for (const pane of restore.saved) {
    if (!pendingAtStartup(pane)) continue;
    counts.set(pane.workspace, (counts.get(pane.workspace) ?? 0) + 1);
  }
  return Array.from(counts, ([workspace, count]) => ({ workspace, count }));
};
desktop.restoreEmbeddedTerminals = async (allowedWorkspaces = [], agentsOnly = false) => {
  const workspace = allowedWorkspaces[0];
  restore.calls.push(workspace);
  if (restore.paused) return { sessions: [], unrestored: [], inProgress: false };
  if (restore.busyResponses > 0) {
    restore.busyResponses--;
    return { sessions: [], unrestored: [], inProgress: true };
  }
  if (restore.failNext) {
    const unrestored = restore.failNext;
    restore.failNext = null;
    return { sessions: [], unrestored, inProgress: false };
  }
  const mine = restore.saved.filter((pane) => pane.workspace === workspace && (!agentsOnly || pendingAtStartup(pane)));
  if (restore.missingFolders.includes(workspace)) {
    return {
      sessions: [],
      unrestored: mine.map((pane) => ({ ...pane, problem: "workspace-unavailable" as const, detail: null })),
      inProgress: false,
    };
  }
  restore.saved = restore.saved.filter((pane) => !mine.includes(pane));
  const sessions: Session[] = [];
  for (const pane of mine) sessions.push(await desktop.spawnEmbeddedTerminal(workspace, { kind: pane.kind, title: pane.title }));
  return { sessions, unrestored: [], inProgress: false };
};
desktop.forgetEmbeddedTerminalRestores = async (ids) => {
  const before = restore.saved.length;
  restore.saved = restore.saved.filter((pane) => !ids.includes(pane.id));
  restore.forgotten.push(...ids);
  return before - restore.saved.length;
};

// The voice side of that main process (voice:* and the guarded submit). It records what the renderer sent, in
// order (`log`, with a run of audio frames for one session kept as one entry), and the tests play the worker and
// the installer through emit, emitProgress, finishInstall and failInstall. A test that needs another starting
// point (not installed, not supported) stores it in sessionStorage under appTest:voiceSetup and reloads.
type VoiceEvent = Parameters<Parameters<typeof desktop.onVoiceEvent>[0]>[0];
type VoiceInstallProgress = Parameters<Parameters<typeof desktop.onVoiceInstallProgress>[0]>[0];
const voiceSetup = JSON.parse(sessionStorage.getItem("appTest:voiceSetup") ?? "{}") as { supported?: boolean; installed?: boolean };
const voiceListeners = new Set<(event: VoiceEvent) => void>();
const installListeners = new Set<(progress: VoiceInstallProgress) => void>();
let pendingInstall: { resolve: () => void; reject: (error: Error) => void } | null = null;
const voice = {
  supported: voiceSetup.supported ?? true,
  installed: voiceSetup.installed ?? true,
  directory: "C:\\Users\\athena\\.athena-fork\\voice",
  started: [] as string[],
  corrections: [] as Array<[string, string][]>,
  audioBytes: 0,
  audio: {} as Record<string, number>,
  finished: [] as string[],
  cancelled: [] as string[],
  submitted: [] as Array<{ id: string; text: string }>,
  log: [] as string[],
  installCalls: 0,
  attemptId: "",
  cancelInstallCalls: 0,
  // Settings › Dictation › Remove: how often it was asked, and a reason to refuse the next removals with.
  removeCalls: 0,
  failRemove: null as string | null,
  // A delay before the submit settles, and a reason to reject it with (as Electron reports a rejected call) or to
  // throw synchronously.
  submitDelayMs: 0,
  failSubmit: null as string | null,
  throwSubmit: null as string | null,
  emit(event: VoiceEvent) {
    for (const listener of voiceListeners) listener(event);
  },
  emitProgress(progress: VoiceInstallProgress) {
    for (const listener of installListeners) listener({ ...progress, attemptId: progress.attemptId ?? voice.attemptId });
  },
  finishInstall() {
    voice.installed = true;
    pendingInstall?.resolve();
    pendingInstall = null;
  },
  failInstall(message: string) {
    pendingInstall?.reject(new Error(`Error invoking remote method 'voice:install': Error: ${message}`));
    pendingInstall = null;
  },
};
const voiceStatus = () => ({
  supported: voice.supported,
  installed: voice.installed,
  bytes: voice.installed ? 3_860_000_000 : 0,
  downloadBytes: 3_643_998_598,
  directory: voice.directory,
});
desktop.voiceStatus = async () => voiceStatus();
desktop.voiceInstall = (attemptId) => {
  voice.attemptId = attemptId;
  voice.installCalls += 1;
  return new Promise((resolve, reject) => {
    pendingInstall = { resolve: () => resolve({ ...voiceStatus(), attemptId }), reject };
  });
};
desktop.voiceCancelInstall = async () => {
  voice.cancelInstallCalls += 1;
  voice.failInstall("The voice download was cancelled.");
};
desktop.voiceRemove = async () => {
  voice.removeCalls += 1;
  if (voice.failRemove) throw new Error(`Error invoking remote method 'voice:remove': Error: ${voice.failRemove}`);
  voice.installed = false;
  return voiceStatus();
};
desktop.onVoiceInstallProgress = (listener) => {
  installListeners.add(listener);
  return () => installListeners.delete(listener);
};
desktop.voiceStart = (session, corrections) => {
  voice.started.push(session);
  voice.corrections.push(corrections);
  voice.log.push(`start:${session}`);
};
desktop.voiceAudio = (session, pcm) => {
  voice.audioBytes += pcm.byteLength;
  voice.audio[session] = (voice.audio[session] ?? 0) + pcm.byteLength;
  if (voice.log[voice.log.length - 1] !== `audio:${session}`) voice.log.push(`audio:${session}`);
};
desktop.voiceFinish = (session) => {
  voice.finished.push(session);
  voice.log.push(`finish:${session}`);
};
desktop.voiceCancel = (session) => {
  voice.cancelled.push(session);
  voice.log.push(`cancel:${session}`);
};
desktop.onVoiceEvent = (listener) => {
  voiceListeners.add(listener);
  return () => voiceListeners.delete(listener);
};
desktop.submitDictation = (id, text) => {
  voice.submitted.push({ id, text });
  if (voice.throwSubmit) throw new Error(voice.throwSubmit);
  return (async () => {
    if (voice.submitDelayMs) await new Promise((resolve) => setTimeout(resolve, voice.submitDelayMs));
    if (voice.failSubmit) throw new Error(`Error invoking remote method 'embeddedTerminal:submitDictation': Error: ${voice.failSubmit}`);
  })();
};

// What the main process's IPC breadcrumb file (ipc-breadcrumb.json) would keep of each preference the renderer saves
// through preferences:set: the same summary the real handle() wrapper builds.
const preferenceBreadcrumbs: unknown[][] = [];
const savePreference = desktop.setPreference.bind(desktop);
desktop.setPreference = (key, value) => {
  preferenceBreadcrumbs.push(summarizeIpcArgs([key, value], isRedactedIpcChannel("preferences:set")));
  return savePreference(key, value);
};

(window as any).appTest = {
  voice,
  terminalIo,
  preferenceBreadcrumbs,
  paneIds: () => [...panes.keys()],
  // The pane's program printed this.
  emitOutput(id: string, data: string) {
    const stream = streamOf(id);
    stream.all += data;
    stream.sequence += 1;
    const payload = { id, epoch: "harness", fromSequence: stream.sequence, sequence: stream.sequence, data, reset: false };
    for (const listener of stream.listeners) listener(payload);
  },
  closeWorkspace(nativePath: string) {
    for (const listener of closeListeners) listener({ workspace: { nativePath, wslPath: null, displayPath: nativePath } });
  },
  orchestrator,
  emitBoard(view: View) { for (const listener of boardListeners) listener(view); },
  restore,
  // The main process changed a pane on its own (embedded-terminal:session).
  emitSession(id: string, changes: Partial<Session>) {
    const session = panes.get(id);
    if (!session) throw new Error(`No pane ${id}`);
    const updated = { ...session, ...changes };
    panes.set(id, updated);
    for (const listener of sessionListeners) listener(updated);
  },
};
const { App } = await import("../../src/App");
createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
