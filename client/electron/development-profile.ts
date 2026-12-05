import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configureHostRuntime, hostStatePath } from "./host-runtime.js";

// A copy run from source (`npm run dev`, `npm start`) takes no single-instance lock, so it runs next to the installed
// app. Left alone it would also share that app's state directory and Electron profile: it would reopen the installed
// app's saved terminals and overwrite its discovery files, launch markers and preferences. This gives the source copy
// directories of its own. Kept free of any `electron` import so it can be unit tested in plain Node.

/** The part of Electron's `app` this module uses; a plain object in tests. */
export type DevelopmentProfileHost = {
  readonly isPackaged: boolean;
  getPath(name: "appData"): string;
  setPath(name: "userData", value: string): void;
};

export type DevelopmentProfile = {
  stateDirectory: string;
  userData: string;
};

// What a pane of the installed app hands its children. A source copy started from such a pane must not pass them on:
// its own panes would reach the installed app instead of the copy they run in (server-main.ts does the same).
const INHERITED_DESKTOP_ENV = [
  "CONTEXT_WORKSPACE_BACKEND_URL",
  "CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL",
  "CONTEXT_WORKSPACE_ELECTRON_CONTROL_TOKEN",
  "CONTEXT_WORKSPACE_TERMINAL_ID",
];

/** Returns the directories a source copy now uses, or null for a packaged app, which is left untouched. */
export function applyDevelopmentProfile(
  host: DevelopmentProfileHost,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): DevelopmentProfile | null {
  if (host.isPackaged) return null;

  const profile: DevelopmentProfile = {
    stateDirectory: path.join(homeDir, ".context-workspace-dev"),
    userData: path.join(host.getPath("appData"), "context-workspace-client-dev"),
  };
  fs.mkdirSync(profile.stateDirectory, { recursive: true });
  // Electron's setPath throws for a directory that does not exist.
  fs.mkdirSync(profile.userData, { recursive: true });
  host.setPath("userData", profile.userData);
  configureHostRuntime({ stateDirectory: () => profile.stateDirectory });

  for (const name of INHERITED_DESKTOP_ENV) delete env[name];
  // Panes without per-launch MCP wiring (plain shells, Hermes, Grok) find this copy through these files.
  env.CONTEXT_WORKSPACE_BACKEND_STATE = hostStatePath("backend.json");
  env.CONTEXT_WORKSPACE_ELECTRON_CONTROL_STATE = hostStatePath("electron-control.json");
  return profile;
}
