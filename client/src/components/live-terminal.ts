import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import type { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ILink, type ITheme } from "@xterm/xterm";
import { findTerminalPaths, findTerminalUrls, terminalLinkTarget } from "../terminal-links";
import {
  defaultTerminalAppearance,
  getTerminalAppearance,
  requestTerminalAppearance,
  subscribeTerminalAppearance,
  terminalFontFamily,
  type TerminalAppearance,
} from "../terminal-appearance";
import {
  desktop,
  type EmbeddedTerminalDataPayload,
  type EmbeddedTerminalExitPayload,
  type EmbeddedTerminalSession,
} from "../electron";
import { terminalUsesMouseWheelProtocol } from "../embedded-scroll";
import {
  clipboardTextFromOsc52,
  pasteNeedsConfirmation,
  terminalClipboardKey,
  terminalViewKey,
  tidyCopiedText,
} from "../terminal-clipboard";
import { subscribeTerminalWindowReturn } from "../terminal-lifecycle";

// One xterm per pane, kept for as long as the pane exists. A pane's view comes and goes (another workspace is
// picked, the pane is minimized, another one is maximized), and the terminal used to be thrown away with it and
// rebuilt from the last stretch of raw output main keeps: the conversation above that stretch was gone, and so
// were the modes its program had set. Here the view only moves the terminal's element in and out of the page;
// the terminal keeps reading its pane's output while it is out, so scrolling up shows everything it printed.

// The size panes are spawned with (embedded-terminal.ts): output that arrives before the first fit was laid
// out for it.
const SPAWN_COLS = 96;
const SPAWN_ROWS = 28;
const EXIT_STREAM_RECOVERY_MS = 2_500;
// How far the pointer moves with the button down before it is a drag and not a click.
const DRAG_SELECTS_AFTER_PX = 4;

// Keep small trackpad deltas on xterm's fractional path. Its mouse protocol uses the same 50px cutoff.
const CODEX_WHEEL_STEPS = 3;
function isWheelNotch(event: WheelEvent): boolean {
  if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey || event.buttons) return false;
  const distance = Math.abs(event.deltaY);
  return distance > Math.abs(event.deltaX)
    && (event.deltaMode === WheelEvent.DOM_DELTA_LINE || (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && distance >= 50));
}

type FitRequest = { refresh?: boolean; focus?: boolean };

/** Where the view is in the conversation the terminal holds. */
export type TerminalViewState = { scrollable: boolean; atTop: boolean; atBottom: boolean };
export type TerminalFindResults = { index: number; count: number };

export type LiveTerminal = {
  readonly terminal: Terminal;
  /** Find text in everything the terminal holds, forwards or backwards from the last match. */
  find: (text: string, direction: "next" | "previous" | "typing") => void;
  clearFind: () => void;
  scrollToTop: () => void;
  scrollToBottom: () => void;
  viewState: () => TerminalViewState;
  /** The view of this terminal: told when the user asks to find, the matches, and where the view is. */
  subscribe: (listener: TerminalViewListener) => () => void;
  /** Show the terminal inside `container`, which sizes it. */
  attach: (container: HTMLDivElement, active: boolean) => void;
  /** Take it out of `container`; it keeps reading the pane's output. */
  detach: (container: HTMLDivElement) => void;
  setActive: (active: boolean) => void;
  focus: () => void;
  dispose: () => void;
};

export type TerminalViewListener = {
  findRequested?: () => void;
  findResults?: (results: TerminalFindResults) => void;
  viewChanged?: (state: TerminalViewState) => void;
};

const liveTerminals = new Map<string, LiveTerminal>();
// A copy run from source (npm run dev) lets a debugger read what each pane's terminal holds: that is how the
// live checks see a conversation the way the user does. Vite drops this from a built app.
if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV) {
  (window as unknown as { __athenaLiveTerminals?: typeof liveTerminals }).__athenaLiveTerminals = liveTerminals;
}

/** The pane's terminal, created the first time its view shows. */
export function liveTerminalFor({ id: sessionId, workspace, kind }: Pick<EmbeddedTerminalSession, "id" | "workspace" | "kind">): LiveTerminal {
  let live = liveTerminals.get(sessionId);
  if (!live) {
    live = createLiveTerminal(sessionId, workspace, kind);
    liveTerminals.set(sessionId, live);
  }
  return live;
}

export function peekLiveTerminal(sessionId: string): LiveTerminal | null {
  return liveTerminals.get(sessionId) ?? null;
}

/**
 * Drop a pane's terminal. Its chat view calls this: main keeps one output cursor per pane and window, so two
 * readers of the same pane would keep rebasing each other.
 */
export function releaseLiveTerminal(sessionId: string): void {
  liveTerminals.get(sessionId)?.dispose();
}

/** Drop the terminals of panes that no longer exist. */
export function retainLiveTerminals(sessionIds: Iterable<string>): void {
  const kept = new Set(sessionIds);
  for (const [sessionId, live] of Array.from(liveTerminals)) {
    if (!kept.has(sessionId)) live.dispose();
  }
}

let webglRendererAllowed: Promise<boolean> | null = null;
let webglModule: Promise<typeof import("@xterm/addon-webgl")> | null = null;

// The WebGL addon is only fetched and parsed when accelerated graphics can use
// it, keeping it off the startup path (and out of crash-safe mode entirely).
function loadWebglAddon(): Promise<typeof import("@xterm/addon-webgl")> {
  webglModule ??= import("@xterm/addon-webgl").catch((error) => {
    webglModule = null;
    throw error;
  });
  return webglModule;
}

// Wait for a bundled web font before xterm measures its cell size; measuring
// the fallback font first leaves glyphs misaligned until the next resize. The
// fonts are local and preloaded at startup (main.tsx), so this rarely waits;
// the short cap keeps a pane from staying blank if a font never loads.
const terminalFontWaitMs = 400;

function whenTerminalFontReady(appearance: TerminalAppearance): Promise<void> {
  const family = terminalFontFamily(appearance.font).split(",")[0]?.trim();
  if (!family || typeof document.fonts?.load !== "function") return Promise.resolve();
  const spec = `${appearance.fontSize}px ${family}`;
  try {
    if (document.fonts.check(spec)) return Promise.resolve();
  } catch {
    return Promise.resolve();
  }
  const timeout = new Promise<void>((resolve) => window.setTimeout(resolve, terminalFontWaitMs));
  return Promise.race([document.fonts.load(spec).then(() => undefined, () => undefined), timeout]);
}

// xterm's default DOM renderer re-lays out every changed row. When Chromium is
// running with GPU acceleration, the WebGL renderer draws the grid on the GPU
// instead, which is dramatically cheaper for busy agent TUIs. In crash-safe
// (software) graphics mode WebGL is unavailable, so keep the DOM renderer.
function allowWebglRenderer(): Promise<boolean> {
  webglRendererAllowed ??= desktop.getGraphicsStatus()
    .then((status) => status.mode === "accelerated")
    .catch(() => {
      // Don't pin a transient IPC failure for the whole session.
      webglRendererAllowed = null;
      return false;
    });
  return webglRendererAllowed;
}

// addon-webgl leaves its GL context for the garbage collector. Chromium caps
// live contexts per page, so release them eagerly when a pane's view goes.
function releaseWebglContexts(container: HTMLElement): void {
  for (const canvas of Array.from(container.querySelectorAll("canvas"))) {
    try {
      const context = canvas.getContext("webgl2") as WebGL2RenderingContext | null;
      context?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // Best effort; the context is still reclaimed on GC.
    }
  }
}

// Whether a text a pane printed is a file that exists, asked of the main process once in a while: the answer
// only decides if the text is a link.
const PATH_ANSWER_TTL_MS = 15_000;
const pathAnswers = new Map<string, { at: number; path: string | null }>();

async function existingPaths(workspace: string, candidates: string[]): Promise<Array<string | null>> {
  const now = Date.now();
  const unknown = candidates.filter((candidate) => {
    const answer = pathAnswers.get(`${workspace}\n${candidate}`);
    return !answer || now - answer.at > PATH_ANSWER_TTL_MS;
  });
  if (unknown.length > 0) {
    const resolved = await desktop.resolveTerminalPaths(workspace, unknown).catch(() => [] as Array<string | null>);
    unknown.forEach((candidate, index) => pathAnswers.set(`${workspace}\n${candidate}`, { at: now, path: resolved[index] ?? null }));
    if (pathAnswers.size > 2_000) pathAnswers.clear();
  }
  return candidates.map((candidate) => pathAnswers.get(`${workspace}\n${candidate}`)?.path ?? null);
}

function createLiveTerminal(sessionId: string, workspace: string, kind: EmbeddedTerminalSession["kind"]): LiveTerminal {
  const codex = kind === "codex";
  const initialAppearance = getTerminalAppearance();
  const terminal = new Terminal({
    // Blinking cursors keep xterm repainting even when output is idle. Keep
    // this disabled in both accelerated and crash-safe graphics modes so a
    // workspace with several visible panes remains genuinely idle.
    cursorBlink: false,
    cursorStyle: "block",
    cols: SPAWN_COLS,
    rows: SPAWN_ROWS,
    fontFamily: terminalFontFamily(initialAppearance.font),
    fontSize: initialAppearance.fontSize,
    lineHeight: 1.2,
    scrollback: initialAppearance.scrollback,
    screenReaderMode: initialAppearance.screenReader,
    convertEol: false,
    theme: readTerminalTheme(),
    // Find marks its matches with decorations, which xterm still files under proposed API.
    allowProposedApi: true,
    // The links agents embed in their output (OSC 8). Left to xterm they went through a confirm() and a
    // window.open() that the app blocks, so none of them ever opened.
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: (event, address) => followTerminalLink(terminal, event, address),
      hover: (_event, address) => pointAtLink(address),
      leave: () => pointAtLink(null),
    },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  const search = new SearchAddon();
  terminal.loadAddon(search);
  const listeners = new Set<TerminalViewListener>();
  const findResultsDisposable = search.onDidChangeResults((results) => {
    for (const listener of listeners) listener.findResults?.({ index: results.resultIndex, count: results.resultCount });
  });
  // Where the view is in the conversation: the buttons that jump to its start and end follow this.
  const viewState = (): TerminalViewState => {
    const buffer = terminal.buffer.active;
    const scrollable = buffer.type === "normal" && buffer.baseY > 0;
    return { scrollable, atTop: !scrollable || buffer.viewportY <= 0, atBottom: !scrollable || buffer.viewportY >= buffer.baseY };
  };
  let lastView = "";
  let viewPending = false;
  // Once per burst of output, and not tied to the window painting: a window that is covered paints nothing,
  // and the buttons would be stale when it comes back.
  const announceView = () => {
    if (viewPending) return;
    viewPending = true;
    queueMicrotask(() => {
      viewPending = false;
      if (disposed) return;
      const state = viewState();
      const key = `${state.scrollable}${state.atTop}${state.atBottom}`;
      if (key === lastView) return;
      lastView = key;
      for (const listener of listeners) listener.viewChanged?.(state);
    });
  };
  const scrollDisposable = terminal.onScroll(announceView);
  const writeParsedDisposable = terminal.onWriteParsed(announceView);
  const bufferChangeDisposable = terminal.buffer.onBufferChange(announceView);
  const changeFontSize = (next: number) => {
    requestTerminalAppearance({ ...getTerminalAppearance(), fontSize: next });
  };
  // The files and folders a program names, when they exist: a click shows them in their folder.
  const pathLinkDisposable = terminal.registerLinkProvider({
    provideLinks: (bufferLineNumber, callback) => {
      const found = findTerminalPaths(terminal.buffer.active, bufferLineNumber);
      if (found.length === 0) {
        callback(undefined);
        return;
      }
      void existingPaths(workspace, found.map((match) => match.path)).then((resolved) => {
        const links: ILink[] = [];
        found.forEach((match, index) => {
          const target = resolved[index];
          if (!target) return;
          links.push({
            range: { start: match.start, end: match.end },
            text: target,
            decorations: { pointerCursor: true, underline: true },
            activate: (event, path) => {
              if (event.button === 0 && !terminal.hasSelection()) void desktop.revealPath(path).catch(() => undefined);
            },
            hover: () => { host.title = `${target}\nClick to show it in its folder`; },
            leave: () => host.removeAttribute("title"),
          });
        });
        callback(links.length > 0 ? links : undefined);
      });
    },
  });
  // The link under the pointer, for the tooltip and the right-click menu. An embedded link's text need not be
  // its address, so the address is shown before it is followed.
  let pointedLink: string | null = null;
  const pointAtLink = (address: string | null) => {
    pointedLink = address && terminalLinkTarget(address) ? address.trim() : null;
    if (pointedLink) host.title = pointedLink;
    else host.removeAttribute("title");
  };
  // Addresses printed as plain text.
  const linkDisposable = terminal.registerLinkProvider({
    provideLinks: (bufferLineNumber, callback) => {
      const links = findTerminalUrls(terminal.buffer.active, bufferLineNumber).map((match): ILink => ({
        range: { start: match.start, end: match.end },
        text: match.url,
        decorations: { pointerCursor: true, underline: true },
        activate: (event, address) => followTerminalLink(terminal, event, address),
        hover: (_event, address) => pointAtLink(address),
        leave: () => pointAtLink(null),
      }));
      callback(links.length > 0 ? links : undefined);
    },
  });
  // xterm is opened in this element once; the views move it in and out of their own containers.
  const host = document.createElement("div");
  host.className = "embeddedTerminalHost";

  let disposed = false;
  let opened = false;
  let active = false;
  let container: HTMLDivElement | null = null;
  let webgl: WebglAddon | null = null;
  let lastResize: { cols: number; rows: number } | null = null;

  const enableWebgl = () => {
    if (webgl) return;
    const shownIn = container;
    void allowWebglRenderer().then(async (allowed) => {
      if (!allowed || disposed || webgl || container !== shownIn || !shownIn) return;
      let WebglAddonClass: typeof WebglAddon;
      try {
        WebglAddonClass = (await loadWebglAddon()).WebglAddon;
      } catch {
        return;
      }
      if (disposed || webgl || container !== shownIn) return;
      try {
        const addon = new WebglAddonClass();
        // Chromium caps live WebGL contexts per page; when one is reclaimed,
        // fall back to the DOM renderer for this pane.
        addon.onContextLoss(() => {
          if (webgl !== addon) return;
          webgl = null;
          disposeQuietly(addon);
          // DOM and WebGL renderers measure cells differently; refit.
          if (!disposed) scheduleFit({ refresh: true });
        });
        terminal.loadAddon(addon);
        webgl = addon;
        scheduleFit({ refresh: true });
      } catch {
        // WebGL2 unavailable (e.g. blocklisted GPU); the DOM renderer stays active.
      }
    });
  };
  // A terminal out of the page draws nothing, so it gives its GL context back: the page only gets a few.
  const disableWebgl = () => {
    const addon = webgl;
    if (!addon) return;
    webgl = null;
    releaseWebglContexts(host);
    disposeQuietly(addon);
  };

  // Output that arrives before open() is parsed into the buffer and painted on open.
  const openTerminal = () => {
    if (disposed || opened || !container) return;
    opened = true;
    terminal.open(host);
    scheduleFit({ refresh: true, focus: active });
    enableWebgl();
  };

  // Font waits can resolve out of order (a cached font settles before one
  // that is still loading); only the latest choice may be applied.
  let appearanceRequest = 0;
  const removeAppearance = subscribeTerminalAppearance((next) => {
    const request = ++appearanceRequest;
    terminal.options.scrollback = next.scrollback;
    terminal.options.screenReaderMode = next.screenReader;
    void whenTerminalFontReady(next).then(() => {
      if (disposed || request !== appearanceRequest) return;
      terminal.options.fontFamily = terminalFontFamily(next.font);
      terminal.options.fontSize = next.fontSize;
      scheduleFit({ refresh: true });
    });
  });

  let writeInFlight = false;
  let attachResolved = false;
  let streamEpoch: string | null = null;
  let appliedSequence = 0;
  let queuedThroughSequence = 0;
  let attachGeneration = 0;
  let pendingExit: EmbeddedTerminalExitPayload | null = null;
  let exitQueued = false;
  let exitReattachAttempted = false;
  let exitRecoveryTimer = 0;
  const pendingWrites: Array<{
    data: string;
    epoch: string | null;
    sequence: number;
    acknowledge: boolean;
    reset: boolean;
    refresh: boolean;
  }> = [];
  const beforeAttach: EmbeddedTerminalDataPayload[] = [];
  let refreshAfterWrite = false;
  const enqueuePendingExit = () => {
    if (!pendingExit || exitQueued || !attachResolved) return;
    if (pendingExit.epoch && streamEpoch && pendingExit.epoch !== streamEpoch) {
      if (!exitReattachAttempted) {
        exitReattachAttempted = true;
        void attachStream();
        return;
      }
      // Main retains final output briefly after exit. If that state expired
      // before this view attached, the old exit cursor can never belong to
      // the replacement epoch. Render one explicit gap plus the exit once;
      // repeatedly reattaching here otherwise creates an infinite loop.
      const exit = pendingExit;
      pendingExit = null;
      exitQueued = true;
      if (exitRecoveryTimer) window.clearTimeout(exitRecoveryTimer);
      exitRecoveryTimer = 0;
      pendingWrites.push({
        data: `\r\n\x1b[33m[Athena: final terminal history expired before this view attached]\x1b[0m\r\n`
          + `\x1b[33m[process exited: ${exit.exitCode ?? "unknown"}]\x1b[0m\r\n`,
        epoch: streamEpoch,
        sequence: queuedThroughSequence,
        acknowledge: false,
        reset: false,
        refresh: true,
      });
      drainWrites();
      return;
    }
    const throughSequence = pendingExit.throughSequence ?? queuedThroughSequence;
    if (throughSequence > queuedThroughSequence) {
      if (!exitRecoveryTimer) {
        exitRecoveryTimer = window.setTimeout(() => {
          exitRecoveryTimer = 0;
          if (pendingExit && !exitQueued) void attachStream();
        }, EXIT_STREAM_RECOVERY_MS);
      }
      return;
    }
    const exit = pendingExit;
    pendingExit = null;
    exitQueued = true;
    if (exitRecoveryTimer) window.clearTimeout(exitRecoveryTimer);
    exitRecoveryTimer = 0;
    pendingWrites.push({
      data: `\r\n\x1b[33m[process exited: ${exit.exitCode ?? "unknown"}]\x1b[0m\r\n`,
      epoch: streamEpoch ?? "",
      sequence: throughSequence,
      acknowledge: false,
      reset: false,
      refresh: true,
    });
    drainWrites();
  };
  const drainWrites = () => {
    if (disposed || writeInFlight || pendingWrites.length === 0) return;
    const write = pendingWrites.shift();
    if (!write) return;
    writeInFlight = true;
    if (write.reset) terminal.reset();
    const complete = () => {
      // A reattach can replace the stream epoch while xterm is still
      // draining one old write. Its completion/ACK is harmless, but its old
      // sequence must not advance the cursor for the replacement epoch or
      // fresh payloads could be mistaken for duplicates.
      if (write.epoch === streamEpoch) {
        appliedSequence = Math.max(appliedSequence, write.sequence);
      }
      if (write.acknowledge && write.epoch !== null) {
        desktop.ackEmbeddedTerminalData(sessionId, write.epoch, write.sequence);
      }
      writeInFlight = false;
      refreshAfterWrite ||= write.refresh;
      if (refreshAfterWrite && pendingWrites.length === 0) {
        refreshAfterWrite = false;
        refreshTerminal(terminal);
      }
      drainWrites();
    };
    if (write.data) terminal.write(write.data, complete);
    else complete();
  };

  const enqueuePayload = (payload: EmbeddedTerminalDataPayload) => {
    if (!attachResolved) {
      beforeAttach.push(payload);
      return;
    }
    if (payload.epoch !== streamEpoch) {
      void attachStream();
      return;
    }
    if (payload.sequence <= appliedSequence) {
      desktop.ackEmbeddedTerminalData(sessionId, payload.epoch, payload.sequence);
      return;
    }
    if (payload.sequence <= queuedThroughSequence) {
      // A retry can arrive while its first copy is still being parsed. The
      // first copy's completion callback will ACK it; never enqueue it twice.
      return;
    }
    if (!payload.reset && payload.fromSequence > queuedThroughSequence + 1) {
      // A sequence gap means this view cannot safely continue from its local
      // parser state. Rebase atomically from the rolling snapshot.
      void attachStream();
      return;
    }
    if (payload.reset) {
      pendingWrites.length = 0;
    }
    queuedThroughSequence = payload.sequence;
    pendingWrites.push({
      data: payload.data,
      epoch: payload.epoch,
      sequence: payload.sequence,
      acknowledge: true,
      reset: payload.reset,
      refresh: payload.reset,
    });
    enqueuePendingExit();
    drainWrites();
  };

  const attachStream = async () => {
    const generation = ++attachGeneration;
    attachResolved = false;
    const snapshot = await desktop.attachEmbeddedTerminalStream(sessionId).catch(() => null);
    if (!snapshot || disposed || generation !== attachGeneration) return;
    streamEpoch = snapshot.epoch;
    appliedSequence = 0;
    queuedThroughSequence = snapshot.throughSequence;
    pendingWrites.length = 0;
    pendingWrites.push({
      data: snapshot.buffer,
      epoch: snapshot.epoch,
      sequence: snapshot.throughSequence,
      acknowledge: false,
      reset: true,
      refresh: true,
    });
    attachResolved = true;
    const deferred = beforeAttach.splice(0);
    for (const payload of deferred) {
      if (payload.epoch === snapshot.epoch && payload.sequence <= snapshot.throughSequence) continue;
      enqueuePayload(payload);
    }
    enqueuePendingExit();
    drainWrites();
  };

  // With mouse reporting on, xterm sends a single SGR wheel report regardless of scrollSensitivity.
  // Batch just that synchronous report in one PTY write. A paste or keystroke must never be repeated.
  let wheelNotch = false;
  if (codex) {
    terminal.attachCustomWheelEventHandler((event) => {
      if (terminal.modes.mouseTrackingMode !== "none" && isWheelNotch(event)) {
        wheelNotch = true;
        queueMicrotask(() => { wheelNotch = false; });
      }
      return true;
    });
  }
  const dataDisposable = terminal.onData((data) => {
    if (wheelNotch && /^\x1b\[<6[45];\d+;\d+M$/.test(data)) data = data.repeat(CODEX_WHEEL_STEPS);
    void desktop.writeEmbeddedTerminal(sessionId, data).catch(() => undefined);
  });

  // Copy and paste as every Windows program does them. A terminal sends Ctrl+C and Ctrl+V to its program, so
  // out of the box nothing could be copied with the keyboard and pasting only worked from a menu.
  const copySelection = (): boolean => {
    const selected = tidyCopiedText(terminal.getSelection());
    if (!selected) return false;
    void desktop.writeClipboardText(selected).catch(() => undefined);
    terminal.clearSelection();
    return true;
  };
  const pasteClipboard = (whenEmpty = "") => {
    void desktop.readClipboardText().catch(() => "").then(async (text) => {
      if (disposed) return;
      if (!text) {
        if (whenEmpty) void desktop.writeEmbeddedTerminal(sessionId, whenEmpty).catch(() => undefined);
        return;
      }
      // A plain shell runs every pasted line as it arrives: the user sees them first. An agent takes the whole
      // paste as text, so it never asks.
      const lines = pasteNeedsConfirmation(text, terminal.modes.bracketedPasteMode);
      if (lines > 0) {
        const confirmed = await desktop.confirmMultilinePaste({ lines, preview: text.slice(0, 1_000) }).catch(() => false);
        if (!confirmed || disposed) {
          terminal.focus();
          return;
        }
      }
      // paste() turns line breaks into the Enter a terminal sends and brackets the text when the program asked.
      terminal.paste(text);
      terminal.focus();
    });
  };
  // A program that draws its own selection copies by asking the terminal (OSC 52). xterm ignores the request
  // on its own, so copying inside such a program did nothing.
  const programCopyDisposable = terminal.parser.registerOscHandler(52, (data) => {
    const text = clipboardTextFromOsc52(data);
    if (text) void desktop.writeClipboardText(text).catch(() => undefined);
    return true;
  });
  terminal.attachCustomKeyEventHandler((event) => {
    const view = terminalViewKey(event, viewState().scrollable);
    if (view) {
      event.preventDefault();
      if (event.type !== "keydown") return false;
      if (view === "find") for (const listener of listeners) listener.findRequested?.();
      else if (view === "top") terminal.scrollToTop();
      else if (view === "bottom") terminal.scrollToBottom();
      else if (view === "zoomReset") changeFontSize(defaultTerminalAppearance.fontSize);
      else changeFontSize(getTerminalAppearance().fontSize + (view === "zoomIn" ? 1 : -1));
      return false;
    }
    const action = terminalClipboardKey(event, terminal.hasSelection());
    if (!action) return true;
    // Taken from the terminal on the way down and on the way up, so its program never sees half of the key.
    event.preventDefault();
    if (event.type !== "keydown") return false;
    if (action === "copy") copySelection();
    // No text on the clipboard (an image, say): Ctrl+V reaches the program, which may read the clipboard itself.
    else pasteClipboard(event.key.toLowerCase() === "v" && !event.shiftKey ? "\x16" : "");
    return false;
  });
  const openContextMenu = (event: MouseEvent) => {
    // The terminal's own handling moves a hidden text field under the pointer for the browser's menu.
    event.preventDefault();
    event.stopPropagation();
    const link = pointedLink;
    void desktop.showTerminalContextMenu({ hasSelection: terminal.hasSelection(), link })
      .catch(() => null)
      .then((choice) => {
        if (disposed) return;
        if (choice === "openLink" && link) openTerminalLink(link);
        else if (choice === "copyLink" && link) void desktop.writeClipboardText(link).catch(() => undefined);
        else if (choice === "copy") copySelection();
        else if (choice === "paste") pasteClipboard();
        else if (choice === "selectAll") terminal.selectAll();
        else if (choice === "find") for (const listener of listeners) listener.findRequested?.();
        if (choice !== "selectAll" && choice !== "find") terminal.focus();
      });
  };
  host.addEventListener("contextmenu", openContextMenu, true);

  // In all-motion mode even a hover is reported to the PTY as user input, which makes xterm clear
  // the selection. Let the user move to the context menu or the keyboard without losing the text.
  const keepSelection = (event: MouseEvent) => {
    if (!event.buttons && terminal.hasSelection() && terminal.modes.mouseTrackingMode === "any") {
      event.stopPropagation();
    }
  };

  // Reasserting the current mouse mode disables xterm's selection service again, clearing a drag
  // in progress. Only swallow a redundant request, never a mode change or a combined sequence.
  const mouseModeDisposable = terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
    if (params.length !== 1 || !terminal.hasSelection()) return false;
    const mode = terminal.modes.mouseTrackingMode;
    return (params[0] === 1003 && mode === "any") || (params[0] === 1002 && mode === "drag");
  });

  // Codex and OpenCode capture the mouse. Give the program an ordinary click, then let xterm
  // select from the original cell as if Shift were held. The original row can be redrawn mid-drag.
  let pendingPress: AbortController | null = null;
  const watchPress = (event: MouseEvent) => {
    if (!event.isTrusted || terminal.modes.mouseTrackingMode === "none") return;
    if (event.button === 2 && terminal.hasSelection()) {
      event.stopPropagation(); // Reserve the right button for the Copy menu.
      return;
    }
    if (event.button !== 0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    pendingPress?.abort();
    if (terminal.hasSelection()) terminal.clearSelection();
    const at = { bubbles: true, cancelable: true, view: window, clientX: event.clientX, clientY: event.clientY, button: 0 };
    const select = (detail: number) => {
      terminal.element?.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons: 1, detail, shiftKey: true }));
    };
    if (event.detail === 2 || event.detail === 3) {
      event.preventDefault();
      event.stopPropagation();
      select(event.detail);
      return;
    }

    // The first move can already be outside the pane. Track only this press, even if it ends
    // without a drag or the window loses focus.
    const press = new AbortController();
    pendingPress = press;
    const options = { capture: true, signal: press.signal };
    const cancel = () => {
      press.abort();
      pendingPress = null;
    };
    document.addEventListener("mouseup", cancel, options);
    window.addEventListener("blur", cancel, { signal: press.signal });
    document.addEventListener("mousemove", (move) => {
      if (!(move.buttons & 1)) return cancel();
      const distance = Math.max(Math.abs(move.clientX - at.clientX), Math.abs(move.clientY - at.clientY));
      if (distance < DRAG_SELECTS_AFTER_PX) return;
      cancel();
      // Release xterm's document-level mouse reporter without activating a link at the press.
      document.dispatchEvent(new MouseEvent("mouseup", { ...at, buttons: 0 }));
      select(1);
    }, options);
  };
  host.addEventListener("mousedown", watchPress, true);
  host.addEventListener("mousemove", keepSelection, true);

  const removeData = desktop.onEmbeddedTerminalDataFor(sessionId, enqueuePayload, { ackMode: "manual" });
  void attachStream();
  const removeExit = desktop.onEmbeddedTerminalExit((payload) => {
    if (payload.id !== sessionId || exitQueued) return;
    pendingExit = payload;
    exitReattachAttempted = false;
    enqueuePendingExit();
  });

  let fitFrame = 0;
  let pendingFitRequest: FitRequest = {};
  const scheduleFit = (request: FitRequest = {}) => {
    if (!container || !opened) return;
    pendingFitRequest = {
      refresh: pendingFitRequest.refresh || request.refresh,
      focus: pendingFitRequest.focus || request.focus,
    };
    if (fitFrame) return;
    fitFrame = window.requestAnimationFrame(() => {
      fitFrame = 0;
      const next = pendingFitRequest;
      pendingFitRequest = {};
      const shownIn = container;
      if (!shownIn || disposed) return;
      if (hasUsableTerminalSize(shownIn)) {
        try {
          if (kind === "gemini") fitGeminiTerminal(terminal, fit);
          else fit.fit();
          if (lastResize?.cols !== terminal.cols || lastResize.rows !== terminal.rows) {
            lastResize = { cols: terminal.cols, rows: terminal.rows };
            void desktop.resizeEmbeddedTerminal(sessionId, terminal.cols, terminal.rows).catch(() => undefined);
          }
        } catch {
          // xterm fit can throw while the pane is temporarily hidden during workspace changes.
        }
      }
      if (next.refresh) refreshTerminal(terminal);
      if (next.focus && active && terminalMayTakeFocus(shownIn)) terminal.focus();
    });
  };
  const observer = new ResizeObserver(() => scheduleFit());
  const themeObserver = new MutationObserver(() => {
    terminal.options.theme = readTerminalTheme();
    scheduleFit({ refresh: true });
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  const stopWheelPropagation = (event: WheelEvent) => {
    if (!terminalUsesMouseWheelProtocol(host)) return;
    event.stopPropagation();
  };
  host.addEventListener("wheel", stopWheelPropagation);
  // Ctrl and the wheel change the size of the text, as in a browser. Taken before the terminal scrolls or
  // passes the wheel on to its program.
  const handleWheel = (event: WheelEvent) => {
    // Outside mouse mode, let xterm scroll its history. Never accelerate arrow keys on the alternate screen.
    if (codex) {
      const history = terminal.buffer.active.type === "normal" && terminal.modes.mouseTrackingMode === "none";
      const sensitivity = history && isWheelNotch(event) ? CODEX_WHEEL_STEPS : 1;
      if (terminal.options.scrollSensitivity !== sensitivity) terminal.options.scrollSensitivity = sensitivity;
    }
    if (!event.ctrlKey || event.deltaY === 0) return;
    event.preventDefault();
    event.stopPropagation();
    changeFontSize(getTerminalAppearance().fontSize + (event.deltaY < 0 ? 1 : -1));
  };
  host.addEventListener("wheel", handleWheel, { capture: true, passive: false });
  let removeWindowReturn: (() => void) | null = null;

  const detach = (from: HTMLDivElement) => {
    if (container !== from) return;
    pendingPress?.abort();
    container = null;
    observer.disconnect();
    removeWindowReturn?.();
    removeWindowReturn = null;
    if (fitFrame) window.cancelAnimationFrame(fitFrame);
    fitFrame = 0;
    pendingFitRequest = {};
    disableWebgl();
    host.remove();
  };

  const live: LiveTerminal = {
    terminal,
    find(text, direction) {
      if (!text) {
        search.clearDecorations();
        for (const listener of listeners) listener.findResults?.({ index: -1, count: 0 });
        return;
      }
      // While the user types, the match under way grows instead of jumping to the next one.
      const options = { caseSensitive: false, incremental: direction === "typing", decorations: findDecorations() };
      if (direction === "previous") search.findPrevious(text, options);
      else search.findNext(text, options);
    },
    clearFind() {
      search.clearDecorations();
      terminal.clearSelection();
    },
    scrollToTop: () => terminal.scrollToTop(),
    scrollToBottom: () => terminal.scrollToBottom(),
    viewState,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    attach(into, nextActive) {
      if (disposed) return;
      active = nextActive;
      if (container === into) return;
      if (container) detach(container);
      container = into;
      into.appendChild(host);
      observer.observe(into);
      removeWindowReturn = subscribeTerminalWindowReturn(() => scheduleFit({ refresh: true, focus: active }));
      if (opened) {
        enableWebgl();
        scheduleFit({ refresh: true, focus: active });
      } else {
        void whenTerminalFontReady(getTerminalAppearance()).then(openTerminal);
      }
    },
    detach,
    setActive(nextActive) {
      active = nextActive;
      scheduleFit({ refresh: true, focus: nextActive });
    },
    focus() {
      if (opened) terminal.focus();
    },
    dispose() {
      if (disposed) return;
      if (container) detach(container);
      disposed = true;
      attachGeneration += 1;
      if (liveTerminals.get(sessionId) === live) liveTerminals.delete(sessionId);
      if (exitRecoveryTimer) window.clearTimeout(exitRecoveryTimer);
      pendingWrites.length = 0;
      beforeAttach.length = 0;
      host.removeEventListener("wheel", stopWheelPropagation);
      host.removeEventListener("wheel", handleWheel, true);
      listeners.clear();
      findResultsDisposable.dispose();
      scrollDisposable.dispose();
      writeParsedDisposable.dispose();
      bufferChangeDisposable.dispose();
      host.removeEventListener("contextmenu", openContextMenu, true);
      host.removeEventListener("mousedown", watchPress, true);
      host.removeEventListener("mousemove", keepSelection, true);
      mouseModeDisposable.dispose();
      removeAppearance();
      themeObserver.disconnect();
      removeData();
      removeExit();
      dataDisposable.dispose();
      programCopyDisposable.dispose();
      pathLinkDisposable.dispose();
      linkDisposable.dispose();
      terminal.dispose();
    },
  };
  return live;
}

// How Find marks its matches: every match in a soft tone of the accent, the current one in the accent itself.
// Decorations take plain #rrggbb colors.
function findDecorations() {
  const root = getComputedStyle(document.documentElement);
  const hex = (name: string, fallback: string) => {
    const value = root.getPropertyValue(name).trim();
    return /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
  };
  const accent = hex("--accent", "#60a5fa");
  const background = hex("--terminal", "#03050a");
  return {
    matchBackground: mixHex(accent, background, 0.35),
    matchOverviewRuler: accent,
    activeMatchBackground: accent,
    activeMatchColorOverviewRuler: accent,
  };
}

function mixHex(color: string, base: string, amount: number): string {
  const channel = (value: string, at: number) => Number.parseInt(value.slice(at, at + 2), 16);
  return `#${[1, 3, 5].map((at) => Math.round(channel(color, at) * amount + channel(base, at) * (1 - amount))
    .toString(16).padStart(2, "0")).join("")}`;
}

function disposeQuietly(addon: { dispose: () => void }): void {
  try {
    addon.dispose();
  } catch {
    // Already disposed with its terminal, or its context was lost first.
  }
}

// xterm follows a link on any button's release. Only the main button opens it: the right one opens the menu.
function followTerminalLink(terminal: Terminal, event: MouseEvent, address: string): void {
  if (event.button === 0 && !terminal.hasSelection()) openTerminalLink(address);
}

// A web address opens in the browser; a file is shown in its folder; anything else is left alone.
function openTerminalLink(address: string): void {
  const target = terminalLinkTarget(address);
  if (target?.kind === "web") void desktop.openExternalUrl(target.url).catch(() => undefined);
  else if (target?.kind === "file") void desktop.openFileLink(target.url).catch(() => undefined);
}

// Panes focus themselves when they mount, become active, or the window comes
// back. Never do that under an open dialog (the palette, a rename) or out of
// a text field the user is typing in, or keystrokes meant for it would land
// in an agent's terminal. Moving focus between terminals is fine.
function terminalMayTakeFocus(container: HTMLElement): boolean {
  if (document.querySelector('[aria-modal="true"]')) return false;
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || focused === document.body || container.contains(focused)) return true;
  if (focused.closest(".xterm")) return true;
  const typing = focused instanceof HTMLInputElement
    || focused instanceof HTMLTextAreaElement
    || focused instanceof HTMLSelectElement
    || focused.isContentEditable;
  return !typing;
}

function hasUsableTerminalSize(container: HTMLDivElement): boolean {
  const rect = container.getBoundingClientRect();
  return rect.width >= 160 && rect.height >= 80;
}

// Growing the pane pulls rows out of scrollback. Track the first logical line
// through xterm's reflow, since a wrapped continuation can disappear entirely.
function fitGeminiTerminal(terminal: Terminal, fit: FitAddon): void {
  const buffer = terminal.buffer.active;
  if (buffer.type !== "normal") return fit.fit();
  const { cols, rows } = terminal;
  const { viewportY, baseY, cursorY } = buffer;
  if (viewportY === baseY) {
    fit.fit();
    if (buffer.viewportY !== buffer.baseY) terminal.scrollToBottom();
    return;
  }

  let start = viewportY;
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  const anchor = terminal.registerMarker(start - baseY - cursorY);
  try {
    fit.fit();
    if (!anchor || anchor.isDisposed || (terminal.cols === cols && terminal.rows === rows)) return;
    const offset = Math.floor((viewportY - start) * cols / terminal.cols);
    const target = Math.min(buffer.baseY, anchor.line + offset);
    const current = buffer.viewportY;
    if (current === target || buffer.baseY === 0) return;

    // xterm updates the scrollbar dimensions on the next render. Its scrollToLine
    // uses a relative delta, so sync the scrollbar and buffer with one local step
    // before restoring the row. A newer user scroll always takes precedence.
    window.requestAnimationFrame(() => {
      if (!terminal.element?.isConnected || terminal.buffer.active !== buffer || buffer.viewportY !== current) return;
      terminal.scrollLines(viewportY === 0 ? 1 : -1);
      terminal.scrollToLine(target);
    });
  } finally {
    anchor?.dispose();
  }
}

function refreshTerminal(terminal: Terminal): void {
  const lastRow = Math.max(0, terminal.rows - 1);
  try {
    terminal.refresh(0, lastRow);
  } catch {
    // refresh can throw if the renderer is mid-teardown or the pane was hidden during the call.
  }
}

// The terminal follows the active theme: every theme defines a full 16-color
// ANSI palette (styles/themes.css) tuned for its own background.
function readTerminalTheme(): ITheme {
  const root = getComputedStyle(document.documentElement);
  const value = (name: string, fallback: string) => root.getPropertyValue(name).trim() || fallback;
  const accent = value("--accent", "#60a5fa");
  const background = value("--terminal", "#03050a");
  return {
    background,
    foreground: value("--text", "#dbeafe"),
    cursor: accent,
    cursorAccent: background,
    selectionBackground: colorMix(accent, 0.3),
    selectionInactiveBackground: colorMix(accent, 0.16),
    black: value("--ansi-black", "#020617"),
    red: value("--ansi-red", "#fb7185"),
    green: value("--ansi-green", "#22c55e"),
    yellow: value("--ansi-yellow", "#f59e0b"),
    blue: value("--ansi-blue", "#60a5fa"),
    magenta: value("--ansi-magenta", "#a78bfa"),
    cyan: value("--ansi-cyan", "#22d3ee"),
    white: value("--ansi-white", "#e2e8f0"),
    brightBlack: value("--ansi-bright-black", "#64748b"),
    brightRed: value("--ansi-bright-red", "#fda4af"),
    brightGreen: value("--ansi-bright-green", "#86efac"),
    brightYellow: value("--ansi-bright-yellow", "#fcd34d"),
    brightBlue: value("--ansi-bright-blue", "#93c5fd"),
    brightMagenta: value("--ansi-bright-magenta", "#c4b5fd"),
    brightCyan: value("--ansi-bright-cyan", "#67e8f9"),
    brightWhite: value("--ansi-bright-white", "#f8fafc"),
  };
}

function colorMix(color: string, alpha: number): string {
  const trimmed = color.trim();
  const hex = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!hex) {
    const channels = trimmed.match(/^rgba?\(([^)]+)\)$/i)?.[1]?.split(",").slice(0, 3).map((part) => part.trim());
    return channels?.length === 3 ? `rgba(${channels.join(", ")}, ${alpha})` : `rgba(96, 165, 250, ${alpha})`;
  }
  const raw = hex[1].length === 3
    ? hex[1].split("").map((char) => `${char}${char}`).join("")
    : hex[1];
  const red = Number.parseInt(raw.slice(0, 2), 16);
  const green = Number.parseInt(raw.slice(2, 4), 16);
  const blue = Number.parseInt(raw.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}
