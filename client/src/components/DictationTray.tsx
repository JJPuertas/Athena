import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Download, LoaderCircle, MicOff, TriangleAlert } from "lucide-react";
import type { EmbeddedTerminalSession } from "../electron";
import type { PaneDictation } from "../voice/dictation-state";
import { useDictation } from "../voice/DictationProvider";
import { peekLiveTerminal } from "./live-terminal";

type Props = {
  session: EmbeddedTerminalSession;
  pane: PaneDictation;
  // A click on the mic asks for the keyboard; the tray takes it as it is drawn and says so.
  focusRequest: number | null;
  onFocusHandled: () => void;
};

const METER_BARS = [0.5, 0.78, 1, 0.78, 0.5];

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
  const { subscribeLevel } = useDictation();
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
// it reaches the agent until Enter or Send.
export function DictationTray({ session, pane, focusRequest, onFocusHandled }: Props) {
  const { directory, downloadBytes, send, mute, setDraft, hideTray, clear, confirmDownload, cancelDownload } = useDictation();
  const sectionRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const caretRef = useRef<{ start: number; end: number; value: string } | null>(null);
  const progressLabelId = useId();
  const { status } = pane;
  const listening = status === "loading" || status === "listening";
  const working = listening || status === "finishing";
  const sendingOut = pane.sending || pane.pendingSend;

  // When the tray goes (sent, cleared) with the keyboard in it, the keyboard goes back to the agent's terminal.
  useLayoutEffect(() => () => {
    if (sectionRef.current?.contains(document.activeElement)) peekLiveTerminal(session.id)?.focus();
  }, [session.id]);

  useLayoutEffect(() => {
    if (focusRequest === null) return;
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
    onFocusHandled();
  }, [focusRequest]);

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

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send(session);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      // A download or a send under way stays in sight until it ends; only the keyboard goes back to the agent.
      if (status !== "downloading" && !sendingOut) {
        if (listening) mute(session.id, "user");
        if (status === "confirm-download") cancelDownload(session.id);
        hideTray(session.id);
      }
      peekLiveTerminal(session.id)?.focus();
    }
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
    <section ref={sectionRef} className="dictationTray" data-status={pane.sending ? "sending" : status}>
      <div className="dictationHeader">
        <div className="dictationStatus">
          {pane.sending ? (
            <><LoaderCircle size={13} className="spinning" aria-hidden="true" />Sending…</>
          ) : status === "listening" ? (
            <>
              <span className="dictationLiveDot" aria-hidden="true" />
              Listening
              {pane.startedAt !== null && <Elapsed since={pane.startedAt} />}
              <LevelMeter paneId={session.id} />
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
            <button type="button" className="primaryButton small" onClick={() => confirmDownload(session.id)}>
              <Download size={13} aria-hidden="true" />Download
            </button>
            <button type="button" className="ghostButton small" onClick={() => cancelDownload(session.id)}>Cancel</button>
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
            <button type="button" className="ghostButton small" onClick={() => cancelDownload(session.id)}>Cancel</button>
          </div>
        </div>
      )}
      {pane.error && (
        <div className="dictationError" role="alert">
          <TriangleAlert size={13} aria-hidden="true" />
          <span>{pane.error}</span>
        </div>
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
            onChange={(event) => setDraft(session.id, event.target.value)}
            onSelect={rememberCaret}
            onKeyDown={onKeyDown}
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
              <button type="button" className="ghostButton small quiet" disabled={!canClear} onClick={() => clear(session.id)}>
                Clear
              </button>
              <button type="button" className="primaryButton small" disabled={!canSend} onClick={() => send(session)}>
                Send <span aria-hidden="true">↵</span>
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
