import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { CircleCheck, Download, LoaderCircle, MicOff, TriangleAlert } from "lucide-react";
import type { EmbeddedTerminalSession } from "../electron";
import { isListening, type PaneDictation } from "../voice/dictation-state";
import { useDictationActions, useDictationPane, useDictationSelector } from "../voice/DictationProvider";
import { peekLiveTerminal } from "./live-terminal";

type Props = {
  session: EmbeddedTerminalSession;
  // The pane shows its terminal view: not collapsed, not covered, not in chat view.
  paneShowsTerminal: boolean;
  // A click on the mic asks for the keyboard; the tray takes it as it is drawn and says so.
  focusRequest: number | null;
  onFocusHandled: () => void;
};

const METER_BARS = [0.5, 0.78, 1, 0.78, 0.5];

/** The tray belongs to the terminal view, and is open (a download under way keeps it in sight). */
export function dictationTrayShown(pane: PaneDictation | undefined, paneShowsTerminal: boolean): boolean {
  return paneShowsTerminal && Boolean(pane && (pane.trayOpen || pane.status === "downloading"));
}

/** Nothing has the keyboard: the element that had it went away. Then dictation may place it. */
export function keyboardIsFree(): boolean {
  const active = document.activeElement;
  return !active || active === document.body;
}

// Decimal units, like the sizes the download reports (3.6 GB). Settings › Dictation shows the size on disk with it.
export function formatVoiceSize(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="dictationElapsed">{formatElapsed(now - since)}</span>;
}

// The microphone level, drawn straight onto the bars every frame: React never re-renders for it, and the bars only
// scale, so the tray never changes height [C12].
function LevelMeter({ paneId }: { paneId: string }) {
  const { subscribeLevel } = useDictationActions();
  const meterRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const bars = Array.from(meterRef.current?.children ?? []) as HTMLElement[];
    let latest = 0;
    let shown = 0;
    let frame = 0;
    const unsubscribe = subscribeLevel(paneId, (level) => {
      // Peak amplitude to a 0..1 scale over the last 48 dB, which is where speech lives.
      const db = 20 * Math.log10(Math.max(level, 1e-5));
      latest = Math.min(1, Math.max(0, (db + 54) / 48));
    });
    const draw = () => {
      shown += (latest - shown) * (latest > shown ? 0.45 : 0.08);
      bars.forEach((bar, index) => {
        bar.style.transform = `scaleY(${Math.max(0.18, shown * METER_BARS[index])})`;
      });
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return () => {
      unsubscribe();
      window.cancelAnimationFrame(frame);
    };
  }, [paneId, subscribeLevel]);
  return (
    <span className="dictationMeter" ref={meterRef} aria-hidden="true">
      {METER_BARS.map((_, index) => <i key={index} />)}
    </span>
  );
}

// The tray at the foot of an agent pane in terminal view: what was dictated, to read, correct and send. Nothing in
// it reaches the agent until Enter or Send. It follows its own pane only, so other panes' dictation never
// re-renders it.
export function DictationTray({ session, paneShowsTerminal, focusRequest, onFocusHandled }: Props) {
  const pane = useDictationPane(session.id);
  const shown = dictationTrayShown(pane, paneShowsTerminal);
  // A request for a tray that is not drawn is dropped; a drawn one takes it in TrayPanel.
  useEffect(() => {
    if (focusRequest !== null && !shown) onFocusHandled();
  }, [focusRequest, shown]);
  if (!shown || !pane) return null;
  return <TrayPanel session={session} pane={pane} focusRequest={focusRequest} onFocusHandled={onFocusHandled} />;
}

// Below this pane height the tray goes compact: the status joins the footer and the grey line keeps one line, so
// the text box, the grey line and Send all fit in half the pane (205 px is the smallest pane). Above it the full
// tray's minimum (header, one line of text, two grey lines, footer, a notice block) fits in half.
export const COMPACT_PANE_HEIGHT = 320;
const DRAFT_MIN_LINES = 3;
const DRAFT_MAX_LINES = 6;

/** The height of the agent pane the element sits in, kept current as the pane is resized; null until measured. */
export function usePaneHeight(elementRef: { current: HTMLElement | null }): number | null {
  const [paneHeight, setPaneHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const paneElement = elementRef.current?.closest<HTMLElement>("[data-pane-id]");
    if (!paneElement) return undefined;
    const measure = () => setPaneHeight(Math.round(paneElement.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(paneElement);
    return () => observer.disconnect();
  }, []);
  return paneHeight;
}

// The words still being heard, in the height kept for them. Longer than that, they give up their start: an ellipsis,
// then the newest words that fit, cut at a word. The chat view's strip shows them the same way.
export function ProvisionalLine({ text }: { text: string }) {
  const lineRef = useRef<HTMLParagraphElement | null>(null);
  useLayoutEffect(() => {
    const line = lineRef.current;
    if (!line) return undefined;
    const fits = () => line.scrollHeight <= line.clientHeight + 1;
    const fit = () => {
      line.textContent = text;
      if (fits()) return;
      let low = 0;
      let high = text.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        line.textContent = `…${text.slice(middle).trimStart()}`;
        if (fits()) high = middle;
        else low = middle + 1;
      }
      let start = low;
      while (start > 0 && start < text.length && !/\s/.test(text[start - 1])) start += 1;
      // A long URL or identifier can occupy the whole line. Keep its tail and avoid splitting a surrogate pair.
      if (!text.slice(start).trim()) start = low + (/[\uDC00-\uDFFF]/.test(text[low] ?? "") ? 1 : 0);
      line.textContent = `…${text.slice(start).trimStart()}`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(line);
    return () => observer.disconnect();
  }, [text]);
  return <p className="dictationProvisional" ref={lineRef} />;
}

// The pieces the tray and the chat view's strip share, so the two always read the same.

/** What dictation is doing in this pane: sending, listening (time and level), loading, finishing or muted. */
export function DictationStatus({ pane, paneId }: { pane: PaneDictation; paneId: string }) {
  const { status } = pane;
  return (
    <div className="dictationStatus">
      {pane.sending ? (
        <><LoaderCircle size={13} className="spinning" aria-hidden="true" />Sending…</>
      ) : status === "listening" ? (
        <>
          <span className="dictationLiveDot" aria-hidden="true" />
          Listening
          {pane.startedAt !== null && <Elapsed since={pane.startedAt} />}
          <LevelMeter paneId={paneId} />
        </>
      ) : status === "loading" ? (
        <><LoaderCircle size={13} className="spinning" aria-hidden="true" />Loading voice model…</>
      ) : status === "finishing" ? (
        <><LoaderCircle size={13} className="spinning" aria-hidden="true" />Finishing…</>
      ) : (
        <><MicOff size={13} aria-hidden="true" />Dictation · muted</>
      )}
    </div>
  );
}

/** Without a graphics card the voice process runs on the processor, and says so while it works. */
export function DictationCpuBadge({ pane }: { pane: PaneDictation }) {
  if (!pane.cpuMode || (pane.status !== "listening" && pane.status !== "finishing")) return null;
  return <span className="dictationBadge">CPU mode (slower)</span>;
}

/** The one-time download: the question first, then its progress. Nothing for any other status. */
export function DictationDownloadNotice({ pane, onDownload, onCancel, cancelRef }: {
  pane: PaneDictation;
  onDownload: () => void;
  onCancel: () => void;
  // The progress's Cancel, which takes the keyboard once Download is clicked.
  cancelRef?: Ref<HTMLButtonElement>;
}) {
  const directory = useDictationSelector((snapshot) => snapshot.components.directory);
  const downloadBytes = useDictationSelector((snapshot) => snapshot.components.downloadBytes);
  const progressLabelId = useId();
  if (pane.status === "confirm-download") {
    return (
      <div className="dictationNotice">
        <p>
          Dictation needs a one-time download of about {formatVoiceSize(downloadBytes)} (speech model and NVIDIA libraries).
          {" "}It is saved in <code>{directory}</code> and never leaves this computer.
        </p>
        <div className="dictationNoticeActions">
          <button type="button" className="primaryButton small" onClick={onDownload}>
            <Download size={13} aria-hidden="true" />Download
          </button>
          <button type="button" className="ghostButton small" onClick={onCancel}>Cancel</button>
        </div>
      </div>
    );
  }
  if (pane.status !== "downloading") return null;
  const download = pane.download ?? { done: 0, total: 0 };
  const total = download.total || downloadBytes;
  const percent = total > 0 ? Math.min(100, Math.floor((download.done / total) * 100)) : 0;
  return (
    <div className="dictationNotice">
      <p id={progressLabelId}>
        {`Downloading voice components… ${percent}% (${formatVoiceSize(download.done)} of ${formatVoiceSize(total)})`}
      </p>
      <div className="dictationNoticeActions">
        <div
          className="dictationProgress"
          role="progressbar"
          aria-labelledby={progressLabelId}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
        <button ref={cancelRef} type="button" className="ghostButton small" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

export function DictationErrorNotice({ message }: { message: string }) {
  return (
    <div className="dictationError" role="alert">
      <TriangleAlert size={13} aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

/** After the download: what to do next (Ruling 47). */
export function DictationReadyNotice() {
  return (
    <p className="dictationReady">
      <CircleCheck size={13} aria-hidden="true" />Voice is ready. Click the mic to start.
    </p>
  );
}

function TrayPanel({ session, pane, focusRequest, onFocusHandled }: {
  session: EmbeddedTerminalSession;
  pane: PaneDictation;
  focusRequest: number | null;
  onFocusHandled: () => void;
}) {
  const { send, mute, setDraft, hideTray, clear, confirmDownload, cancelDownload } = useDictationActions();
  const sectionRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const progressCancelRef = useRef<HTMLButtonElement | null>(null);
  const caretRef = useRef<{ start: number; end: number; value: string } | null>(null);
  // Set by Send, Clear and declining the download: when the tray then goes, the keyboard goes back to the agent.
  const leaving = useRef(false);
  const focusProgressCancel = useRef(false);
  const previousStatus = useRef(pane.status);
  const frozenDraftHeight = useRef<number | null>(null);
  // Ruling 48: the tray takes at most half its pane; a short pane gets the compact layout.
  const paneHeight = usePaneHeight(sectionRef);
  const paneId = session.id;
  const { status } = pane;
  const listening = isListening(pane);
  const working = listening || status === "finishing";
  const sendingOut = pane.sending || pane.pendingSend;
  const compact = paneHeight !== null && paneHeight < COMPACT_PANE_HEIGHT;
  // In a short pane reserve the space for the question and its actions. The draft stays in the pane state.
  const installing = status === "confirm-download" || status === "downloading";
  const showsDraft = !installing || (!compact && pane.draft !== "");

  // Ruling 48: while the pane dictates, the box keeps the height it had and scrolls, so the tray, and the terminal
  // above it, never move. Otherwise it fits its text between three and six lines; the cap may still squeeze it.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (working) {
      if (frozenDraftHeight.current === null) {
        frozenDraftHeight.current = textarea.getBoundingClientRect().height;
        textarea.style.height = `${frozenDraftHeight.current}px`;
      }
      return;
    }
    frozenDraftHeight.current = null;
    const fit = () => {
      const style = getComputedStyle(textarea);
      const line = parseFloat(style.lineHeight);
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      const scrollTop = textarea.scrollTop;
      textarea.style.height = "0px";
      const content = textarea.scrollHeight + border;
      const wanted = Math.min(Math.max(content, DRAFT_MIN_LINES * line + padding + border), DRAFT_MAX_LINES * line + padding + border);
      textarea.style.height = `${wanted}px`;
      textarea.scrollTop = scrollTop;
    };
    fit();
    let width = textarea.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === textarea.clientWidth) return;
      width = textarea.clientWidth;
      fit();
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [pane.draft, working, showsDraft]);

  useLayoutEffect(() => {
    if (focusRequest === null) return;
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
    onFocusHandled();
  }, [focusRequest]);

  // The download flow keeps the keyboard with it: Download hands it to the progress's Cancel, and a finished download
  // to the text box, unless the user took it elsewhere meanwhile.
  useLayoutEffect(() => {
    const before = previousStatus.current;
    previousStatus.current = status;
    if (status === "downloading" && focusProgressCancel.current) {
      focusProgressCancel.current = false;
      progressCancelRef.current?.focus();
    }
    const inTray = sectionRef.current?.contains(document.activeElement) ?? false;
    if ((before === "downloading" || before === "confirm-download") && status === "muted"
        && (pane.voiceReady || pane.draft !== "") && (inTray || keyboardIsFree())) {
      textareaRef.current?.focus();
    }
  }, [status]);

  // A failed send keeps the tray, so there is nothing to leave; a new dictation starts over.
  useLayoutEffect(() => {
    if (pane.error || listening) leaving.current = false;
  }, [pane.error, listening]);

  // When the tray goes after Send, Clear or declining the download, and the pane's terminal is still on screen, the
  // keyboard goes back to it. Measured a frame later, once the room has settled; a user who already moved the
  // keyboard keeps it where it is.
  useLayoutEffect(() => () => {
    if (!leaving.current) return;
    window.requestAnimationFrame(() => {
      if (!keyboardIsFree()) return;
      const live = peekLiveTerminal(paneId);
      const element = live?.terminal.element;
      if (live && element?.isConnected && element.getClientRects().length > 0) live.focus();
    });
  }, [paneId]);

  // Dictated text is always added at the end. If the user was typing elsewhere in the box, the caret stays where it
  // was instead of jumping to the end; if it was at the end, it follows the text, and the box scrolls with it.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const before = caretRef.current;
    if (before && before.value !== pane.draft && pane.draft.startsWith(before.value)) {
      if (document.activeElement === textarea && before.end < before.value.length) {
        textarea.setSelectionRange(before.start, before.end);
      } else {
        textarea.scrollTop = textarea.scrollHeight;
      }
    }
    caretRef.current = { start: textarea.selectionStart, end: textarea.selectionEnd, value: textarea.value };
  }, [pane.draft]);

  const rememberCaret = () => {
    const textarea = textareaRef.current;
    if (textarea) caretRef.current = { start: textarea.selectionStart, end: textarea.selectionEnd, value: textarea.value };
  };

  function sendNow() {
    leaving.current = true;
    send(session);
  }

  function clearNow() {
    leaving.current = true;
    clear(paneId);
  }

  // Declining (or stopping) the download: an empty tray goes with it, and the keyboard goes back to the agent;
  // a tray that holds text stays, with the keyboard in its box.
  function cancelDownloadNow() {
    if (pane.draft === "") leaving.current = true;
    cancelDownload(paneId);
  }

  function onDraftKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    sendNow();
  }

  // Esc anywhere in the tray. A download, a send under way or a send waiting for the last words stays in sight
  // until it ends, so its outcome is seen; only the keyboard goes back to the agent.
  function onTrayKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (status !== "downloading" && !sendingOut && !pane.sendAfterFinish) {
      if (listening) mute(paneId, "user");
      if (status === "confirm-download") cancelDownload(paneId);
      hideTray(paneId);
    }
    peekLiveTerminal(paneId)?.focus();
  }

  const canSend = !sendingOut
    && !(status === "finishing" && pane.sendAfterFinish)
    && (working || ((status === "muted" || status === "error") && pane.draft.trim() !== ""));
  const canClear = (status === "muted" || status === "error") && !sendingOut && (pane.draft !== "" || Boolean(pane.error));

  const statusLine = (
    <>
      <DictationStatus pane={pane} paneId={paneId} />
      <DictationCpuBadge pane={pane} />
    </>
  );
  // Compact, the status takes the hint's place in the footer; without a footer (the download question) it stays
  // on top.
  const statusInFooter = compact && showsDraft;
  const readyLine = pane.voiceReady && status === "muted";
  const hasNotice = status === "confirm-download" || status === "downloading" || Boolean(pane.error) || readyLine;

  return (
    <section
      ref={sectionRef}
      className="dictationTray"
      data-status={pane.sending ? "sending" : status}
      data-compact={compact ? "true" : undefined}
      style={paneHeight !== null ? { maxHeight: `${Math.floor(paneHeight / 2)}px` } : undefined}
      onKeyDown={onTrayKeyDown}
    >
      {!statusInFooter && !(compact && installing) && <div className="dictationHeader">{statusLine}</div>}

      {/* Under the half-pane cap the text box gives way first (down to one line), then the notices scroll; the
          a compact error takes the grey line’s place. */}
      {hasNotice && (
        <div className="dictationNotices">
          <DictationDownloadNotice
            pane={pane}
            cancelRef={progressCancelRef}
            onDownload={() => {
              focusProgressCancel.current = true;
              confirmDownload(paneId);
            }}
            onCancel={cancelDownloadNow}
          />
          {pane.error && <DictationErrorNotice message={pane.error} />}
          {readyLine && <DictationReadyNotice />}
        </div>
      )}

      {showsDraft && (
        <textarea
          ref={textareaRef}
          className="dictationDraft"
          rows={3}
          value={pane.draft}
          readOnly={sendingOut}
          aria-label={`Dictation (${session.title})`}
          onChange={(event) => setDraft(paneId, event.target.value)}
          onSelect={rememberCaret}
          onKeyDown={onDraftKeyDown}
        />
      )}
      {showsDraft && working && !(compact && pane.error) && <ProvisionalLine text={pane.provisional} />}

      {showsDraft && (
        <div className="dictationFooter">
          {statusInFooter ? (
            <div className="dictationFooterStatus">{statusLine}</div>
          ) : (
            <p className="dictationHint">
              {listening
                ? "Click the mic to stop"
                : <><kbd>Enter</kbd> sends to {session.title} · <kbd>Shift+Enter</kbd> new line · <kbd>Esc</kbd> hides</>}
            </p>
          )}
          <div className="dictationActions">
            <button type="button" className="ghostButton small quiet" disabled={!canClear} onClick={clearNow}>
              Clear
            </button>
            <button type="button" className="primaryButton small" disabled={!canSend} onClick={sendNow}>
              Send <span aria-hidden="true">↵</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
