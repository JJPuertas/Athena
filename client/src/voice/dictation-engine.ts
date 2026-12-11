import type { EmbeddedTerminalSession, VoiceComponentsStatus, VoiceEvent, VoiceInstallProgress } from "../electron";
import { CAPTURE_ERROR_TEXT, CaptureError, type CaptureHandle, type CaptureOptions } from "./capture.ts";
import {
  dictationReducer,
  initialDictationState,
  isListening,
  type DictationAction,
  type DictationState,
  type MuteReason,
  type PaneDictation,
} from "./dictation-state.ts";

// The part of the main process's API dictation uses (desktop.* in electron.ts). Injected, so the engine runs in
// node tests with a fake main process and a fake microphone.
export type VoiceHost = {
  voiceStatus(): Promise<VoiceComponentsStatus>;
  voiceInstall(attemptId: string): Promise<VoiceComponentsStatus & { attemptId: string }>;
  voiceCancelInstall(attemptId: string): Promise<void>;
  onVoiceInstallProgress(callback: (progress: VoiceInstallProgress) => void): () => void;
  voiceStart(session: string, corrections: [string, string][]): void;
  voiceAudio(session: string, pcm: ArrayBuffer): void;
  voiceFinish(session: string): void;
  voiceCancel(session: string): void;
  onVoiceEvent(callback: (event: VoiceEvent) => void): () => void;
  submitDictation(id: string, text: string): Promise<void>;
};

export type DictationEngineDeps = {
  host: VoiceHost;
  startCapture(options: CaptureOptions): Promise<CaptureHandle>;
  newSession?: () => string;
};

export type ComponentsView = Pick<VoiceComponentsStatus, "supported" | "installed" | "directory" | "downloadBytes">;
export type DictationSnapshot = { state: DictationState; components: ComponentsView };

type PaneSession = Pick<EmbeddedTerminalSession, "id" | "status">;
type LiveCapture = { abort: AbortController; handle: Promise<CaptureHandle | null> };
type DownloadEnd = { type: "download-finished" } | { type: "download-cancelled" } | { type: "download-failed"; message: string };

// The main process's own wording, reused when the renderer cannot reach it at all.
const START_FAILED = "Dictation could not start: the voice process did not launch.";
const FINISH_FAILED = "Dictation stopped: the voice process ended.";
const SEND_FAILED = "The text was not sent.";
const DOWNLOAD_FAILED = "The voice download failed.";

const holdsSession = (pane: PaneDictation) => isListening(pane) || pane.status === "finishing";

// A rejected IPC call arrives as "Error invoking remote method '<channel>': Error: <reason>"; only the reason is shown.
// The main process words these itself and never puts dictated text in them.
export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, "").replace(/^\w*Error:\s*/, "").trim();
}

// Allow for the Windows paste delay even on long prompts. IPC can outlive a view or stop
// responding. A timeout does not imply non-delivery: keep the draft, never retry automatically.
export function submitGuarded(host: Pick<VoiceHost, "submitDictation">, id: string, text: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const delivery = host.submitDictation(id, text);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Send not confirmed. Please check the terminal before retrying.")),
      60_000 + text.length * 4);
  });
  return Promise.race([delivery, timeout]).finally(() => clearTimeout(timer));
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
 * decided: a pane that stops empties its microphone and finishes before the next pane starts [C7]. A step that
 * fails puts its pane in error instead of leaving it waiting. Neither the dictated text nor the audio is logged or
 * stored anywhere but this object's memory.
 */
export class DictationEngine {
  deviceId: string | null = null;
  corrections: [string, string][] = [];
  private readonly host: VoiceHost;
  private readonly openMicrophone: DictationEngineDeps["startCapture"];
  private readonly nextSession: () => string;
  private state: DictationState = initialDictationState;
  private components: ComponentsView = { supported: false, installed: false, directory: "", downloadBytes: 0 };
  private snapshot: DictationSnapshot = { state: this.state, components: this.components };
  private readonly listeners = new Set<() => void>();
  private readonly pending: DictationAction[] = [];
  private dispatching = false;
  // Which pane and which start of it each voice session belongs to, so worker events reach the right pane.
  private readonly owners = new Map<string, { paneId: string; generation: number }>();
  private readonly captures = new Map<string, LiveCapture>();
  private readonly levels = new Map<string, Set<(level: number) => void>>();
  private queue: Promise<void> = Promise.resolve();
  private readonly downloadingPanes = new Set<string>();
  private install: string | null = null;
  private pendingStart: string | null = null;
  private click = 0;
  private readonly closing = new Set<string>();
  // Set while the provider is unmounted: queued steps do nothing then.
  private disposed = false;

  constructor(deps: DictationEngineDeps) {
    this.host = deps.host;
    this.openMicrophone = deps.startCapture;
    this.nextSession = deps.newSession ?? newVoiceSession;
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getSnapshot = () => this.snapshot;

  /**
   * Listens to the main process. The returned function stops listening, closes any microphone still open, cancels
   * every session still held (listening or finishing) and lets nothing queued run afterwards.
   */
  readonly connect = () => {
    this.disposed = false;
    const offEvent = this.host.onVoiceEvent(this.handleVoiceEvent);
    const offProgress = this.host.onVoiceInstallProgress(this.handleInstallProgress);
    void this.refreshComponents();
    return () => {
      this.disposed = true;
      this.pendingStart = null;
      offEvent();
      offProgress();
      for (const live of this.captures.values()) {
        live.abort.abort();
        void live.handle.then((handle) => handle?.stop()).catch(() => undefined);
      }
      for (const session of new Set([...this.captures.keys(), ...this.owners.keys(), ...this.closing])) this.tell(() => this.host.voiceCancel(session));
      this.closing.clear();
      this.captures.clear();
      this.owners.clear();
    };
  };

  /** Panes that left the main process's list were closed for good: their dictation is cancelled. */
  readonly syncSessions = (sessions: Array<Pick<EmbeddedTerminalSession, "id">>) => {
    const live = new Set(sessions.map((session) => session.id));
    if (this.pendingStart && !live.has(this.pendingStart)) this.pendingStart = null;
    for (const paneId of Object.keys(this.state.panes)) {
      if (!live.has(paneId)) this.dispatch({ type: "pane-removed", paneId });
    }
  };

  readonly toggle = async (session: PaneSession): Promise<void> => {
    if (session.status !== "running") return;
    const paneId = session.id;
    const pane = this.state.panes[paneId];
    let installed = this.components.installed;
    const wouldStart = !pane || pane.status === "muted" || pane.status === "error";
    // A first start asks the main process again: the components may have been installed since the window opened.
    const request = ++this.click;
    this.pendingStart = null;
    if (wouldStart && !installed && !pane?.sending && !pane?.pendingSend) {
      this.pendingStart = paneId;
      installed = (await this.refreshComponents())?.installed ?? false;
      if (request !== this.click || this.pendingStart !== paneId || this.disposed) return;
      this.pendingStart = null;
    }
    this.dispatch({ type: "toggle-requested", paneId, installed, now: Date.now(), session: this.nextSession() });
  };

  readonly mute = (paneId: string, reason: MuteReason) => {
    if (this.pendingStart === paneId) this.pendingStart = null;
    const pane = this.state.panes[paneId];
    if (pane && isListening(pane)) this.dispatch({ type: "mute-requested", paneId, reason, generation: pane.generation });
  };

  readonly muteAll = (reason: MuteReason) => {
    this.pendingStart = null;
    for (const paneId of Object.keys(this.state.panes)) this.mute(paneId, reason);
  };

  /** The components as the main process reported them elsewhere (Settings, after a removal): the next start uses them. */
  readonly adoptComponents = (status: VoiceComponentsStatus) => this.setComponents(status);

  readonly send = (session: Pick<EmbeddedTerminalSession, "id">) => this.dispatch({ type: "send-requested", paneId: session.id });
  readonly setDraft = (paneId: string, draft: string) => this.dispatch({ type: "draft-edited", paneId, draft });
  readonly hideTray = (paneId: string) => this.dispatch({ type: "hide-tray", paneId });
  readonly clear = (paneId: string) => this.dispatch({ type: "clear", paneId });

  readonly confirmDownload = (paneId: string) => {
    if (this.state.panes[paneId]?.status !== "confirm-download") return;
    const attemptId = this.install ?? newVoiceSession();
    this.dispatch({ type: "download-confirmed", paneId, attemptId });
    this.downloadingPanes.add(paneId);
    if (this.install) return;
    if (this.components.installed) {
      this.endDownloads(attemptId, { type: "download-finished" });
      return;
    }
    this.install = attemptId;
    void Promise.resolve().then(() => this.host.voiceInstall(attemptId)).then(
      (status) => {
        if (this.install !== attemptId || status.attemptId !== attemptId) return;
        this.install = null;
        this.setComponents(status);
        this.endDownloads(attemptId, status.installed ? { type: "download-finished" } : { type: "download-failed", message: DOWNLOAD_FAILED });
      },
      (error: unknown) => {
        if (this.install !== attemptId) return;
        this.install = null;
        this.endDownloads(attemptId, { type: "download-failed", message: errorText(error) || DOWNLOAD_FAILED });
      },
    );
  };

  readonly cancelDownload = (paneId?: string) => {
    const panes = paneId ? [paneId] : Object.keys(this.state.panes);
    for (const id of panes) {
      if (this.state.panes[id]?.status === "confirm-download") this.dispatch({ type: "download-cancelled", paneId: id });
    }
    if (paneId && !this.downloadingPanes.has(paneId)) return;
    const attemptId = this.install;
    if (!attemptId) return;
    this.install = null;
    this.endDownloads(attemptId, { type: "download-cancelled" });
    void Promise.resolve().then(() => this.host.voiceCancelInstall(attemptId)).catch(() => undefined);
  };

  // Outside React state: the meter redraws on its own and nothing else re-renders [C12].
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
      const status = await this.host.voiceStatus();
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
      if (was?.session && isListening(was) && !(sameSession && isListening(now))) {
        // Leaving listening for any reason closes the microphone. Only a pane that is finishing still wants its
        // last words; an error, a closed pane or a stopped worker has nothing more to say.
        this.stopSession(was.session, sameSession && now!.status === "finishing" ? "finish" : "cancel");
      } else if (was?.session && was.status === "finishing" && !now) {
        this.stopSession(was.session, "cancel");
      }
      if (now?.session && isListening(now) && !(was && was.session === now.session && isListening(was))) {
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

  // One step at a time, in order. Each step handles its own failures; after unmount none runs.
  private enqueue(step: () => void | Promise<void>): void {
    this.queue = this.queue.then(() => (this.disposed ? undefined : step())).catch(() => undefined);
  }

  // A call to the main process that may throw (a closed channel): true when it went out.
  private tell(call: () => void): boolean {
    try {
      call();
      return true;
    } catch {
      return false;
    }
  }

  // The pane still waits on this session: the step that failed puts it in error instead.
  private failSession(session: string, message: string): void {
    const owner = this.owners.get(session);
    this.owners.delete(session);
    const pane = owner ? this.state.panes[owner.paneId] : undefined;
    if (!owner || !pane || pane.session !== session || !holdsSession(pane)) return;
    this.dispatch({ type: "error", paneId: owner.paneId, message, session, generation: owner.generation });
  }

  private startSession(paneId: string, session: string, generation: number): void {
    this.owners.set(session, { paneId, generation });
    const corrections = this.corrections;
    const deviceId = this.deviceId;
    this.enqueue(() => {
      if (!this.tell(() => this.host.voiceStart(session, corrections))) {
        this.failSession(session, START_FAILED);
        return;
      }
      // Stopped while this start waited its turn: the worker still sees start then finish, but no microphone opens.
      const pane = this.state.panes[paneId];
      if (pane?.session === session && isListening(pane)) this.openCapture(paneId, session, generation, deviceId);
    });
  }

  private openCapture(paneId: string, session: string, generation: number, deviceId: string | null): void {
    const abort = new AbortController();
    const fail = (error: unknown) => {
      // Our own stop while the device was still opening is not a failure.
      if (!abort.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) {
        const message = error instanceof CaptureError ? error.message : CAPTURE_ERROR_TEXT.failed;
        this.dispatch({ type: "error", paneId, message, generation });
      }
      return null;
    };
    let opening: Promise<CaptureHandle>;
    try {
      opening = this.openMicrophone({
        deviceId,
        signal: abort.signal,
        onPcm: (chunk) => { this.tell(() => this.host.voiceAudio(session, chunk.buffer)); },
        onLevel: (level) => {
          for (const cb of this.levels.get(paneId) ?? []) cb(level);
        },
        onEnded: () => this.dispatch({ type: "capture-ended", paneId, generation }),
      });
    } catch (error) {
      opening = Promise.reject(error);
    }
    // Registered before a failure can be reported, so the stop that follows the error finds it.
    this.captures.set(session, { abort, handle: opening.catch(fail) });
  }

  // The microphone is emptied into the session (its last block is sent) before the session finishes or is dropped,
  // whether or not the capture stops cleanly. The capture is looked up when the stop runs, not when it is decided:
  // its start may still be waiting in the queue.
  private stopSession(session: string, ending: "finish" | "cancel"): void {
    if (ending === "cancel") this.owners.delete(session);
    this.closing.add(session);
    this.enqueue(async () => {
      const live = this.captures.get(session);
      this.captures.delete(session);
      try {
        if (live) {
          live.abort.abort();
          const handle = await live.handle;
          await handle?.stop();
        }
      } catch {
        // The device failed while closing: the session still ends below.
      } finally {
        this.closing.delete(session);
        if (!this.disposed) {
          if (ending === "cancel") this.tell(() => this.host.voiceCancel(session));
          else if (!this.tell(() => this.host.voiceFinish(session))) this.failSession(session, FINISH_FAILED);
        }
      }
    });
  }

  // A send always ends in sent or send-failed, whatever the call does, so the pane is never left locked.
  private submit(paneId: string, draft: string): void {
    void (async () => {
      let outcome: DictationAction = { type: "send-failed", paneId, message: SEND_FAILED };
      try {
        await submitGuarded(this.host, paneId, draft.trim());
        outcome = { type: "sent", paneId };
      } catch (error) {
        outcome = { type: "send-failed", paneId, message: errorText(error) || SEND_FAILED };
      } finally {
        this.dispatch(outcome);
      }
    })();
  }

  private endDownloads(attemptId: string, result: DownloadEnd): void {
    const panes = [...this.downloadingPanes];
    this.downloadingPanes.clear();
    for (const paneId of panes) this.dispatch({ ...result, paneId, attemptId });
    if (result.type === "download-finished") {
      // Another pane still asking needs no download any more: it is ready as well.
      for (const [paneId, pane] of Object.entries(this.state.panes)) {
        if (pane.status !== "confirm-download") continue;
        this.dispatch({ type: "download-confirmed", paneId, attemptId });
        this.dispatch({ type: "download-finished", paneId, attemptId });
      }
    }
  }

  private readonly handleInstallProgress = (progress: VoiceInstallProgress) => {
    for (const paneId of this.downloadingPanes) {
      this.dispatch({ type: "download-progress", paneId, attemptId: progress.attemptId, done: progress.done, total: progress.total });
    }
  };

  private readonly handleVoiceEvent = (event: VoiceEvent) => {
    if (event.event === "status") {
      this.dispatch({ type: "worker-status", state: event.state, device: event.device });
      if (event.state === "stopped") {
        // Every session the process held is gone with it; panes that were in one are now in error [Ruling 46].
        for (const [session, owner] of this.owners) {
          const pane = this.state.panes[owner.paneId];
          if (!pane || pane.session !== session || !holdsSession(pane)) this.owners.delete(session);
        }
      }
      return;
    }
    if (event.event === "error" && event.session === null) {
      // The process failed before it took a session (it did not launch): every pane waiting on it says why.
      for (const [paneId, pane] of Object.entries(this.state.panes)) {
        if (holdsSession(pane)) this.dispatch({ type: "error", paneId, message: event.message, generation: pane.generation });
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
