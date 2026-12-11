import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { desktop, type EmbeddedTerminalSession, type VoiceComponentsStatus, type VoiceEvent, type VoiceInstallProgress } from "../electron";
import { CAPTURE_ERROR_TEXT, CaptureError, startCapture, type CaptureHandle } from "./capture";
import {
  dictationReducer,
  initialDictationState,
  type DictationAction,
  type DictationState,
  type DictationStatus,
  type MuteReason,
} from "./dictation-state";

export type DictationApi = {
  state: DictationState;
  supported: boolean;
  installed: boolean;
  directory: string;
  downloadBytes: number;
  toggle(session: EmbeddedTerminalSession): Promise<void>;
  mute(paneId: string, reason: MuteReason): void;
  muteAll(reason: MuteReason): void;
  send(session: EmbeddedTerminalSession): void;
  setDraft(paneId: string, draft: string): void;
  hideTray(paneId: string): void;
  clear(paneId: string): void;
  confirmDownload(paneId: string): void;
  // With a pane, only that pane's question goes; a download under way is stopped for every pane following it.
  cancelDownload(paneId?: string): void;
  // Outside React state: the meter redraws on its own and nothing else re-renders [C12].
  subscribeLevel(paneId: string, cb: (level: number) => void): () => void;
};

type ComponentsView = Pick<VoiceComponentsStatus, "supported" | "installed" | "directory" | "downloadBytes">;
type Snapshot = { state: DictationState; components: ComponentsView };
type LiveCapture = { abort: AbortController; handle: Promise<CaptureHandle | null> };

const isListening = (status: DictationStatus) => status === "loading" || status === "listening";
const holdsSession = (status: DictationStatus) => isListening(status) || status === "finishing";

// A rejected IPC call arrives as "Error invoking remote method '<channel>': Error: <reason>"; only the reason is shown.
// The main process words these itself and never puts dictated text in them.
function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, "").replace(/^\w*Error:\s*/, "").trim();
}

let sessionCounter = 0;
function newVoiceSession(): string {
  sessionCounter += 1;
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2);
  return `dictation-${sessionCounter}-${random}`;
}

/**
 * Owns dictation for the whole window: the reducer's state, the microphone capture, the voice process's sessions
 * and the download. Every voice command goes through one queue, so the process sees them in the order they were
 * decided: a pane that stops empties its microphone and finishes before the next pane starts [C7]. Neither the
 * dictated text nor the audio is logged or stored anywhere but this object's memory.
 */
class DictationEngine {
  deviceId: string | null = null;
  corrections: [string, string][] = [];
  private state: DictationState = initialDictationState;
  private components: ComponentsView = { supported: false, installed: false, directory: "", downloadBytes: 0 };
  private snapshot: Snapshot = { state: this.state, components: this.components };
  private readonly listeners = new Set<() => void>();
  private readonly pending: DictationAction[] = [];
  private dispatching = false;
  // Which pane and which start of it each voice session belongs to, so worker events reach the right pane.
  private readonly owners = new Map<string, { paneId: string; generation: number }>();
  private readonly captures = new Map<string, LiveCapture>();
  private readonly levels = new Map<string, Set<(level: number) => void>>();
  private queue: Promise<void> = Promise.resolve();
  private readonly downloadingPanes = new Set<string>();
  private install: { cancelled: boolean } | null = null;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getSnapshot = () => this.snapshot;

  /** Listens to the main process. The returned function stops listening and closes any microphone still open. */
  readonly connect = () => {
    const offEvent = desktop.onVoiceEvent(this.handleVoiceEvent);
    const offProgress = desktop.onVoiceInstallProgress(this.handleInstallProgress);
    void this.refreshComponents();
    return () => {
      offEvent();
      offProgress();
      for (const [session, live] of this.captures) {
        live.abort.abort();
        void live.handle.then((handle) => handle?.stop()).catch(() => undefined);
        desktop.voiceCancel(session);
      }
      this.captures.clear();
    };
  };

  /** Panes that left the main process's list were closed for good: their dictation is cancelled. */
  readonly syncSessions = (sessions: EmbeddedTerminalSession[]) => {
    const live = new Set(sessions.map((session) => session.id));
    for (const paneId of Object.keys(this.state.panes)) {
      if (!live.has(paneId)) this.dispatch({ type: "pane-removed", paneId });
    }
  };

  readonly toggle = async (session: EmbeddedTerminalSession): Promise<void> => {
    if (session.status !== "running") return;
    const paneId = session.id;
    const pane = this.state.panes[paneId];
    let installed = this.components.installed;
    const wouldStart = !pane || pane.status === "muted" || pane.status === "error";
    // A first start asks the main process again: the components may have been installed since the window opened.
    if (wouldStart && !installed && !pane?.sending && !pane?.pendingSend) installed = (await this.refreshComponents())?.installed ?? false;
    this.dispatch({ type: "toggle-requested", paneId, installed, now: Date.now(), session: newVoiceSession() });
  };

  readonly mute = (paneId: string, reason: MuteReason) => {
    const pane = this.state.panes[paneId];
    if (pane && isListening(pane.status)) this.dispatch({ type: "mute-requested", paneId, reason, generation: pane.generation });
  };

  readonly muteAll = (reason: MuteReason) => {
    for (const paneId of Object.keys(this.state.panes)) this.mute(paneId, reason);
  };

  readonly send = (session: EmbeddedTerminalSession) => this.dispatch({ type: "send-requested", paneId: session.id });
  readonly setDraft = (paneId: string, draft: string) => this.dispatch({ type: "draft-edited", paneId, draft });
  readonly hideTray = (paneId: string) => this.dispatch({ type: "hide-tray", paneId });
  readonly clear = (paneId: string) => this.dispatch({ type: "clear", paneId });

  readonly confirmDownload = (paneId: string) => {
    if (this.state.panes[paneId]?.status !== "confirm-download") return;
    this.dispatch({ type: "download-confirmed", paneId });
    this.downloadingPanes.add(paneId);
    if (this.components.installed) {
      this.endDownloads({ type: "download-finished" });
      return;
    }
    if (this.install) return; // already under way: this pane follows its progress
    const install = { cancelled: false };
    this.install = install;
    void Promise.resolve().then(() => desktop.voiceInstall()).then(
      (status) => {
        this.install = null;
        this.setComponents(status);
        if (status.installed) this.endDownloads({ type: "download-finished" });
        else this.endDownloads({ type: "download-failed", message: "The voice download failed." });
      },
      (error: unknown) => {
        this.install = null;
        if (install.cancelled) this.endDownloads({ type: "download-cancelled" });
        else this.endDownloads({ type: "download-failed", message: errorText(error) || "The voice download failed." });
        void this.refreshComponents();
      },
    );
  };

  readonly cancelDownload = (paneId?: string) => {
    const panes = paneId ? [paneId] : Object.keys(this.state.panes);
    for (const id of panes) {
      if (this.state.panes[id]?.status === "confirm-download") this.dispatch({ type: "download-cancelled", paneId: id });
    }
    if (paneId && !this.downloadingPanes.has(paneId)) return;
    if (this.install) {
      this.install.cancelled = true;
      void desktop.voiceCancelInstall().catch(() => undefined);
    } else {
      this.endDownloads({ type: "download-cancelled" });
    }
  };

  readonly subscribeLevel = (paneId: string, cb: (level: number) => void) => {
    let set = this.levels.get(paneId);
    if (!set) {
      set = new Set();
      this.levels.set(paneId, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (set.size === 0 && this.levels.get(paneId) === set) this.levels.delete(paneId);
    };
  };

  private dispatch(action: DictationAction): void {
    this.pending.push(action);
    if (this.dispatching) return; // a reaction inside reconcile: applied right after, in the same tick
    this.dispatching = true;
    let changed = false;
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift() as DictationAction;
        const before = this.state;
        const after = dictationReducer(before, next);
        if (after === before) continue;
        this.state = after;
        changed = true;
        this.reconcile(before, after);
      }
    } finally {
      this.dispatching = false;
    }
    if (changed) this.publish();
  }

  private publish(): void {
    this.snapshot = { state: this.state, components: this.components };
    for (const listener of this.listeners) listener();
  }

  private setComponents(status: VoiceComponentsStatus): void {
    const { supported, installed, directory, downloadBytes } = status;
    const current = this.components;
    if (current.supported === supported && current.installed === installed && current.directory === directory
      && current.downloadBytes === downloadBytes) return;
    this.components = { supported, installed, directory, downloadBytes };
    this.publish();
  }

  private async refreshComponents(): Promise<VoiceComponentsStatus | null> {
    try {
      const status = await desktop.voiceStatus();
      this.setComponents(status);
      return status;
    } catch {
      return null;
    }
  }

  // The side effects of one state change. Panes that stop are handled before panes that start, so the queue sends
  // A's finish before B's start.
  private reconcile(before: DictationState, after: DictationState): void {
    const starts: Array<{ paneId: string; session: string; generation: number }> = [];
    for (const paneId of new Set([...Object.keys(before.panes), ...Object.keys(after.panes)])) {
      const was = before.panes[paneId];
      const now = after.panes[paneId];
      const sameSession = Boolean(was && now && was.session === now.session);
      if (was?.session && isListening(was.status) && !(sameSession && isListening(now!.status))) {
        // Leaving listening for any reason closes the microphone. Only a pane that is finishing still wants its
        // last words; an error, a closed pane or a stopped worker has nothing more to say.
        this.stopSession(was.session, sameSession && now!.status === "finishing" ? "finish" : "cancel");
      } else if (was?.session && was.status === "finishing" && !now) {
        this.stopSession(was.session, "cancel");
      }
      if (now?.session && isListening(now.status) && !(was && was.session === now.session && isListening(was.status))) {
        starts.push({ paneId, session: now.session, generation: now.generation });
      }
      if (now?.pendingSend && !now.sending && !was?.pendingSend) {
        // Taken in the same tick it appears [Ruling 44]: send-started is the very next action applied.
        this.pending.unshift({ type: "send-started", paneId });
        this.submit(paneId, now.draft);
      }
    }
    for (const start of starts) this.startSession(start.paneId, start.session, start.generation);
  }

  private enqueue(operation: () => void | Promise<void>): void {
    this.queue = this.queue.then(operation).catch(() => undefined);
  }

  private startSession(paneId: string, session: string, generation: number): void {
    this.owners.set(session, { paneId, generation });
    const corrections = this.corrections;
    const deviceId = this.deviceId;
    this.enqueue(() => {
      desktop.voiceStart(session, corrections);
      // Stopped while this start waited its turn: the worker still sees start then finish, but no microphone opens.
      const pane = this.state.panes[paneId];
      if (pane?.session === session && isListening(pane.status)) this.openCapture(paneId, session, generation, deviceId);
    });
  }

  private openCapture(paneId: string, session: string, generation: number, deviceId: string | null): void {
    const abort = new AbortController();
    const handle = startCapture({
      deviceId,
      signal: abort.signal,
      onPcm: (chunk) => desktop.voiceAudio(session, chunk.buffer),
      onLevel: (level) => {
        for (const cb of this.levels.get(paneId) ?? []) cb(level);
      },
      onEnded: () => this.dispatch({ type: "capture-ended", paneId, generation }),
    }).catch((error: unknown) => {
      // Our own stop while the device was still opening is not a failure.
      if (!abort.signal.aborted) {
        const message = error instanceof CaptureError ? error.message : CAPTURE_ERROR_TEXT.failed;
        this.dispatch({ type: "error", paneId, message, generation });
      }
      return null;
    });
    this.captures.set(session, { abort, handle });
  }

  // The microphone is emptied into the session (its last block is sent) before the session finishes or is dropped.
  // The capture is looked up when the stop runs, not when it is decided: its start may still be waiting in the queue.
  private stopSession(session: string, ending: "finish" | "cancel"): void {
    if (ending === "cancel") this.owners.delete(session);
    this.enqueue(async () => {
      const live = this.captures.get(session);
      this.captures.delete(session);
      if (live) {
        live.abort.abort();
        const handle = await live.handle;
        await handle?.stop();
      }
      if (ending === "finish") desktop.voiceFinish(session);
      else desktop.voiceCancel(session);
    });
  }

  // A send always ends in sent or send-failed, whatever the call does, so the pane is never left locked.
  private submit(paneId: string, draft: string): void {
    void (async () => {
      let outcome: DictationAction = { type: "send-failed", paneId, message: "The text was not sent." };
      try {
        await desktop.submitDictation(paneId, draft.trim());
        outcome = { type: "sent", paneId };
      } catch (error) {
        outcome = { type: "send-failed", paneId, message: errorText(error) || "The text was not sent." };
      } finally {
        this.dispatch(outcome);
      }
    })();
  }

  private endDownloads(result: { type: "download-finished" } | { type: "download-cancelled" } | { type: "download-failed"; message: string }): void {
    const panes = [...this.downloadingPanes];
    this.downloadingPanes.clear();
    for (const paneId of panes) this.dispatch({ ...result, paneId });
    if (result.type === "download-finished") {
      // Another pane still asking can stop asking: there is nothing left to download.
      for (const [paneId, pane] of Object.entries(this.state.panes)) {
        if (pane.status === "confirm-download") this.dispatch({ type: "download-cancelled", paneId });
      }
    }
  }

  private readonly handleInstallProgress = (progress: VoiceInstallProgress) => {
    for (const paneId of this.downloadingPanes) {
      this.dispatch({ type: "download-progress", paneId, done: progress.done, total: progress.total });
    }
  };

  private readonly handleVoiceEvent = (event: VoiceEvent) => {
    if (event.event === "status") {
      this.dispatch({ type: "worker-status", state: event.state, device: event.device });
      if (event.state === "stopped") {
        // Every session the process held is gone with it; panes that were in one are now in error [Ruling 46].
        for (const [session, owner] of this.owners) {
          const pane = this.state.panes[owner.paneId];
          if (!pane || pane.session !== session || !holdsSession(pane.status)) this.owners.delete(session);
        }
      }
      return;
    }
    if (event.event === "error" && event.session === null) {
      // The process failed before it took a session (it did not launch): every pane waiting on it says why.
      for (const [paneId, pane] of Object.entries(this.state.panes)) {
        if (holdsSession(pane.status)) this.dispatch({ type: "error", paneId, message: event.message, generation: pane.generation });
      }
      return;
    }
    const owner = this.owners.get(event.session as string);
    if (!owner) return;
    const { paneId, generation } = owner;
    const session = event.session as string;
    switch (event.event) {
      case "provisional":
      case "final":
        this.dispatch({ type: event.event, paneId, text: event.text, session, generation });
        break;
      case "finished":
        this.owners.delete(session);
        this.dispatch({ type: "finished", paneId, session, generation });
        break;
      case "error":
        this.owners.delete(session);
        this.dispatch({ type: "error", paneId, message: event.message, session, generation });
        break;
    }
  };
}

const noop = () => undefined;
// Without a provider (the room rendered on its own) there is no dictation: no mic, and every call does nothing.
const inert: DictationApi = {
  state: initialDictationState,
  supported: false,
  installed: false,
  directory: "",
  downloadBytes: 0,
  toggle: async () => undefined,
  mute: noop,
  muteAll: noop,
  send: noop,
  setDraft: noop,
  hideTray: noop,
  clear: noop,
  confirmDownload: noop,
  cancelDownload: noop,
  subscribeLevel: () => noop,
};

const DictationContext = createContext<DictationApi>(inert);

export function useDictation(): DictationApi {
  return useContext(DictationContext);
}

// Above the rooms, so a pane's draft outlives a room switch, and fed every pane of every workspace [C13].
export function DictationProvider({ children, deviceId, corrections, sessions }: {
  children: ReactNode;
  deviceId: string | null;
  corrections: [string, string][];
  sessions: EmbeddedTerminalSession[];
}): React.JSX.Element {
  const [engine] = useState(() => new DictationEngine());
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot);

  useEffect(() => {
    engine.deviceId = deviceId;
    engine.corrections = corrections;
  }, [engine, deviceId, corrections]);
  useEffect(() => engine.connect(), [engine]);
  useEffect(() => engine.syncSessions(sessions), [engine, sessions]);

  const api = useMemo<DictationApi>(() => ({
    state: snapshot.state,
    ...snapshot.components,
    toggle: engine.toggle,
    mute: engine.mute,
    muteAll: engine.muteAll,
    send: engine.send,
    setDraft: engine.setDraft,
    hideTray: engine.hideTray,
    clear: engine.clear,
    confirmDownload: engine.confirmDownload,
    cancelDownload: engine.cancelDownload,
    subscribeLevel: engine.subscribeLevel,
  }), [engine, snapshot]);

  return <DictationContext.Provider value={api}>{children}</DictationContext.Provider>;
}
