import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { applyAppProfile } from "../dist-electron/app-profile.js";
import { hostStatePath } from "../dist-electron/host-runtime.js";
import { readProfileJson, writeProfileJson } from "../dist-electron/profile-json.js";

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

test("profile updates retain UTF-8 BOM data and preserve invalid files before replacing them", (t) => {
  const m = machine(t);
  const file = path.join(m.appData, "athena-preferences.json");
  const valid = (value) => !!value && typeof value === "object" && !Array.isArray(value);
  const previous = { projects: "Proyecto ágil", theme: "night" };
  fs.writeFileSync(file, "\uFEFF" + JSON.stringify(previous));
  assert.deepEqual(readProfileJson(file, true, valid), previous);
  assert.deepEqual(fs.readdirSync(m.appData), ["athena-preferences.json"]);

  fs.writeFileSync(file, '{"projects":');
  assert.equal(readProfileJson(file, false, valid), null);
  assert.deepEqual(fs.readdirSync(m.appData), ["athena-preferences.json"]);
  assert.equal(readProfileJson(file, true, valid), null);
  writeProfileJson(file, previous);
  const backup = fs.readdirSync(m.appData).find((name) => name.startsWith("athena-preferences.invalid-"));
  assert.equal(fs.readFileSync(path.join(m.appData, backup), "utf8"), '{"projects":');
  assert.deepEqual(readProfileJson(file, false, valid), previous);
});

test("a temporary profile read failure cannot be treated as an empty file for writing", (t) => {
  const m = machine(t);
  const file = path.join(m.appData, "athena-preferences.json");
  writeProfileJson(file, { keep: "me" });
  const read = t.mock.method(fs, "readFileSync", () => { throw Object.assign(new Error("locked"), { code: "EBUSY" }); });
  assert.equal(readProfileJson(file, false, Boolean), null);
  assert.throws(() => readProfileJson(file, true, Boolean), /locked/);
  read.mock.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { keep: "me" });
});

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
