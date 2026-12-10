import React from "react";
import { createRoot } from "react-dom/client";
// The fonts of the Classic and Daylight themes, so screenshots look like the app.
import "@fontsource-variable/manrope/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "../../src/styles/tokens.css";
import "../../src/styles/themes.css";
import "../../src/styles.css";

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
type SavedPane = { id: string; kind: Session["kind"]; title: string; workspace: string };
type Unrestored = Awaited<ReturnType<typeof desktop.restoreEmbeddedTerminals>>["unrestored"];
const restore = {
  saved: [] as SavedPane[],
  missingFolders: [] as string[],
  // What the next restore reports instead of restoring anything (agents that did not start).
  failNext: null as Unrestored | null,
  calls: [] as string[],
  forgotten: [] as string[],
};
desktop.restoreEmbeddedTerminals = async (allowedWorkspaces = []) => {
  const workspace = allowedWorkspaces[0];
  restore.calls.push(workspace);
  if (restore.failNext) {
    const unrestored = restore.failNext;
    restore.failNext = null;
    return { sessions: [], unrestored, inProgress: false };
  }
  const mine = restore.saved.filter((pane) => pane.workspace === workspace);
  if (restore.missingFolders.includes(workspace)) {
    return {
      sessions: [],
      unrestored: mine.map((pane) => ({ ...pane, problem: "workspace-unavailable" as const, detail: null })),
      inProgress: false,
    };
  }
  restore.saved = restore.saved.filter((pane) => pane.workspace !== workspace);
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

(window as any).appTest = {
  terminalIo,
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
