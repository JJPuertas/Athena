import { useLayoutEffect, useRef } from "react";
import type { EmbeddedTerminalSession } from "../electron";
import { isListening, type PaneDictation } from "../voice/dictation-state";
import { useDictationActions, useDictationPane } from "../voice/DictationProvider";
import {
  COMPACT_PANE_HEIGHT,
  DictationCpuBadge,
  DictationDownloadNotice,
  DictationErrorNotice,
  DictationReadyNotice,
  DictationStatus,
  ProvisionalLine,
  usePaneHeight,
} from "./DictationTray";

type Props = {
  session: EmbeddedTerminalSession;
  // Declining or stopping the download hands the keyboard back to the composer.
  onReturnKeyboard: () => void;
};

/** The strip shows while the pane does anything with dictation, or has something to say about it. */
export function dictationStripShown(pane: PaneDictation | undefined): pane is PaneDictation {
  return Boolean(pane && (pane.status !== "muted" || pane.sending || pane.error || pane.voiceReady));
}

// The chat view's strip, above the composer: the chat view has no tray, so this is where the pane says what
// dictation is doing. It is the tray's header and blocks (status, meter, download, errors, the grey words still
// being heard); the text itself lands in the composer. It follows its own pane only.
export function DictationStrip({ session, onReturnKeyboard }: Props) {
  const pane = useDictationPane(session.id);
  if (!dictationStripShown(pane)) return null;
  return <StripPanel pane={pane} paneId={session.id} onReturnKeyboard={onReturnKeyboard} />;
}

function StripPanel({ pane, paneId, onReturnKeyboard }: { pane: PaneDictation; paneId: string; onReturnKeyboard: () => void }) {
  const { confirmDownload, cancelDownload } = useDictationActions();
  const sectionRef = useRef<HTMLElement | null>(null);
  const progressCancelRef = useRef<HTMLButtonElement | null>(null);
  const focusProgressCancel = useRef(false);
  // A short pane gets the compact strip, at the height the tray goes compact.
  const paneHeight = usePaneHeight(sectionRef);
  const compact = paneHeight !== null && paneHeight < COMPACT_PANE_HEIGHT;
  const { status } = pane;
  const listening = isListening(pane);
  const working = listening || status === "finishing";
  const readyLine = pane.voiceReady && status === "muted";
  const hasNotice = status === "confirm-download" || status === "downloading" || Boolean(pane.error) || readyLine;
  // A short pane with nothing under way shows the notice alone: it says all there is, in the room there is.
  const showsHeader = !(compact && hasNotice && !working && !pane.sending);

  // Download hands the keyboard to the progress's Cancel, as in the tray.
  useLayoutEffect(() => {
    if (status === "downloading" && focusProgressCancel.current) {
      focusProgressCancel.current = false;
      progressCancelRef.current?.focus();
    }
  }, [status]);

  function cancelDownloadNow() {
    cancelDownload(paneId);
    onReturnKeyboard();
  }

  // While the pane dictates, nothing in here changes height: the status changes in place, the meter only scales and
  // the grey words keep the lines kept for them. So the composer below never moves. In a short pane it is one row:
  // the status, then the grey words on the same line.
  return (
    <section
      ref={sectionRef}
      className="dictationStrip"
      data-status={pane.sending ? "sending" : status}
      data-compact={compact ? "true" : undefined}
    >
      {showsHeader && (
        <div className="dictationHeader">
          <DictationStatus pane={pane} paneId={paneId} />
          {compact && working && <ProvisionalLine text={pane.provisional} />}
          <div className="dictationStripAside">
            <DictationCpuBadge pane={pane} />
            {listening && <span className="dictationHint">Click the mic to stop</span>}
          </div>
        </div>
      )}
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
      {!compact && working && <ProvisionalLine text={pane.provisional} />}
    </section>
  );
}
