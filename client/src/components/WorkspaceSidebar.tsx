import { useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, FolderPlus, LayoutGrid, Pencil, X, XCircle } from "lucide-react";
import type { EmbeddedTerminalSession, WorkspacePath } from "../electron";
import type { SessionAttention, WorkspaceAttention } from "../workspace-attention";
import { workspaceDisplayName, workspaceKey } from "../workspace-utils";
import { AgentGlyph } from "./AgentGlyph";
import {
  runningSessionsByWorkspace,
  workspaceMenuAnchor,
  WorkspaceActivity,
  WorkspaceContextMenu,
  type WorkspaceMenuAnchor,
} from "./workspace-ui";

// The left rail: the projects screen, the open workspaces with their running panes, and Add / New folder.
export function WorkspaceSidebar({
  workspaces,
  activeWorkspace,
  projectsActive,
  terminalSessions,
  attentionByWorkspace = {},
  sessionAttention = {},
  onShowProjects,
  onSelect,
  onSelectSession,
  onClose,
  onAdd,
  onCreate,
  onRename,
  onOpenInFiles,
}: {
  workspaces: WorkspacePath[];
  activeWorkspace: WorkspacePath | null;
  // The projects screen is showing: "Projects" is the current item, not the active workspace.
  projectsActive: boolean;
  terminalSessions: EmbeddedTerminalSession[];
  attentionByWorkspace?: Record<string, WorkspaceAttention>;
  sessionAttention?: SessionAttention;
  onShowProjects: () => void;
  onSelect: (workspace: WorkspacePath) => void;
  onSelectSession: (session: EmbeddedTerminalSession) => void;
  onClose: (workspace: WorkspacePath) => void;
  onAdd: () => Promise<void>;
  onCreate: () => Promise<void>;
  onRename: (workspace: WorkspacePath) => void;
  onOpenInFiles: (workspace: WorkspacePath) => void;
}) {
  const [menu, setMenu] = useState<{ workspace: WorkspacePath; anchor: WorkspaceMenuAnchor } | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const activeKey = activeWorkspace && !projectsActive ? workspaceKey(activeWorkspace) : null;
  const runningByWorkspace = useMemo(() => runningSessionsByWorkspace(terminalSessions), [terminalSessions]);

  // Keep the active workspace visible when it changes (shortcut, palette, notification click).
  useEffect(() => {
    if (!activeKey) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-workspace-key="${CSS.escape(activeKey)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [activeKey]);

  return (
    <nav className="workspaceSidebar" aria-label="Workspaces">
      <div className="sidebarTop">
        <button
          type="button"
          className={projectsActive ? "sidebarProjects active" : "sidebarProjects"}
          aria-current={projectsActive ? "page" : undefined}
          onClick={onShowProjects}
          title="All projects"
        >
          <LayoutGrid size={15} />
          <span>Projects</span>
        </button>
      </div>
      <ul className="sidebarWorkspaceList" ref={listRef} aria-label="Open workspaces">
        {workspaces.map((workspace) => {
          const key = workspaceKey(workspace);
          const active = key === activeKey;
          const sessions = runningByWorkspace.get(key) ?? [];
          const running = sessions.length;
          const attention = active ? undefined : attentionByWorkspace[key];
          const name = workspaceDisplayName(workspace);
          return (
            <li
              key={workspace.nativePath}
              data-workspace-key={key}
              className={[
                "sidebarWorkspace",
                active ? "active" : "",
                attention ? `hasAttention ${attention.kind}` : "",
              ].filter(Boolean).join(" ")}
            >
              <div
                className="sidebarWorkspaceRow"
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ workspace, anchor: workspaceMenuAnchor(event) });
                }}
                onAuxClick={(event) => {
                  // Middle-click closes, like the tabs did.
                  if (event.button !== 1) return;
                  event.preventDefault();
                  onClose(workspace);
                }}
              >
                <button
                  type="button"
                  className="sidebarWorkspaceMain"
                  aria-current={active ? "true" : undefined}
                  onClick={() => onSelect(workspace)}
                  title={`${name}\n${workspace.nativePath}\n${running} running`}
                >
                  <span className="sidebarWorkspaceName">{name}</span>
                  <WorkspaceActivity running={running} attention={attention} live={active} />
                </button>
                <button
                  type="button"
                  className="sidebarWorkspaceClose"
                  aria-label={`Close ${name}`}
                  title={running > 0 ? `Close ${name} and stop its ${running} terminal${running === 1 ? "" : "s"}` : `Close ${name}`}
                  onClick={() => onClose(workspace)}
                >
                  <X size={13} />
                </button>
              </div>
              {sessions.length > 0 && (
                <ul className="sidebarSessions" aria-label={`Panes in ${name}`}>
                  {sessions.map((session) => {
                    const paneAttention = sessionAttention[session.id];
                    const state = paneAttention ? (paneAttention.kind === "action" ? "needs input" : "done") : null;
                    return (
                      <li key={session.id}>
                        <button
                          type="button"
                          className="sidebarSession"
                          onClick={() => onSelectSession(session)}
                          aria-label={state ? `${session.title} (${state})` : session.title}
                          title={state ? `${session.title}: ${state}` : `Show ${session.title}`}
                        >
                          <AgentGlyph kind={session.kind} size="small" />
                          <span className="sidebarSessionTitle">{session.title}</span>
                          {paneAttention && <i className={`sidebarSessionAttention ${paneAttention.kind}`} aria-hidden="true" />}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
        {workspaces.length === 0 && (
          <li className="sidebarEmpty">No workspace open. Pick one from Projects, or add a folder.</li>
        )}
      </ul>
      <div className="sidebarActions">
        <button type="button" className="sidebarAction" onClick={() => void onAdd()} title="Add an existing folder as a workspace">
          <FolderOpen size={14} /> Add
        </button>
        <button type="button" className="sidebarAction" onClick={() => void onCreate()} title="Create a new folder and add it as a workspace">
          <FolderPlus size={14} /> New folder
        </button>
      </div>
      {menu && (
        <WorkspaceContextMenu
          anchor={menu.anchor}
          label={`${workspaceDisplayName(menu.workspace)} actions`}
          onClose={() => setMenu(null)}
          items={[
            { id: "files", label: "Open in file manager", icon: <FolderOpen size={14} />, run: () => onOpenInFiles(menu.workspace) },
            { id: "rename", label: "Rename…", icon: <Pencil size={14} />, run: () => onRename(menu.workspace) },
            { id: "close", label: "Close workspace", icon: <XCircle size={14} />, danger: true, separatorBefore: true, run: () => onClose(menu.workspace) },
          ]}
        />
      )}
    </nav>
  );
}
