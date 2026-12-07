import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { APP_ID, applyAppProfile } from "../dist-electron/app-profile.js";
import { graphicsStateFilePath } from "../dist-electron/graphics-state.js";
import { hostStatePath } from "../dist-electron/host-runtime.js";

const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// What the official ATHENA uses on a machine. This build must never land on any of them.
const OFFICIAL = {
  appId: "app.athena.workspace",
  packageName: "context-workspace-client",
  executable: "ATHENA",
  stateDirectory: ".context-workspace",
};

function temporaryMachine(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "athena-app-profile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appData = path.join(root, "appdata");
  fs.mkdirSync(appData);
  return { home: path.join(root, "home"), appData };
}

// Stands in for Electron's `app`. Like the real one, setPath refuses a directory that does not exist.
function fakeHost(isPackaged, appData) {
  const setPathCalls = [];
  return {
    setPathCalls,
    isPackaged,
    getPath(name) {
      assert.equal(name, "appData");
      return appData;
    },
    setPath(name, value) {
      if (!fs.existsSync(value)) throw new Error(`Path does not exist: ${value}`);
      setPathCalls.push([name, value]);
    },
  };
}

/** The top-level `key: value` lines of electron-builder.yml, and the lines nested under `extraMetadata:`. */
function builderConfig() {
  const lines = fs.readFileSync(path.join(clientRoot, "electron-builder.yml"), "utf8").split(/\r?\n/);
  const top = {};
  const extraMetadata = {};
  let section = null;
  for (const line of lines) {
    const match = /^(\s*)([A-Za-z]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, indent, key, value] = match;
    if (indent === "") {
      section = key;
      top[key] = value;
    } else if (section === "extraMetadata") {
      extraMetadata[key] = value;
    }
  }
  return { top, extraMetadata };
}

test("the installed app keeps its state and its Electron profile apart from the official ATHENA's", (t) => {
  const { home, appData } = temporaryMachine(t);
  const host = fakeHost(true, appData);

  const profile = applyAppProfile(host, {}, home);

  assert.equal(profile.fromSource, false);
  assert.equal(profile.stateDirectory, path.join(home, ".athena-fork"));
  assert.equal(profile.userData, path.join(appData, "athena-fork"));
  assert.deepEqual(host.setPathCalls, [["userData", profile.userData]]);
  assert.equal(hostStatePath("embedded-terminals.json"), path.join(home, ".athena-fork", "embedded-terminals.json"));
  assert.equal(graphicsStateFilePath(), path.join(home, ".athena-fork", "athena-graphics.json"));
  assert.equal(fs.statSync(profile.stateDirectory).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(home, OFFICIAL.stateDirectory)), false);
  assert.equal(fs.existsSync(path.join(appData, OFFICIAL.packageName)), false);
});

test("panes of the installed app discover it instead of the official ATHENA", (t) => {
  const { home, appData } = temporaryMachine(t);
  const env = {
    CONTEXT_WORKSPACE_BACKEND_URL: "http://127.0.0.1:49683",
    CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL: "http://127.0.0.1:49682",
    CONTEXT_WORKSPACE_ELECTRON_CONTROL_TOKEN: "official-token",
    CONTEXT_WORKSPACE_TERMINAL_ID: "official-pane",
    PATH: "kept",
  };

  applyAppProfile(fakeHost(true, appData), env, home);

  assert.deepEqual(env, {
    PATH: "kept",
    CONTEXT_WORKSPACE_BACKEND_STATE: path.join(home, ".athena-fork", "backend.json"),
    CONTEXT_WORKSPACE_ELECTRON_CONTROL_STATE: path.join(home, ".athena-fork", "electron-control.json"),
  });
});

test("a copy run from source gets an Electron profile of its own", (t) => {
  const { home, appData } = temporaryMachine(t);
  const host = fakeHost(false, appData);

  const profile = applyAppProfile(host, {}, home);

  assert.equal(profile.fromSource, true);
  assert.equal(profile.userData, path.join(appData, "context-workspace-client-dev"));
  assert.deepEqual(host.setPathCalls, [["userData", profile.userData]]);
});

test("a copy run from source keeps its state outside the installed app's and the official one's", (t) => {
  const { home, appData } = temporaryMachine(t);

  const profile = applyAppProfile(fakeHost(false, appData), {}, home);

  assert.equal(profile.stateDirectory, path.join(home, ".context-workspace-dev"));
  assert.equal(hostStatePath("embedded-terminals.json"), path.join(home, ".context-workspace-dev", "embedded-terminals.json"));
  assert.equal(graphicsStateFilePath(), path.join(home, ".context-workspace-dev", "athena-graphics.json"));
  assert.equal(fs.statSync(profile.stateDirectory).isDirectory(), true);
});

test("panes of a source copy discover that copy", (t) => {
  const { home, appData } = temporaryMachine(t);
  const env = {};

  applyAppProfile(fakeHost(false, appData), env, home);

  assert.equal(env.CONTEXT_WORKSPACE_BACKEND_STATE, path.join(home, ".context-workspace-dev", "backend.json"));
  assert.equal(
    env.CONTEXT_WORKSPACE_ELECTRON_CONTROL_STATE,
    path.join(home, ".context-workspace-dev", "electron-control.json"),
  );
});

test("a source copy started from an Athena pane drops that desktop's control URLs, token and terminal id", (t) => {
  const { home, appData } = temporaryMachine(t);
  const env = {
    CONTEXT_WORKSPACE_BACKEND_URL: "http://127.0.0.1:49683",
    CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL: "http://127.0.0.1:49682",
    CONTEXT_WORKSPACE_ELECTRON_CONTROL_TOKEN: "installed-token",
    CONTEXT_WORKSPACE_TERMINAL_ID: "installed-pane",
    PATH: "kept",
  };

  applyAppProfile(fakeHost(false, appData), env, home);

  assert.equal("CONTEXT_WORKSPACE_BACKEND_URL" in env, false);
  assert.equal("CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL" in env, false);
  assert.equal("CONTEXT_WORKSPACE_ELECTRON_CONTROL_TOKEN" in env, false);
  assert.equal("CONTEXT_WORKSPACE_TERMINAL_ID" in env, false);
  assert.equal(env.PATH, "kept");
});

test("a process that never applied a profile still stays out of the official state directory", () => {
  const script = [
    'import { hostStatePath } from "./dist-electron/host-runtime.js";',
    'console.log(hostStatePath("backend.json"));',
  ].join("\n");
  const run = (env) => execNode(script, env).trim();

  assert.equal(run({}), path.join(os.homedir(), ".athena-fork", "backend.json"));
  // A helper the app starts (the session index host) is told where its parent keeps state.
  const inherited = path.join(os.tmpdir(), "athena-inherited-state");
  assert.equal(run({ CONTEXT_WORKSPACE_STATE_DIRECTORY: inherited }), path.join(inherited, "backend.json"));
});

function execNode(script, extraEnv) {
  const env = { ...process.env, ...extraEnv };
  if (!("CONTEXT_WORKSPACE_STATE_DIRECTORY" in extraEnv)) delete env.CONTEXT_WORKSPACE_STATE_DIRECTORY;
  return execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: clientRoot, env, encoding: "utf8" });
}

test("the installer installs beside the official ATHENA: its own id, folder, program name and uninstall entry", () => {
  const { top, extraMetadata } = builderConfig();

  // The Windows identity: the uninstall registry key and the taskbar group both derive from it.
  assert.equal(top.appId, APP_ID);
  assert.notEqual(top.appId, OFFICIAL.appId);
  // The package name: the install folder (%LOCALAPPDATA%\Programs\<name>) and, without setPath, the profile folder.
  assert.equal(extraMetadata.name, "athena-fork");
  assert.notEqual(extraMetadata.name, OFFICIAL.packageName);
  // The installer closes whatever runs from its own folder. Neither folder name may be the start of the other.
  assert.equal(OFFICIAL.packageName.startsWith(extraMetadata.name), false);
  assert.equal(extraMetadata.name.startsWith(OFFICIAL.packageName), false);
  // The program file and the shortcuts carry the product name.
  assert.ok(top.productName);
  assert.notEqual(top.productName.toLowerCase(), OFFICIAL.executable.toLowerCase());
  // No update feed.
  assert.equal(top.publish, "null");
});
