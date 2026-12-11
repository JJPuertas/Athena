import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STATE_DIRECTORY_NAME, configureHostRuntime, hostStatePath } from "./host-runtime.js";

// This build is an application of its own that lives next to the official ATHENA it was forked from. That app keeps
// its state in ~/.context-workspace and its Electron profile under the name context-workspace-client; sharing either
// would reopen its saved terminals here and overwrite its discovery files, launch markers and preferences. So the
// installed build has directories of its own, and so has a copy run from source (`npm run dev`, `npm start`), which
// takes no single-instance lock and runs next to both. Kept free of any `electron` import so it can be unit tested in
// plain Node.

/** The Windows identity of the installed build. `appId` in electron-builder.yml carries the same value. */
export const APP_ID = "app.athena.fork";

const INSTALLED = { stateDirectory: STATE_DIRECTORY_NAME, userData: "athena-fork" };
const FROM_SOURCE = { stateDirectory: ".context-workspace-dev", userData: "context-workspace-client-dev" };

/** The part of Electron's `app` this module uses; a plain object in tests. */
export type AppProfileHost = {
  readonly isPackaged: boolean;
  getPath(name: "appData"): string;
  setPath(name: "userData", value: string): void;
};

export type AppProfile = {
  stateDirectory: string;
  userData: string;
  /** A copy run from source rather than the installed build. */
  fromSource: boolean;
};

// What a pane of another ATHENA (the official one, or this build installed) hands its children. An app started from
// such a pane must not pass them on: its own panes would reach that other app instead of the one they run in.
const INHERITED_DESKTOP_ENV = [
  "CONTEXT_WORKSPACE_BACKEND_URL",
  "CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL",
  "CONTEXT_WORKSPACE_ELECTRON_CONTROL_TOKEN",
  "CONTEXT_WORKSPACE_TERMINAL_ID",
];

/** Points this process at its own directories and returns them. Must run before anything reads state or the profile. */
export function applyAppProfile(
  host: AppProfileHost,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): AppProfile {
  const names = host.isPackaged ? INSTALLED : FROM_SOURCE;
  // Live tests run with a profile of their own: a different userData is a different single-instance lock too, so
  // they never meet the app of the person running them.
  // Electron's setPath refuses a relative path, so a relative directory is resolved first.
  const testDirectory = env.ATHENA_TEST_PROFILE_DIR ? path.resolve(env.ATHENA_TEST_PROFILE_DIR) : "";
  const profile: AppProfile = {
    stateDirectory: testDirectory ? path.join(testDirectory, "state") : path.join(homeDir, names.stateDirectory),
    userData: testDirectory ? path.join(testDirectory, "userData") : path.join(host.getPath("appData"), names.userData),
    fromSource: !host.isPackaged,
  };
  fs.mkdirSync(profile.stateDirectory, { recursive: true });
  // Electron's setPath throws for a directory that does not exist.
  fs.mkdirSync(profile.userData, { recursive: true });
  host.setPath("userData", profile.userData);
  configureHostRuntime({ stateDirectory: () => profile.stateDirectory });

  for (const name of INHERITED_DESKTOP_ENV) delete env[name];
  // Panes without per-launch MCP wiring (plain shells, Hermes, Grok, Gemini) find this app through these files.
  env.CONTEXT_WORKSPACE_BACKEND_STATE = hostStatePath("backend.json");
  env.CONTEXT_WORKSPACE_ELECTRON_CONTROL_STATE = hostStatePath("electron-control.json");
  return profile;
}
