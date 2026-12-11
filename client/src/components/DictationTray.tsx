import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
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

// Decimal units, like the sizes the download reports (3.6 GB).
function formatSize(bytes: number): string {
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

function TrayPanel({ session, pane, focusRequest, onFocusHandled }: {
  session: EmbeddedTerminalSession;
  pane: PaneDictation;
  focusRequest: number | null;
  onFocusHandled: () => void;
}) {
  const { send, mute, setDraft, hideTray, clear, confirmDownload, cancelDownload } = useDictationActions();
  const directory = useDictationSelector((snapshot) => snapshot.components.directory);
  const downloadBytes = useDictationSelector((snapshot) => snapshot.components.downloadBytes);
  const sectionRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const progressCancelRef = useRef<HTMLButtonElement | null>(null);
  const caretRef = useRef<{ start: number; end: number; value: string } | null>(null);
  // Set by Send, Clear and declining the download: when the tray then goes, the keyboard goes back to the agent.
  const leaving = useRef(false);
  const focusProgressCancel = useRef(false);
  const previousStatus = useRef(pane.status);
  const progressLabelId = useId();
  const paneId = session.id;
  const { status } = pane;
  const listening = isListening(pane);
  const working = listening || status === "finishing";
  const sendingOut = pane.sending || pane.pendingSend;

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
    if (before === "downloading" && status === "muted" && pane.voiceReady && (inTray || keyboardIsFree())) {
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
    if (pane.draft !== "") textareaRef.current?.focus();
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

  // While the download is asked about or under way there is nothing to write yet, unless the pane already held text.
  const showsDraft = (status !== "confirm-download" && status !== "downloading") || pane.draft !== "";
  const canSend = !sendingOut
    && !(status === "finishing" && pane.sendAfterFinish)
    && (working || ((status === "muted" || status === "error") && pane.draft.trim() !== ""));
  const canClear = (status === "muted" || status === "error") && !sendingOut && (pane.draft !== "" || Boolean(pane.error));
  const download = pane.download ?? { done: 0, total: 0 };
  const total = download.total || downloadBytes;
  const percent = total > 0 ? Math.min(100, Math.floor((download.done / total) * 100)) : 0;

  return (
    <section ref={sectionRef} className="dictationTray" data-status={pane.sending ? "sending" : status} onKeyDown={onTrayKeyDown}>
      <div className="dictationHeader">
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
        {pane.cpuMode && (status === "listening" || status === "finishing") && (
          <span className="dictationBadge">CPU mode (slower)</span>
        )}
      </div>

      {status === "confirm-download" && (
        <div className="dictationNotice">
          <p>
            Dictation needs a one-time download of about {formatSize(downloadBytes)} (speech model and NVIDIA libraries).
            {" "}It is saved in <code>{directory}</code> and never leaves this computer.
          </p>
          <div className="dictationNoticeActions">
            <button
              type="button"
              className="primaryButton small"
              onClick={() => {
                focusProgressCancel.current = true;
                confirmDownload(paneId);
              }}
            >
              <Download size={13} aria-hidden="true" />Download
            </button>
            <button type="button" className="ghostButton small" onClick={cancelDownloadNow}>Cancel</button>
          </div>
        </div>
      )}
      {status === "downloading" && (
        <div className="dictationNotice">
          <p id={progressLabelId}>
            {`Downloading voice components… ${percent}% (${formatSize(download.done)} of ${formatSize(total)})`}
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
            <button ref={progressCancelRef} type="button" className="ghostButton small" onClick={cancelDownloadNow}>Cancel</button>
          </div>
        </div>
      )}
      {pane.error && (
        <div className="dictationError" role="alert">
          <TriangleAlert size={13} aria-hidden="true" />
          <span>{pane.error}</span>
        </div>
      )}
      {pane.voiceReady && status === "muted" && (
        <p className="dictationReady">
          <CircleCheck size={13} aria-hidden="true" />Voice is ready. Click the mic to start.
        </p>
      )}

      {showsDraft && (
        <>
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
          {working && (
            <p className="dictationProvisional"><span>{pane.provisional}</span></p>
          )}
          <div className="dictationFooter">
            <p className="dictationHint">
              {listening
                ? "Click the mic to stop"
                : <><kbd>Enter</kbd> sends to {session.title} · <kbd>Shift+Enter</kbd> new line · <kbd>Esc</kbd> hides</>}
            </p>
            <div className="dictationActions">
              <button type="button" className="ghostButton small quiet" disabled={!canClear} onClick={clearNow}>
                Clear
              </button>
              <button type="button" className="primaryButton small" disabled={!canSend} onClick={sendNow}>
                Send <span aria-hidden="true">↵</span>
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
