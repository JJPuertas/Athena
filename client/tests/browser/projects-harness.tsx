import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/manrope/wght.css";
import "@fontsource-variable/schibsted-grotesk/wght.css";
import "@fontsource-variable/fraunces/wght.css";
import "@fontsource-variable/bricolage-grotesque/wght.css";
import "@fontsource-variable/space-grotesk/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "../../src/styles/tokens.css";
import "../../src/styles/themes.css";
import "../../src/styles.css";
import athenaMarkUrl from "../../src/assets/athena-mark.png";

// The workspace sidebar and the projects screen with sample data, wired the way App wires them.
// Query: ?scenario=empty|three|fifteen &view=projects|command &theme=<id> &density=compact|comfortable

const params = new URLSearchParams(window.location.search);
const scenario = params.get("scenario") ?? "three";
const now = Date.parse("2026-12-05T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
document.documentElement.dataset.theme = params.get("theme") ?? "classic";
const density = params.get("density");
if (density && density !== "default") document.documentElement.dataset.density = density;

type Folder = { nativePath: string; wslPath: string | null; displayPath: string };
type Session = {
  id: string; title: string; kind: string; workspace: string; pid: number; promptPath: null; initialTask: null;
  sessionLabel: string | null; providerSessionId: null; createdAt: string; status: "running" | "exited"; exitCode: null; error: null;
};

const folder = (nativePath: string, displayPath = nativePath): Folder => ({ nativePath, wslPath: null, displayPath });
let sessionCounter = 0;
const pane = (workspace: Folder, kind: string, title: string): Session => ({
  id: `pane-${++sessionCounter}`, title, kind, workspace: workspace.nativePath, pid: 1000 + sessionCounter,
  promptPath: null, initialTask: null, sessionLabel: kind === "shell" ? null : "New", providerSessionId: null,
  createdAt: minutesAgo(30), status: "running", exitCode: null, error: null,
});

function sample() {
  if (scenario === "empty") {
    return { projects: [], open: [] as Folder[], active: null as Folder | null, sessions: [] as Session[], attention: {}, paneAttention: {} };
  }
  if (scenario === "fifteen") {
    const names = [
      "athena-fork", "client-portal", "data-pipeline", "design-system", "billing-service", "mobile-app", "docs-site",
      "infra-terraform", "ml-experiments", "search-indexer", "auth-gateway", "analytics-etl", "marketing-site",
      "legacy-crm-migration-and-cleanup-for-the-2019-archive", "sandbox",
    ];
    const folders = names.map((name, index) => index % 3 === 0
      ? folder(`C:\\Users\\dev\\source\\repos\\${name}`)
      : index % 3 === 1 ? folder(`D:\\Work\\Clients\\${name}`) : folder(`/home/dev/src/${name}`));
    folders[4] = folder(folders[4].nativePath, "Billing (prod)");
    const projects = folders.map((workspace, index) => ({
      workspace,
      lastOpenedAt: index === 14 ? null : minutesAgo([2, 9, 50, 130, 300, 1500, 2900, 5000, 9000, 12000, 25000, 40000, 70000, 200000][index]),
    }));
    const open = folders.slice(0, 12);
    const sessions = [
      pane(folders[0], "claude", "Claude 1"), pane(folders[0], "codex", "Codex 1"), pane(folders[0], "shell", "Shell"),
      pane(folders[1], "opencode", "OpenCode 1"), pane(folders[2], "claude", "Claude 1"), pane(folders[2], "claude", "Claude 2"),
      pane(folders[3], "hermes", "Hermes"), pane(folders[6], "grok", "Grok 1"), pane(folders[9], "codex", "Codex 1"),
      pane(folders[11], "claude", "Claude 1"),
    ];
    return {
      projects, open, active: folders[0], sessions,
      attention: { "d:/work/clients/client-portal": { kind: "update", count: 1 }, "/home/dev/src/data-pipeline": { kind: "action", count: 1 } },
      paneAttention: {
        [sessions[3].id]: { kind: "update", workspaceKey: "d:/work/clients/client-portal" },
        [sessions[5].id]: { kind: "action", workspaceKey: "/home/dev/src/data-pipeline" },
      },
    };
  }
  const athena = folder("D:\\Code\\athena-fork");
  const northwind = folder("C:\\Users\\dev\\Documents\\Clients\\Northwind Traders\\2026\\Quarterly reporting\\northwind-quarterly-reporting-dashboard-v2");
  const pipeline = folder("/home/dev/src/data-pipeline");
  const sessions = [
    pane(athena, "claude", "Claude 1"), pane(athena, "codex", "Codex 1"), pane(athena, "shell", "Shell"),
    pane(northwind, "claude", "Claude 2 · reviewing the export of every quarterly report"),
    // A kind this build does not know yet still gets a pane line and the generic glyph.
    pane(northwind, "gemini", "Gemini 1"),
  ];
  return {
    projects: [
      { workspace: pipeline, lastOpenedAt: minutesAgo(16 * 24 * 60) },
      { workspace: athena, lastOpenedAt: minutesAgo(3) },
      { workspace: northwind, lastOpenedAt: minutesAgo(26 * 60) },
    ],
    open: [athena, northwind],
    active: athena,
    sessions,
    attention: { [northwindKey()]: { kind: "action", count: 2 } },
    paneAttention: { [sessions[3].id]: { kind: "action", workspaceKey: northwindKey() } },
  };
  function northwindKey() {
    return "c:/users/dev/documents/clients/northwind traders/2026/quarterly reporting/northwind-quarterly-reporting-dashboard-v2";
  }
}

const data = sample();
const buffers: Record<string, string> = {
  claude: "\x1b[38;5;215m✻\x1b[0m Welcome to \x1b[1mClaude Code\x1b[0m\r\n\r\n  /help for help\r\n\r\n\x1b[2m>\x1b[0m ",
  codex: "\x1b[1m>_ OpenAI Codex\x1b[0m\r\n\r\n  model: gpt-5  ·  /status\r\n\r\n\x1b[2m›\x1b[0m ",
  shell: "PS D:\\Code\\athena-fork> ",
};
const harness = (window as any).projectsTest = { calls: [] as Array<Record<string, unknown>> };
(window as any).contextWorkspace = {
  getBackendState: async () => ({ baseUrl: window.location.origin, healthy: true }),
  getGraphicsStatus: async () => ({ mode: "safe" }),
  setPreference: async () => ({}),
  removePreference: async () => ({}),
  writeEmbeddedTerminal: async () => data.sessions[0],
  attachEmbeddedTerminalStream: async (id: string) => {
    const session = data.sessions.find((item) => item.id === id);
    return { id, epoch: "test", throughSequence: 0, buffer: buffers[session?.kind ?? "shell"] ?? buffers.shell };
  },
  onEmbeddedTerminalDataFor: () => () => undefined,
  onEmbeddedTerminalExit: () => () => undefined,
  resizeEmbeddedTerminal: async () => data.sessions[0],
  ackEmbeddedTerminalData: () => {},
  getDroppedFilePaths: async () => [],
  openExternalUrl: async () => undefined,
};

const { WorkspaceSidebar } = await import("../../src/components/WorkspaceSidebar");
const { ProjectsScreen } = await import("../../src/components/ProjectsScreen");
const { AthenaMark } = await import("../../src/components/AthenaMark");
const { CommandRoom } = await import("../../src/rooms/CommandRoom");
const { recordProjectOpened, removeProject } = await import("../../src/projects");
const { upsertWorkspace } = await import("../../src/ui-preferences");
const { workspaceKey, sameWorkspacePath, workspaceDisplayName } = await import("../../src/workspace-utils");

function Harness() {
  const [projects, setProjects] = useState(data.projects as any[]);
  const [open, setOpen] = useState<Folder[]>(data.open);
  const [active, setActive] = useState<Folder | null>(data.active);
  const [projectsOpen, setProjectsOpen] = useState(params.get("view") !== "command");
  const [revealed, setRevealed] = useState<{ id: string; nonce: number } | null>(null);
  const [sessions, setSessions] = useState<Session[]>(data.sessions);
  const [view, setView] = useState<"terminals" | "sessions">("terminals");
  const projectsVisible = projectsOpen || !active;
  const log = (type: string, workspace?: Folder, extra: Record<string, unknown> = {}) => {
    harness.calls.push({ type, key: workspace ? workspaceKey(workspace) : undefined, ...extra });
  };
  function activate(workspace: Folder) {
    setActive(workspace);
    setOpen((current) => upsertWorkspace(current, workspace));
    setProjects((current) => recordProjectOpened(current, workspace, new Date(now).toISOString()));
    setProjectsOpen(false);
  }
  function close(workspace: Folder) {
    log("close", workspace);
    setSessions((current) => current.filter((session) => !sameWorkspacePath(session.workspace, workspace.nativePath)));
    // As in App: closing the active workspace leaves none active.
    if (active && workspaceKey(active) === workspaceKey(workspace)) setActive(null);
    setOpen((current) => current.filter((item) => workspaceKey(item) !== workspaceKey(workspace)));
  }
  const activeSessions = sessions.filter((session) => active && sameWorkspacePath(session.workspace, active.nativePath));
  return (
    <div className="appFrame">
      <header className="appTitleBar">
        <div className="titleStart">
          <div className="titleBrand">
            <span className="titleMark" aria-hidden="true"><img src={athenaMarkUrl} alt="" /></span>
            <strong>ATHENA</strong>
          </div>
        </div>
        <div className="titleCenter" />
        <div className="titleEnd" />
      </header>
      <div className="appBody">
        <WorkspaceSidebar
          workspaces={open as any}
          activeWorkspace={active as any}
          projectsActive={projectsVisible}
          terminalSessions={sessions as any}
          attentionByWorkspace={data.attention as any}
          sessionAttention={data.paneAttention as any}
          onShowProjects={() => { log("showProjects"); setProjectsOpen(true); }}
          onSelect={(workspace) => { log("select", workspace); activate(workspace); }}
          onSelectSession={(session) => {
            log("selectSession", undefined, { id: session.id });
            const target = open.find((item) => sameWorkspacePath(item.nativePath, session.workspace));
            if (target && !(active && workspaceKey(active) === workspaceKey(target))) activate(target);
            setProjectsOpen(false);
            setRevealed({ id: session.id, nonce: Date.now() });
          }}
          onClose={close}
          onAdd={async () => log("add")}
          onCreate={async () => log("create")}
          onRename={(workspace) => log("rename", workspace)}
          onOpenInFiles={(workspace) => log("openInFiles", workspace)}
        />
        <main className="workspaceSurface commandSurface">
          <section className="dashboardShell">
            <section className="dashboardGrid">
              <div className="commandColumn">
                {projectsVisible ? (
                  <ProjectsScreen
                    projects={projects}
                    terminalSessions={sessions as any}
                    attentionByWorkspace={data.attention as any}
                    now={now}
                    emptyMark={<AthenaMark />}
                    onOpen={(workspace) => { log("open", workspace); activate(workspace); }}
                    onAdd={async () => log("add")}
                    onCreate={async () => log("create")}
                    onRename={(workspace) => log("rename", workspace)}
                    onOpenInFiles={(workspace) => log("openInFiles", workspace)}
                    onRemove={(workspace) => {
                      log("remove", workspace);
                      if (open.some((item) => workspaceKey(item) === workspaceKey(workspace))) close(workspace);
                      setProjects((current) => removeProject(current, workspace));
                    }}
                  />
                ) : (
                  <CommandRoom
                    workspace={active!.nativePath}
                    sessions={activeSessions as any}
                    agentSessions={[]}
                    busy={false}
                    layoutResetNonce={0}
                    interfaceMode="terminal"
                    view={view}
                    onViewChange={setView}
                    onInterfaceModeChange={() => {}}
                    onToast={() => {}}
                    revealPaneRequest={revealed}
                    onRevealPaneHandled={() => {
                      harness.calls.push({ type: "revealed", id: revealed?.id, workspace: workspaceDisplayName(active!) });
                      setRevealed(null);
                    }}
                    onLaunch={async () => {}}
                    onClose={async () => {}}
                    onResumeSession={async () => {}}
                    onRenameEmbeddedSession={() => {}}
                    onRenameAgentSession={() => {}}
                    onRefreshAgentSessions={async () => {}}
                    emptyMark={<AthenaMark />}
                  />
                )}
              </div>
            </section>
          </section>
        </main>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><Harness /></React.StrictMode>);
