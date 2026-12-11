import { desktop, type WorkspacePath } from "./electron";
import {
  defaultNotificationPreferences,
  parseNotificationPreferences,
  serializeNotificationPreferences,
  type NotificationPreferences,
} from "./workspace-attention";
import { parseThemePreference, type ThemePreference } from "./themes";
import { parseProjectCatalog, serializeProjectCatalog, type ProjectEntry } from "./projects";
import { workspaceKey } from "./workspace-utils";
import {
  dictationCorrectionsStorageKey,
  dictationDeviceStorageKey,
  parseDictationCorrections,
  parseDictationDevice,
  serializeDictationCorrections,
} from "./voice/dictation-preferences";

export { dictationCorrectionsStorageKey, dictationDeviceStorageKey, parseDictationCorrections };

export type InterfaceMode = "terminal" | "chat";
export type UiTheme = ThemePreference;
export type Density = "compact" | "default" | "comfortable";

export const workspaceListStorageKey = "context-workspace:workspaces";
export const interfaceModeStorageKey = "context-workspace:interfaceMode";
export const uiThemeStorageKey = "context-workspace:uiTheme";
export const notificationsStorageKey = "context-workspace:notifications";
export const densityStorageKey = "context-workspace:density";
export const projectCatalogStorageKey = "context-workspace:projects";

const maxWorkspaceTabs = 12;

export function storedValue(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorageValue(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures; Electron preferences remain authoritative.
  }
  void desktop.setPreference(key, value).catch(() => undefined);
}

export function readWorkspaceListValue(value: string | null): WorkspacePath[] {
  try {
    const parsed = JSON.parse(value ?? "[]") as Partial<WorkspacePath>[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is WorkspacePath =>
      typeof item?.nativePath === "string" &&
      typeof item.displayPath === "string" &&
      (typeof item.wslPath === "string" || item.wslPath === null),
    );
  } catch {
    return [];
  }
}

export function readWorkspaceList(): WorkspacePath[] {
  return readWorkspaceListValue(storedValue(workspaceListStorageKey));
}

export function writeWorkspaceList(workspaces: WorkspacePath[]): void {
  writeStorageValue(workspaceListStorageKey, JSON.stringify(workspaces));
}

// Null when no catalog is stored yet: the caller seeds one from the open workspaces.
export function readProjectCatalogValue(value: string | null): ProjectEntry[] | null {
  return parseProjectCatalog(value);
}

export function readProjectCatalog(): ProjectEntry[] | null {
  return readProjectCatalogValue(storedValue(projectCatalogStorageKey));
}

export function writeProjectCatalog(projects: ProjectEntry[]): void {
  writeStorageValue(projectCatalogStorageKey, serializeProjectCatalog(projects));
}

export function upsertWorkspace(workspaces: WorkspacePath[], workspace: WorkspacePath): WorkspacePath[] {
  const key = workspaceKey(workspace);
  return [workspace, ...workspaces.filter((item) => workspaceKey(item) !== key)].slice(0, maxWorkspaceTabs);
}

export function parseInterfaceMode(value: string | null): InterfaceMode | null {
  if (value === "chat" || value === "terminal") return value;
  return null;
}

export function readInterfaceMode(): InterfaceMode {
  return parseInterfaceMode(storedValue(interfaceModeStorageKey)) ?? "terminal";
}

export function writeInterfaceMode(mode: InterfaceMode): void {
  writeStorageValue(interfaceModeStorageKey, mode);
}

export function parseUiTheme(value: string | null): UiTheme | null {
  return parseThemePreference(value);
}

export function readUiTheme(): UiTheme {
  return parseUiTheme(storedValue(uiThemeStorageKey)) ?? "classic";
}

export function writeUiTheme(theme: UiTheme): void {
  writeStorageValue(uiThemeStorageKey, theme);
}

export function parseDensity(value: string | null): Density | null {
  if (value === "compact" || value === "default" || value === "comfortable") return value;
  return null;
}

export function readDensity(): Density {
  return parseDensity(storedValue(densityStorageKey)) ?? "default";
}

export function writeDensity(density: Density): void {
  writeStorageValue(densityStorageKey, density);
}

export function readNotificationPreferences(): NotificationPreferences {
  return parseNotificationPreferences(storedValue(notificationsStorageKey)) ?? defaultNotificationPreferences;
}

export function writeNotificationPreferences(preferences: NotificationPreferences): void {
  writeStorageValue(notificationsStorageKey, serializeNotificationPreferences(preferences));
}

// Settings › Dictation lives in this window's localStorage only, never in the Electron preferences: preferences:set
// goes through the IPC breadcrumb file, which previews its arguments, and the corrections may hold words the user
// says [C1]. The microphone id goes the same way.
function writeLocalValue(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures: dictation then uses the system microphone and no corrections.
  }
}

export function readDictationDevice(): string | null {
  return parseDictationDevice(storedValue(dictationDeviceStorageKey));
}

export function writeDictationDevice(id: string | null): void {
  writeLocalValue(dictationDeviceStorageKey, id || null);
}

export function readDictationCorrections(): [string, string][] {
  return parseDictationCorrections(storedValue(dictationCorrectionsStorageKey));
}

export function writeDictationCorrections(list: [string, string][]): void {
  writeLocalValue(dictationCorrectionsStorageKey, serializeDictationCorrections(list));
}
