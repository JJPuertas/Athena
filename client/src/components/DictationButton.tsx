import { useEffect, useRef } from "react";
import { Mic, MicOff } from "lucide-react";
import type { EmbeddedTerminalSession } from "../electron";
import { isListening } from "../voice/dictation-state";
import { useDictationActions, useDictationPane } from "../voice/DictationProvider";
import { dictationTrayShown, keyboardIsFree } from "./DictationTray";

type Props = {
  session: EmbeddedTerminalSession;
  // The pane shows its terminal view: not collapsed, not covered, not in chat view.
  paneShowsTerminal: boolean;
  // Called before the click is applied: a minimized pane is brought back, or it would be muted at once.
  onBeforeToggle?: () => void;
  // Called once the click has been applied, so the room can put the keyboard in the tray [C13].
  onToggled?: () => void;
};

// The mic in an agent pane's title bar. It has one job: start or stop listening. Muted it is crossed out and grey;
// listening it turns red. A dot says the pane holds dictated text in a tray that is not showing.
export function DictationButton({ session, paneShowsTerminal, onBeforeToggle, onToggled }: Props) {
  const { toggle, mute } = useDictationActions();
  const pane = useDictationPane(session.id);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const status = pane?.status ?? "muted";
  const listening = isListening(pane);
  const finishing = status === "finishing";
  // Ruling 44: while a send is out the mic cannot start, so nothing dictated in the meantime is lost.
  const sendingOut = Boolean(pane?.sending || pane?.pendingSend);
  const trayShown = dictationTrayShown(pane, paneShowsTerminal);
  const draftHidden = Boolean(pane?.draft.trim()) && !trayShown;
  // Just after the download the mic is ringed: it is the way to start (Ruling 47).
  const invite = Boolean(pane?.voiceReady) && status === "muted";

  // The pane can still be mounted below the fold of a crowded grid. Stop when its live indicator disappears.
  useEffect(() => {
    const button = buttonRef.current;
    if (!listening || !button) return;
    const visibility = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting) mute(session.id, "hidden");
    });
    visibility.observe(button);
    return () => visibility.disconnect();
  }, [listening, mute, session.id]);

  // A download that finished while its tray was out of sight leaves the keyboard on the mic, unless it is in use.
  const previousStatus = useRef(status);
  useEffect(() => {
    const before = previousStatus.current;
    previousStatus.current = status;
    if (before === "downloading" && status === "muted" && !trayShown && keyboardIsFree()) buttonRef.current?.focus();
  }, [status, trayShown]);

  return (
    <button
      ref={buttonRef}
      type="button"
      className="dictationButton"
      aria-pressed={listening}
      aria-label={`Dictation (${session.title})`}
      title={listening ? "Stop dictation" : finishing ? "Finishing…" : "Start dictation"}
      disabled={session.status !== "running" || sendingOut || finishing}
      data-state={status}
      data-draft={draftHidden ? "true" : undefined}
      data-invite={invite ? "true" : undefined}
      onClick={async () => {
        onBeforeToggle?.();
        await toggle(session);
        onToggled?.();
      }}
    >
      {listening ? <Mic size={14} aria-hidden="true" /> : <MicOff size={14} aria-hidden="true" />}
    </button>
  );
}
