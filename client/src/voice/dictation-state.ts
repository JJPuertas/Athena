import { CAPTURE_ERROR_TEXT } from "./capture.ts";

export type DictationStatus = "muted" | "confirm-download" | "downloading" | "loading" | "listening" | "finishing" | "error";
export type MuteReason = "user" | "hidden" | "workspace" | "room" | "exited" | "closed" | "other-pane" | "capture-ended";

// containsDictation belongs to the terminal-mode tray only; the chat composer keeps its own flag next to its draft.
export type PaneDictation = {
  status: DictationStatus;
  generation: number;
  session: string | null;
  draft: string;
  provisional: string;
  trayOpen: boolean;
  error: string | null;
  startedAt: number | null;
  sendAfterFinish: boolean;
  pendingSend: boolean;
  sending: boolean;
  cpuMode: boolean;
  containsDictation: boolean;
  attemptId: string | null;
  download: { done: number; total: number } | null;
  // The download just finished: the tray says the voice is ready until the next mic click (Ruling 47).
  voiceReady: boolean;
};

export type DictationState = {
  panes: Record<string, PaneDictation>;
  listeningPaneId: string | null;
  workerReady: boolean;
  workerDevice: string | null;
};

// Actions that come from something that outlives a click (the worker, the capture) can carry the generation or the
// session they belong to. A stale one is ignored, so a late event from a stopped session never touches a newer one.
type Guard = { generation?: number; session?: string | null };
type Late = { generation: number };

export type DictationAction =
  | { type: "toggle-requested"; paneId: string; installed: boolean; now: number; session: string }
  // reason only says who muted; "capture-ended" takes the capture-ended branch, every other reason just finishes the pane.
  | { type: "mute-requested"; paneId: string; reason: MuteReason } & Guard
  | { type: "capture-ended"; paneId: string } & Guard & Late
  | { type: "error"; paneId: string; message: string } & Guard & Late
  | { type: "provisional"; paneId: string; text: string; session: string } & Guard
  | { type: "final"; paneId: string; text: string; session: string } & Guard
  | { type: "finished"; paneId: string; session: string } & Guard
  | { type: "send-requested"; paneId: string }
  | { type: "send-started"; paneId: string }
  | { type: "sent"; paneId: string }
  | { type: "send-failed"; paneId: string; message: string }
  | { type: "download-confirmed"; attemptId: string; paneId: string }
  | { type: "download-progress"; attemptId: string; paneId: string; done: number; total: number }
  | { type: "download-finished"; attemptId: string; paneId: string }
  | { type: "download-failed"; attemptId: string; paneId: string; message: string }
  | { type: "download-cancelled"; attemptId?: string; paneId: string }
  | { type: "worker-status"; state: "loading" | "ready" | "stopped"; device?: string }
  | { type: "draft-edited"; paneId: string; draft: string }
  | { type: "hide-tray"; paneId: string }
  | { type: "clear"; paneId: string }
  | { type: "pane-removed"; paneId: string };

export const initialDictationState: DictationState = { panes: {}, listeningPaneId: null, workerReady: false, workerDevice: null };

const newPane = (): PaneDictation => ({
  status: "muted", generation: 0, session: null, draft: "", provisional: "", trayOpen: false, error: null, startedAt: null,
  sendAfterFinish: false, pendingSend: false, sending: false, cpuMode: false, containsDictation: false, download: null, attemptId: null,
  voiceReady: false,
});

export function appendDictated(draft: string, text: string): string {
  const addition = text.trim();
  if (!addition) return draft;
  if (!draft) return addition;
  return /\s$/.test(draft) ? draft + addition : `${draft} ${addition}`;
}

const isActive = (status: DictationStatus) => status === "loading" || status === "listening";

/** The microphone is open for this pane: it is loading the model or listening. */
export function isListening(pane: Pick<PaneDictation, "status"> | undefined): boolean {
  return pane !== undefined && isActive(pane.status);
}

function stale(pane: PaneDictation, action: Guard): boolean {
  if (action.generation !== undefined && action.generation !== pane.generation) return true;
  if (action.session != null && action.session !== pane.session) return true;
  return false;
}

function withPane(state: DictationState, paneId: string, pane: PaneDictation, listeningPaneId = state.listeningPaneId): DictationState {
  return { ...state, panes: { ...state.panes, [paneId]: pane }, listeningPaneId };
}

// The microphone no longer belongs to this pane.
const released = (state: DictationState, paneId: string) => (state.listeningPaneId === paneId ? null : state.listeningPaneId);

// A waiting pane gives up: dictated text it still held is kept, and nothing is left armed.
function failPane(pane: PaneDictation, message: string): PaneDictation {
  return {
    ...pane,
    status: "error",
    error: message,
    draft: appendDictated(pane.draft, pane.provisional),
    provisional: "",
    containsDictation: pane.containsDictation || pane.provisional.trim() !== "",
    sendAfterFinish: false,
    pendingSend: false,
  };
}

// The pane stops listening: the microphone closes, but the worker still has audio to finish.
function finish(state: DictationState, paneId: string, patch: Partial<PaneDictation> = {}): DictationState {
  const pane = state.panes[paneId];
  return withPane(state, paneId, { ...pane, status: "finishing", ...patch }, released(state, paneId));
}

function start(state: DictationState, paneId: string, now: number, session: string): DictationState {
  let next = state;
  const other = state.listeningPaneId;
  if (other && other !== paneId && state.panes[other] && isActive(state.panes[other].status)) {
    next = finish(next, other); // MuteReason "other-pane"
  }
  const pane = next.panes[paneId] ?? newPane();
  return withPane(next, paneId, {
    ...pane,
    status: state.workerReady ? "listening" : "loading",
    cpuMode: state.workerDevice === "cpu",
    generation: pane.generation + 1,
    session,
    provisional: "",
    trayOpen: true,
    error: null,
    startedAt: now,
    sendAfterFinish: false,
    pendingSend: false,
    download: null,
    voiceReady: false,
  }, paneId);
}

export function dictationReducer(state: DictationState, action: DictationAction): DictationState {
  if (action.type === "worker-status") {
    if (action.state === "stopped") {
      const panes: Record<string, PaneDictation> = {};
      let listeningPaneId = state.listeningPaneId;
      for (const [id, pane] of Object.entries(state.panes)) {
        if (pane.status === "loading" || pane.status === "listening" || pane.status === "finishing") {
          panes[id] = { ...failPane(pane, "Dictation stopped: the voice process ended."), cpuMode: false };
          if (listeningPaneId === id) listeningPaneId = null;
        } else panes[id] = pane.cpuMode ? { ...pane, cpuMode: false } : pane;
      }
      return { ...state, workerReady: false, workerDevice: null, panes, listeningPaneId };
    }
    if (action.state === "loading") return state;
    const cpuMode = action.device === "cpu";
    const panes: Record<string, PaneDictation> = {};
    for (const [id, pane] of Object.entries(state.panes)) {
      panes[id] = { ...pane, cpuMode, status: pane.status === "loading" ? "listening" : pane.status };
    }
    return { ...state, workerReady: true, workerDevice: action.device ?? null, panes };
  }

  if (action.type === "toggle-requested") {
    const pane = state.panes[action.paneId];
    const status = pane?.status ?? "muted";
    if (pane && (pane.sending || pane.pendingSend)) return state;
    if (status === "muted" || status === "error") {
      if (!action.installed) {
        return withPane(state, action.paneId, { ...(pane ?? newPane()), status: "confirm-download", trayOpen: true, error: null, voiceReady: false });
      }
      return start(state, action.paneId, action.now, action.session);
    }
    if (isActive(status)) return finish(state, action.paneId);
    return state;
  }

  if ("paneId" in action && action.type !== "download-confirmed" && "attemptId" in action
    && state.panes[action.paneId]?.attemptId !== action.attemptId) return state;

  if (action.type === "download-finished") {
    const pane = state.panes[action.paneId];
    if (!pane || pane.status !== "downloading" || pane.sending || pane.pendingSend) return state;
    // The user clicks the mic to start; a download never opens the microphone by itself. The tray says so.
    return withPane(state, action.paneId, { ...pane, status: "muted", attemptId: null, download: null, voiceReady: true });
  }

  const pane = state.panes[action.paneId];
  if (!pane) return state;
  if ("generation" in action || "session" in action) {
    if (stale(pane, action)) return state;
  }

  switch (action.type) {
    case "mute-requested":
      if (!isActive(pane.status)) return state;
      return finish(state, action.paneId, action.reason === "capture-ended" ? { error: CAPTURE_ERROR_TEXT.ended } : {});
    case "capture-ended":
      return isActive(pane.status) ? finish(state, action.paneId, { error: CAPTURE_ERROR_TEXT.ended }) : state;
    case "error":
      return withPane(state, action.paneId, failPane(pane, action.message), released(state, action.paneId));
    case "provisional":
      if (pane.status !== "loading" && pane.status !== "listening" && pane.status !== "finishing") return state;
      return withPane(state, action.paneId, { ...pane, provisional: action.text });
    case "final":
      if (pane.status !== "loading" && pane.status !== "listening" && pane.status !== "finishing") return state;
      return withPane(state, action.paneId, {
        ...pane,
        draft: appendDictated(pane.draft, action.text),
        provisional: "",
        containsDictation: true,
      });
    case "finished":
      if (!isActive(pane.status) && pane.status !== "finishing") return state;
      return withPane(state, action.paneId, {
        ...pane,
        status: "muted",
        provisional: "",
        sendAfterFinish: false,
        pendingSend: pane.pendingSend || (pane.sendAfterFinish && pane.draft.trim() !== ""),
      }, released(state, action.paneId));

    case "send-requested":
      if (pane.sending || pane.pendingSend) return state;
      if (isActive(pane.status)) return finish(state, action.paneId, { sendAfterFinish: true });
      if (pane.status === "finishing") return pane.sendAfterFinish ? state : withPane(state, action.paneId, { ...pane, sendAfterFinish: true });
      if ((pane.status === "muted" || pane.status === "error") && pane.draft.trim() !== "") {
        return withPane(state, action.paneId, { ...pane, pendingSend: true });
      }
      return state;
    case "send-started":
      return withPane(state, action.paneId, { ...pane, sending: true, pendingSend: false, error: null });
    case "sent":
      if (!pane.sending) return state;
      return withPane(state, action.paneId, {
        ...pane,
        status: pane.status === "error" ? "muted" : pane.status,
        draft: "",
        provisional: "",
        trayOpen: false,
        sending: false,
        containsDictation: false,
        error: null,
      });
    case "send-failed":
      if (!pane.sending) return state;
      // The reason has to be seen: a tray hidden while the send waited comes back.
      return withPane(state, action.paneId, {
        ...pane, status: "error", error: action.message, sending: false, pendingSend: false, trayOpen: true,
      });

    case "download-confirmed":
      if (pane.status !== "confirm-download") return state;
      return withPane(state, action.paneId, { ...pane, status: "downloading", attemptId: action.attemptId, download: { done: 0, total: 0 }, error: null });
    case "download-progress":
      if (pane.status !== "downloading") return state;
      return withPane(state, action.paneId, { ...pane, download: { done: action.done, total: action.total } });
    case "download-failed":
      if (pane.status !== "confirm-download" && pane.status !== "downloading") return state;
      return withPane(state, action.paneId, { ...pane, status: "error", error: action.message, attemptId: null, download: null });
    case "download-cancelled":
      if (pane.status !== "confirm-download" && pane.status !== "downloading") return state;
      // Declining leaves nothing to show unless the pane already held text (Ruling 47).
      return withPane(state, action.paneId, { ...pane, status: "muted", attemptId: null, download: null, trayOpen: pane.draft !== "" });

    case "draft-edited":
      if (pane.sending) return state;
      return withPane(state, action.paneId, { ...pane, draft: action.draft });
    case "hide-tray":
      return withPane(state, action.paneId, { ...pane, trayOpen: false });
    case "clear":
      if (pane.sending || pane.pendingSend || isActive(pane.status) || pane.status === "finishing") return state;
      return withPane(state, action.paneId, {
        ...pane,
        status: "muted",
        draft: "",
        provisional: "",
        error: null,
        trayOpen: false,
        sendAfterFinish: false,
        pendingSend: false,
        containsDictation: false,
      });
    case "pane-removed": {
      const { [action.paneId]: _removed, ...rest } = state.panes;
      return { ...state, panes: rest, listeningPaneId: state.listeningPaneId === action.paneId ? null : state.listeningPaneId };
    }
    default:
      return state;
  }
}
