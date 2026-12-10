import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import type { RestoreNotice } from "../restore-notice";

// Saved agents of the project just opened did not come back (its folder is not there, or they could not start).
// They stay saved whatever is picked: Retry tries again, Cancel (also Escape, the backdrop and the close button)
// keeps them for the next time the project is opened, Forget drops them. While the dialog waits for a folder, the
// App looks for it on its own and closes the dialog once the agents are back.
export function RestoreDialog({
  notice,
  busy,
  onRetry,
  onCancel,
  onForget,
}: {
  notice: RestoreNotice;
  busy: boolean;
  onRetry: () => void;
  onCancel: () => void;
  onForget: () => void;
}) {
  const retryRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    retryRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return (
    <div className="dialogBackdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="dialogPanel narrow" role="alertdialog" aria-modal="true" aria-labelledby="restoreDialogTitle" aria-describedby="restoreDialogMessage">
        <button className="dialogClose" type="button" aria-label="Close" onClick={onCancel}><X size={15} /></button>
        <strong id="restoreDialogTitle">{notice.title}</strong>
        <p id="restoreDialogMessage">{notice.message}</p>
        <ul className="restoreDialogAgents" aria-label="Saved agents">
          {notice.agents.map((agent) => (
            <li key={agent.id}>
              <span className="restoreDialogAgent">{agent.title}</span>
              <span className="restoreDialogReason">{agent.reason}</span>
            </li>
          ))}
        </ul>
        {notice.waitsForFolder ? <p className="restoreDialogWaiting" role="status">Looking for the folder every few seconds…</p> : null}
        <div className="dialogActions">
          <button className="dangerButton" type="button" onClick={onForget}>Forget</button>
          <div>
            <button className="ghostButton" type="button" onClick={onCancel}>Cancel</button>
            <button ref={retryRef} className="primaryButton" type="button" disabled={busy} onClick={onRetry}>
              {busy ? "Retrying…" : "Retry"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
