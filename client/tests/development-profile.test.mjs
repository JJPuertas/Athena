import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { applyDevelopmentProfile } from "../dist-electron/development-profile.js";
import { graphicsStateFilePath } from "../dist-electron/graphics-state.js";
import { hostStatePath } from "../dist-electron/host-runtime.js";

function temporaryMachine(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "athena-development-profile-"));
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

test("a packaged app keeps the installed state directory, profile and environment", (t) => {
  const { home, appData } = temporaryMachine(t);
  const host = fakeHost(true, appData);
  const env = { CONTEXT_WORKSPACE_BACKEND_URL: "http://127.0.0.1:1", CONTEXT_WORKSPACE_TERMINAL_ID: "pane" };
  const stateFileBefore = hostStatePath("backend.json");

  assert.equal(applyDevelopmentProfile(host, env, home), null);

  assert.deepEqual(host.setPathCalls, []);
  assert.deepEqual(env, { CONTEXT_WORKSPACE_BACKEND_URL: "http://127.0.0.1:1", CONTEXT_WORKSPACE_TERMINAL_ID: "pane" });
  assert.equal(hostStatePath("backend.json"), stateFileBefore);
  assert.equal(fs.existsSync(home), false);
});

test("a copy run from source gets an Electron profile of its own", (t) => {
  const { home, appData } = temporaryMachine(t);
  const host = fakeHost(false, appData);

  const profile = applyDevelopmentProfile(host, {}, home);

  assert.equal(profile.userData, path.join(appData, "context-workspace-client-dev"));
  assert.deepEqual(host.setPathCalls, [["userData", profile.userData]]);
});

test("a copy run from source keeps its state outside the installed app's state directory", (t) => {
  const { home, appData } = temporaryMachine(t);

  const profile = applyDevelopmentProfile(fakeHost(false, appData), {}, home);

  assert.equal(profile.stateDirectory, path.join(home, ".context-workspace-dev"));
  assert.equal(hostStatePath("embedded-terminals.json"), path.join(home, ".context-workspace-dev", "embedded-terminals.json"));
  assert.equal(fs.statSync(profile.stateDirectory).isDirectory(), true);
});

test("graphics launch markers of a source copy stay out of the installed app's state directory", (t) => {
  const { home, appData } = temporaryMachine(t);

  applyDevelopmentProfile(fakeHost(false, appData), {}, home);

  assert.equal(graphicsStateFilePath(), path.join(home, ".context-workspace-dev", "athena-graphics.json"));
});

test("panes of a source copy discover that copy instead of the installed app", (t) => {
  const { home, appData } = temporaryMachine(t);
  const env = {};

  applyDevelopmentProfile(fakeHost(false, appData), env, home);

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

  applyDevelopmentProfile(fakeHost(false, appData), env, home);

  assert.equal("CONTEXT_WORKSPACE_BACKEND_URL" in env, false);
  assert.equal("CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL" in env, false);
  assert.equal("CONTEXT_WORKSPACE_ELECTRON_CONTROL_TOKEN" in env, false);
  assert.equal("CONTEXT_WORKSPACE_TERMINAL_ID" in env, false);
  assert.equal(env.PATH, "kept");
});
