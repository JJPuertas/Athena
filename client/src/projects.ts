import type { WorkspacePath } from "./electron";
import { workspaceKey } from "./workspace-utils.ts";

// The project catalog: every folder ever opened in Athena, with when it was last
// opened. It outlives the open workspaces (the sidebar): closing a workspace keeps
// its project, and only "Remove from projects" forgets it.
export type ProjectEntry = {
  workspace: WorkspacePath;
  // ISO time; null for projects carried over from the open workspaces, whose time is unknown.
  lastOpenedAt: string | null;
};

// Generous, but bounded: a runaway agent opening folders over the control API cannot grow it forever.
export const maxProjects = 200;

function parseWorkspacePath(value: unknown): WorkspacePath | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<Record<keyof WorkspacePath, unknown>>;
  if (typeof candidate.nativePath !== "string" || !candidate.nativePath.trim()) return null;
  if (typeof candidate.displayPath !== "string") return null;
  if (candidate.wslPath !== undefined && candidate.wslPath !== null && typeof candidate.wslPath !== "string") return null;
  return {
    nativePath: candidate.nativePath,
    wslPath: typeof candidate.wslPath === "string" ? candidate.wslPath : null,
    displayPath: candidate.displayPath,
  };
}

function parseOpenedAt(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function openedAtMs(entry: ProjectEntry): number | null {
  if (!entry.lastOpenedAt) return null;
  const time = Date.parse(entry.lastOpenedAt);
  return Number.isFinite(time) ? time : null;
}

/** The stored catalog, or null when nothing usable is stored (missing, not JSON, not a list, or nothing valid in it). */
export function parseProjectCatalog(value: string | null): ProjectEntry[] | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const seen = new Set<string>();
  const projects: ProjectEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const workspace = parseWorkspacePath((item as { workspace?: unknown }).workspace);
    if (!workspace) continue;
    const key = workspaceKey(workspace);
    if (seen.has(key)) continue;
    seen.add(key);
    projects.push({ workspace, lastOpenedAt: parseOpenedAt((item as { lastOpenedAt?: unknown }).lastOpenedAt) });
  }
  if (parsed.length > 0 && projects.length === 0) return null;
  return projects.slice(0, maxProjects);
}

export function serializeProjectCatalog(projects: ProjectEntry[]): string {
  return JSON.stringify(projects);
}

/** The first catalog, made from the workspaces that were already open so nobody loses a folder. */
export function seedProjectCatalog(workspaces: WorkspacePath[]): ProjectEntry[] {
  const seen = new Set<string>();
  const projects: ProjectEntry[] = [];
  for (const workspace of workspaces) {
    const key = workspaceKey(workspace);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    projects.push({ workspace, lastOpenedAt: null });
  }
  return projects.slice(0, maxProjects);
}

/** The workspace as the catalog knows it: same folder, with the name the user gave it. */
export function knownWorkspace(projects: ProjectEntry[], workspace: WorkspacePath): WorkspacePath {
  const key = workspaceKey(workspace);
  const known = projects.find((entry) => workspaceKey(entry.workspace) === key);
  if (!known || known.workspace.displayPath === workspace.displayPath) return workspace;
  return { ...workspace, displayPath: known.workspace.displayPath };
}

/** Moves the project to the front with a fresh time, adding it if it is new. A renamed project keeps its name. */
export function recordProjectOpened(projects: ProjectEntry[], workspace: WorkspacePath, openedAt: string): ProjectEntry[] {
  const key = workspaceKey(workspace);
  const entry: ProjectEntry = { workspace: knownWorkspace(projects, workspace), lastOpenedAt: openedAt };
  return [entry, ...projects.filter((item) => workspaceKey(item.workspace) !== key)].slice(0, maxProjects);
}

export function removeProject(projects: ProjectEntry[], workspace: WorkspacePath): ProjectEntry[] {
  const key = workspaceKey(workspace);
  const next = projects.filter((entry) => workspaceKey(entry.workspace) !== key);
  return next.length === projects.length ? projects : next;
}

export function renameProject(projects: ProjectEntry[], workspace: WorkspacePath, displayPath: string): ProjectEntry[] {
  const key = workspaceKey(workspace);
  if (!projects.some((entry) => workspaceKey(entry.workspace) === key)) return projects;
  return projects.map((entry) => workspaceKey(entry.workspace) === key
    ? { ...entry, workspace: { ...entry.workspace, displayPath } }
    : entry);
}

/** Most recently opened first; projects with no known time last, in their stored order. */
export function sortProjects(projects: ProjectEntry[]): ProjectEntry[] {
  return projects
    .map((entry, index) => ({ entry, index, time: openedAtMs(entry) }))
    .sort((left, right) => {
      if (left.time !== null && right.time !== null && left.time !== right.time) return right.time - left.time;
      if (left.time === null && right.time !== null) return 1;
      if (left.time !== null && right.time === null) return -1;
      return left.index - right.index;
    })
    .map((item) => item.entry);
}
