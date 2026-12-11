import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { applyAppProfile } from "../dist-electron/app-profile.js";
import { hostStatePath } from "../dist-electron/host-runtime.js";

function fakeHost(isPackaged, appData) {
  const setPathCalls = [];
  return {
    setPathCalls,
    isPackaged,
    getPath: () => appData,
    setPath(name, value) {
      if (!fs.existsSync(value)) throw new Error(`Path does not exist: ${value}`);
      setPathCalls.push([name, value]);
    },
  };
}

function machine(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "athena-profile-isolation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appData = path.join(root, "appdata");
  fs.mkdirSync(appData);
  return { root, appData, home: path.join(root, "home"), profileDir: path.join(root, "profile") };
}

for (const isPackaged of [false, true]) {
  test(`ATHENA_TEST_PROFILE_DIR roots state and userData (packaged: ${isPackaged})`, (t) => {
    const m = machine(t);
    const host = fakeHost(isPackaged, m.appData);
    const p = applyAppProfile(host, { ATHENA_TEST_PROFILE_DIR: m.profileDir }, m.home);
    assert.equal(p.stateDirectory, path.join(m.profileDir, "state"));
    assert.equal(p.userData, path.join(m.profileDir, "userData"));
    assert.deepEqual(host.setPathCalls, [["userData", p.userData]]);
    assert.ok(fs.existsSync(p.stateDirectory) && fs.existsSync(p.userData));
    assert.equal(hostStatePath("backend.json"), path.join(p.stateDirectory, "backend.json"));
    assert.equal(fs.existsSync(m.home), false, "the real home was not touched");
  });
}

test("a relative ATHENA_TEST_PROFILE_DIR is made absolute, as Electron's setPath requires", (t) => {
  const m = machine(t);
  const relative = path.relative(process.cwd(), m.profileDir);
  const p = applyAppProfile(fakeHost(false, m.appData), { ATHENA_TEST_PROFILE_DIR: relative }, m.home);
  assert.ok(path.isAbsolute(p.userData) && path.isAbsolute(p.stateDirectory));
  assert.equal(p.userData, path.join(m.profileDir, "userData"));
});

test("without ATHENA_TEST_PROFILE_DIR (or with it empty) the usual directories are used", (t) => {
  const m = machine(t);
  for (const env of [{}, { ATHENA_TEST_PROFILE_DIR: "" }]) {
    const p = applyAppProfile(fakeHost(false, m.appData), env, m.home);
    assert.equal(p.stateDirectory, path.join(m.home, ".context-workspace-dev"));
    assert.equal(p.userData, path.join(m.appData, "context-workspace-client-dev"));
  }
});

test("main.ts applies the profile before it asks for the single-instance lock", () => {
  const source = fs.readFileSync(new URL("../electron/main.ts", import.meta.url), "utf8");
  const profile = source.indexOf("applyAppProfile(app)");
  const lock = source.indexOf("requestSingleInstanceLock()");
  assert.ok(profile > 0 && lock > profile);
});
