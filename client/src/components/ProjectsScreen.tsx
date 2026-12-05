import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { FolderOpen, FolderPlus, MoreHorizontal, Pencil, XCircle } from "lucide-react";
import type { EmbeddedTerminalSession, WorkspacePath } from "../electron";
import { sortProjects, type ProjectEntry } from "../projects";
import { formatRelativeTime } from "../session-utils";
import type { WorkspaceAttention } from "../workspace-attention";
import { workspaceDisplayName, workspaceKey } from "../workspace-utils";
import {
  runningSessionsByWorkspace,
  workspaceMenuAnchor,
  workspaceMenuAnchorBelow,
  WorkspaceActivity,
  WorkspaceContextMenu,
  type WorkspaceMenuAnchor,
} from "./workspace-ui";

// Relative times ("3 min ago") are refreshed while the screen stays open.
const clockTickMs = 60_000;

// What Athena shows at launch: every project, most recently opened first, one click from its Command Room.
export function ProjectsScreen({
  projects,
  terminalSessions,
  attentionByWorkspace = {},
  now: fixedNow,
  emptyMark,
  onOpen,
  onAdd,
  onCreate,
  onRename,
  onOpenInFiles,
  onRemove,
}: {
  projects: ProjectEntry[];
  terminalSessions: EmbeddedTerminalSession[];
  attentionByWorkspace?: Record<string, WorkspaceAttention>;
  // Fixed clock for tests and screenshots.
  now?: number;
  emptyMark?: ReactNode;
  onOpen: (workspace: WorkspacePath) => void;
  onAdd: () => Promise<void>;
  onCreate: () => Promise<void>;
  onRename: (workspace: WorkspacePath) => void;
  onOpenInFiles: (workspace: WorkspacePath) => void;
  onRemove: (workspace: WorkspacePath) => void;
}) {
  const [menu, setMenu] = useState<{ workspace: WorkspacePath; anchor: WorkspaceMenuAnchor } | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const now = fixedNow ?? clock;
  const sorted = useMemo(() => sortProjects(projects), [projects]);
  const runningByWorkspace = useMemo(() => runningSessionsByWorkspace(terminalSessions), [terminalSessions]);
  const headingId = useId();

  useEffect(() => {
    if (fixedNow !== undefined) return undefined;
    const timer = window.setInterval(() => setClock(Date.now()), clockTickMs);
    return () => window.clearInterval(timer);
  }, [fixedNow]);

  return (
    <section className="projectsScreen" aria-labelledby={headingId}>
      <div className="projectsInner">
        <header className="projectsHeader">
          <div className="projectsHeading">
            <h2 id={headingId}>Projects</h2>
            {sorted.length > 0 && <p>Pick a folder to work in. Its saved panes come back when it opens.</p>}
          </div>
          {sorted.length > 0 && (
            <div className="projectsActions">
              <button type="button" className="ghostButton" onClick={() => void onAdd()} title="Add an existing folder as a project">
                <FolderOpen size={15} /> Add folder
              </button>
              <button type="button" className="ghostButton" onClick={() => void onCreate()} title="Create a new folder and open it">
                <FolderPlus size={15} /> New folder
              </button>
            </div>
          )}
        </header>

        {sorted.length === 0 ? (
          <div className="projectsEmpty">
            {emptyMark}
            <h3>No projects yet</h3>
            <p>Add a project folder to run agents and shells in it. Athena keeps it here, one click away.</p>
            <div className="projectsEmptyActions">
              <button type="button" className="primaryButton" onClick={() => void onAdd()}>
                <FolderOpen size={15} /> Add a folder
              </button>
              <button type="button" className="ghostButton" onClick={() => void onCreate()}>
                <FolderPlus size={15} /> New folder
              </button>
            </div>
          </div>
        ) : (
          <ul className="projectsGrid" aria-label="Projects">
            {sorted.map((project) => (
              <ProjectCard
                key={workspaceKey(project.workspace)}
                project={project}
                running={(runningByWorkspace.get(workspaceKey(project.workspace)) ?? []).length}
                attention={attentionByWorkspace[workspaceKey(project.workspace)]}
                now={now}
                onOpen={onOpen}
                onMenu={(anchor) => setMenu({ workspace: project.workspace, anchor })}
              />
            ))}
          </ul>
        )}
      </div>
      {menu && (
        <WorkspaceContextMenu
          anchor={menu.anchor}
          label={`${workspaceDisplayName(menu.workspace)} actions`}
          onClose={() => setMenu(null)}
          items={[
            { id: "files", label: "Open in file manager", icon: <FolderOpen size={14} />, run: () => onOpenInFiles(menu.workspace) },
            { id: "rename", label: "Rename…", icon: <Pencil size={14} />, run: () => onRename(menu.workspace) },
            { id: "remove", label: "Remove from projects", icon: <XCircle size={14} />, danger: true, separatorBefore: true, run: () => onRemove(menu.workspace) },
          ]}
        />
      )}
    </section>
  );
}

function ProjectCard({
  project,
  running,
  attention,
  now,
  onOpen,
  onMenu,
}: {
  project: ProjectEntry;
  running: number;
  attention?: WorkspaceAttention;
  now: number;
  onOpen: (workspace: WorkspacePath) => void;
  onMenu: (anchor: WorkspaceMenuAnchor) => void;
}) {
  const { workspace } = project;
  const name = workspaceDisplayName(workspace);
  const detailsId = useId();
  const opened = project.lastOpenedAt ? `Opened ${formatRelativeTime(project.lastOpenedAt, now)}` : "Opened earlier";
  return (
    <li
      className={attention ? `projectCard hasAttention ${attention.kind}` : "projectCard"}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(workspaceMenuAnchor(event));
      }}
    >
      <button
        type="button"
        className="projectCardMain"
        onClick={() => onOpen(workspace)}
        aria-label={`Open ${name}`}
        aria-describedby={detailsId}
        title={`${name}\n${workspace.nativePath}`}
      >
        <span className="projectCardName">{name}</span>
        {/* Long paths lose their start, not their folder name. */}
        <span className="projectCardPath"><bdi>{workspace.nativePath}</bdi></span>
        <span className="projectCardMeta" id={detailsId}>
          <span className="projectCardTime">{opened}</span>
          <WorkspaceActivity running={running} attention={attention} verbose />
        </span>
      </button>
      <button
        type="button"
        className="iconButton projectCardMore"
        aria-label={`More actions for ${name}`}
        aria-haspopup="menu"
        title="More actions"
        onClick={(event) => {
          // The menu closes on any window click; this one opened it.
          event.stopPropagation();
          onMenu(workspaceMenuAnchorBelow(event.currentTarget));
        }}
      >
        <MoreHorizontal size={15} />
      </button>
    </li>
  );
}
