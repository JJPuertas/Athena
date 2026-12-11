import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { desktop, type EmbeddedTerminalSession, type VoiceComponentsStatus } from "../electron";
import { startCapture } from "./capture";
import { DictationEngine, type DictationSnapshot } from "./dictation-engine";
import { initialDictationState, type DictationState, type MuteReason, type PaneDictation } from "./dictation-state";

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

export type DictationActions = Omit<DictationApi, "state" | "supported" | "installed" | "directory" | "downloadBytes">;

type DictationStore = {
  subscribe(listener: () => void): () => void;
  getSnapshot(): DictationSnapshot;
  actions: DictationActions;
};

const noop = () => undefined;
// Without a provider (the room rendered on its own) there is no dictation: no mic, and every call does nothing.
const inertSnapshot: DictationSnapshot = {
  state: initialDictationState,
  components: { supported: false, installed: false, bytes: 0, directory: "", downloadBytes: 0 },
};
const inertStore: DictationStore = {
  subscribe: () => noop,
  getSnapshot: () => inertSnapshot,
  actions: {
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
  },
};

const DictationContext = createContext<DictationStore>(inertStore);

/** Everything at once; it re-renders on every dictation change. Panes use the narrower hooks below. */
export function useDictation(): DictationApi {
  const store = useContext(DictationContext);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return useMemo(() => ({ state: snapshot.state, ...snapshot.components, ...store.actions }), [snapshot, store]);
}

/** The calls alone: stable, and never a reason to re-render. */
export function useDictationActions(): DictationActions {
  return useContext(DictationContext).actions;
}

/** One value out of the dictation state; the caller re-renders only when that value changes. */
export function useDictationSelector<T>(select: (snapshot: DictationSnapshot) => T): T {
  const store = useContext(DictationContext);
  return useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()));
}

/** One pane's dictation: a provisional or progress update in another pane does not re-render this one. */
export function useDictationPane(paneId: string): PaneDictation | undefined {
  return useDictationSelector((snapshot) => snapshot.state.panes[paneId]);
}

// Above the rooms, so a pane's draft outlives a room switch, and fed every pane of every workspace [C13].
export function DictationProvider({ children, deviceId, corrections, sessions, components = null }: {
  children: ReactNode;
  deviceId: string | null;
  corrections: [string, string][];
  sessions: EmbeddedTerminalSession[];
  // The components as Settings last read them: a removal there is known before the next mic click.
  components?: VoiceComponentsStatus | null;
}): React.JSX.Element {
  const [{ engine, store }] = useState(() => {
    const created = new DictationEngine({ host: desktop, startCapture: (options) => startCapture(options) });
    const value: DictationStore = {
      subscribe: created.subscribe,
      getSnapshot: created.getSnapshot,
      actions: {
        toggle: created.toggle,
        mute: created.mute,
        muteAll: created.muteAll,
        send: created.send,
        setDraft: created.setDraft,
        hideTray: created.hideTray,
        clear: created.clear,
        confirmDownload: created.confirmDownload,
        cancelDownload: created.cancelDownload,
        subscribeLevel: created.subscribeLevel,
      },
    };
    return { engine: created, store: value };
  });

  useEffect(() => {
    engine.deviceId = deviceId;
    engine.corrections = corrections;
  }, [engine, deviceId, corrections]);
  useEffect(() => {
    if (components) engine.adoptComponents(components);
  }, [engine, components]);
  useEffect(() => {
    const stopWhenHidden = () => {
      if (document.visibilityState === "hidden") engine.muteAll("hidden");
    };
    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => document.removeEventListener("visibilitychange", stopWhenHidden);
  }, [engine]);
  useEffect(() => engine.connect(), [engine]);
  useEffect(() => engine.syncSessions(sessions), [engine, sessions]);

  return <DictationContext.Provider value={store}>{children}</DictationContext.Provider>;
}
