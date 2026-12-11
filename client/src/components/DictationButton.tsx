import { Mic, MicOff } from "lucide-react";
import type { EmbeddedTerminalSession } from "../electron";
import { useDictation } from "../voice/DictationProvider";

type Props = {
  session: EmbeddedTerminalSession;
  // Whether the pane shows its tray right now: a collapsed or covered pane, or one in chat view, does not.
  trayShown: boolean;
  // Called before the click is applied: a minimized pane is brought back, or it would be muted at once.
  onBeforeToggle?: () => void;
  // Called once the click has been applied, so the room can put the keyboard in the tray [C13].
  onToggled?: () => void;
};

// The mic in an agent pane's title bar. It has one job: start or stop listening. Muted it is crossed out and grey;
// listening it turns red. A dot says the pane holds dictated text in a tray that is not showing.
export function DictationButton({ session, trayShown, onBeforeToggle, onToggled }: Props) {
  const { state, toggle } = useDictation();
  const pane = state.panes[session.id];
  const status = pane?.status ?? "muted";
  const listening = status === "loading" || status === "listening";
  // Ruling 44: while a send is out the mic cannot start, so nothing dictated in the meantime is lost.
  const sendingOut = Boolean(pane?.sending || pane?.pendingSend);
  const draftHidden = Boolean(pane?.draft.trim()) && !trayShown;
  // An open tray with nothing in it (just after the download, say) points at the mic as the way to start.
  const invite = trayShown && status === "muted" && !pane?.draft && !pane?.error;
  return (
    <button
      type="button"
      className="dictationButton"
      aria-pressed={listening}
      aria-label={`Dictation (${session.title})`}
      title={listening ? "Stop dictation" : "Start dictation"}
      disabled={session.status !== "running" || sendingOut}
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
