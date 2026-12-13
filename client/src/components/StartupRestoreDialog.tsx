import { useEffect, useRef, useState } from "react";
import { History, X } from "lucide-react";
import { desktop, type WorkspacePath } from "../electron";
import type { ProjectEntry } from "../projects";
import { normalizeWorkspaceKey, workspaceDisplayName, workspaceKey } from "../workspace-utils";

export type StartupGroup = { project: WorkspacePath; count: number };

// Use the catalog's names and order. A removed project must never launch in
// the background just because its old directory still exists.
export function startupGroups(catalog: ProjectEntry[], pending: { workspace: string; count: number }[]): StartupGroup[] {
  const counts = new Map<string, number>();
  for (const { workspace, count } of pending) {
    const key = normalizeWorkspaceKey(workspace);
    counts.set(key, (counts.get(key) ?? 0) + count);
  }
  return catalog.flatMap(({ workspace: project }) => {
    const count = counts.get(workspaceKey(project));
    return count ? [{ project, count }] : [];
  });
}

function agentCount(count: number) {
  return count + (count === 1 ? " agent" : " agents");
}

export function StartupRestoreDialog({ groups, paused, onResume, onOpened, onClose }: {
  groups: StartupGroup[];
  paused: boolean;
  onResume: () => Promise<void>;
  onOpened: (project: WorkspacePath) => Promise<void>;
  onClose: (message?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stop = useRef(false);
  const [current, setCurrent] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [pending, setPending] = useState<StartupGroup[]>([]);
  const [error, setError] = useState("");
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  const remaining = pending.reduce((sum, group) => sum + group.count, 0);
  const busy = current !== null;
  const projects = groups.length + (groups.length === 1 ? " project" : " projects");

  useEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    panel.querySelector<HTMLButtonElement>(".ghostButton")?.focus();
    return () => panel.close();
  }, []);

  async function restoreAll() {
    if (busy) return;
    stop.current = false;
    setStopping(false);
    setCurrent(0);
    setError("");
    try {
      if (paused) await onResume();
      // Reuse the regular per-project memory limits and provider checks. A
      // missing folder or one failed group should not block other projects.
      let waitsLeft = 5;
      for (const [index, { project }] of groups.entries()) {
        if (stop.current) break;
        setCurrent(index);
        const restore = () => desktop.restoreEmbeddedTerminals([project.nativePath], true);
        try {
          for (let retry = 0; !stop.current; retry++) {
            const report = await restore();
            if (!report.inProgress && report.sessions.length) await onOpened(project);
            if (report.inProgress && retry < 5) {
              await new Promise(resolve => window.setTimeout(resolve, 750));
              continue;
            }
            // Heavyweight launches hold short memory reservations. Bound the
            // wait for the whole batch and never override admission limits.
            if (!report.unrestored.length || !report.unrestored.every(item => item.problem === "launch-deferred")
              || !waitsLeft || stop.current) break;
            waitsLeft--;
            setWaiting(true);
            await new Promise(resolve => window.setTimeout(resolve, 3200));
            setWaiting(false);
          }
        } catch (err) {
          console.warn("Could not restore a saved project.", err);
        }
      }
      const catalog = groups.map(({ project }) => ({ workspace: project, lastOpenedAt: null }));
      const left = startupGroups(catalog, await desktop.getPendingAgentRestores());
      if (left.length) setPending(left);
      else onClose("Restored " + agentCount(total));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCurrent(null);
    }
  }

  function stopAfterProject() {
    stop.current = true;
    setStopping(true);
  }

  return (
    <dialog ref={dialog} className="dialogPanel startupRestore" aria-labelledby="startupTitle" aria-describedby="startupMessage"
      onCancel={event => { event.preventDefault(); if (busy) stopAfterProject(); else onClose(); }}>
      {!busy && <button className="dialogClose" type="button" aria-label="Close" onClick={() => onClose()}><X size={15} /></button>}
      <strong id="startupTitle">
        <History size={21} aria-hidden="true" />
        {busy ? "Restoring agents…" : remaining ? "Restored " + (total - remaining) + " of " + agentCount(total) : "Restore " + agentCount(total) + "?"}
      </strong>
      {current !== null ? (
        <div role="status">
          <p id="startupMessage">{current + 1} of {projects} · {workspaceDisplayName(groups[current].project)}</p>
          <progress value={current || undefined} max={groups.length} aria-label="Projects processed" />
          {waiting && !stopping && <p>Waiting for memory to become available…</p>}
        </div>
      ) : remaining ? (
        <>
          <p id="startupMessage">{agentCount(remaining)} {remaining === 1 ? "is" : "are"} still saved. Open the following projects to retry.</p>
          <ul className="restoreDialogAgents">
            {pending.map(({ project, count }) => <li key={workspaceKey(project)}>
              <span className="restoreDialogAgent">{workspaceDisplayName(project)} · {agentCount(count)}</span>
              <span className="restoreDialogReason">{project.nativePath}</span>
            </li>)}
          </ul>
        </>
      ) : (
        <>
          <p id="startupMessage">{total === 1 ? "This agent was" : "These agents were"} open in {projects} when you last closed ATHENA. Restore now or open each project later.</p>
          {paused && <p className="dialogWarning">Restoration is paused. Restore all will resume it. You can also resume later in Settings → Workspace.</p>}
          {error && <p role="alert" className="dialogWarning">{error}</p>}
        </>
      )}
      {current !== null && (current < groups.length - 1 || waiting) && (
        <div className="dialogActions end">
          <button type="button" className="ghostButton" disabled={stopping} onClick={stopAfterProject}>
            {stopping ? "Stopping…" : "Stop after this project"}
          </button>
        </div>
      )}
      {!busy && (
        <div className="dialogActions end">
          {remaining ? <button className="primaryButton" type="button" onClick={() => onClose()}>Done</button> : (
            <div>
              <button className="ghostButton" type="button" onClick={() => onClose()}>Not now</button>
              <button className="primaryButton" type="button" onClick={() => void restoreAll()}>Restore all</button>
            </div>
          )}
        </div>
      )}
    </dialog>
  );
}
