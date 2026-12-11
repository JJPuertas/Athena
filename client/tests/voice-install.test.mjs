import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  installVoiceComponents,
  removeVoiceComponents,
  voiceComponentsStatus,
} from "../dist-electron/voice-install.js";

const REVISION = "edaa852ec7e145841d8ffdb056a99866b5f0a478";
const MODEL_FILES = ["config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json"];
const CUDA_FILES = ["cublas64_12.dll", "cublasLt64_12.dll"];
const NO_OVERRIDES = {};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "athena-voice-test-"));
}

// A voice folder as the installer leaves it: small stand-in files and an installed.json that lists them.
function installVoiceFolder(dir, manifestChanges = {}) {
  const files = [];
  for (const [folder, names] of [["model", MODEL_FILES], ["cuda", CUDA_FILES]]) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    for (const name of names) {
      const content = `${folder}/${name}`;
      fs.writeFileSync(path.join(dir, folder, name), content);
      files.push({ path: `${folder}/${name}`, size: content.length });
    }
  }
  const manifest = { model_revision: REVISION, cublas: "12.9.2.10", bytes: 1, files, ...manifestChanges };
  fs.writeFileSync(path.join(dir, "installed.json"), JSON.stringify(manifest));
  return manifest;
}

function withTempDir(run) {
  return async () => {
    const dir = tempDir();
    try {
      await run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("status is unsupported off Windows", withTempDir((dir) => {
  const status = voiceComponentsStatus(dir, "linux", NO_OVERRIDES);
  assert.equal(status.supported, false);
  assert.equal(status.installed, false);
  assert.equal(status.directory, dir);
}));

test("status reports the exact download size and what is on disk", withTempDir((dir) => {
  assert.deepEqual(voiceComponentsStatus(path.join(dir, "missing"), "win32", NO_OVERRIDES), {
    supported: true,
    installed: false,
    bytes: 0,
    downloadBytes: 3_643_998_598,
    directory: path.join(dir, "missing"),
  });
  fs.mkdirSync(path.join(dir, "downloads"));
  fs.writeFileSync(path.join(dir, "downloads", "partial.part"), Buffer.alloc(1234));
  const status = voiceComponentsStatus(dir, "win32", NO_OVERRIDES);
  assert.equal(status.installed, false);
  assert.equal(status.bytes, 1234);
}));

test("a complete installed.json counts as installed", withTempDir((dir) => {
  const manifest = installVoiceFolder(dir);
  const status = voiceComponentsStatus(dir, "win32", NO_OVERRIDES);
  assert.equal(status.installed, true);
  assert.ok(status.bytes >= manifest.files.reduce((sum, file) => sum + file.size, 0));
}));

test("installed.json with a missing file is not installed", withTempDir((dir) => {
  installVoiceFolder(dir);
  fs.rmSync(path.join(dir, "cuda", "cublasLt64_12.dll"));
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
}));

test("installed.json with a wrong size, revision or cublas version is not installed", withTempDir((dir) => {
  const manifest = installVoiceFolder(dir);
  fs.appendFileSync(path.join(dir, "model", "model.bin"), "more");
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
  fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir);
  installVoiceFolder(dir, { model_revision: "0".repeat(40) });
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
  fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir);
  installVoiceFolder(dir, { cublas: "12.0.0.0" });
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
  assert.ok(manifest.files.length === 7);
}));

test("installed.json that omits a required file, escapes the folder or is corrupt is not installed and never throws", withTempDir((dir) => {
  const manifest = installVoiceFolder(dir);
  installVoiceFolder(dir, { files: manifest.files.slice(1) });
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
  installVoiceFolder(dir, { files: [...manifest.files, { path: "../outside.bin", size: 0 }] });
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
  installVoiceFolder(dir, { files: "nope" });
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
  fs.writeFileSync(path.join(dir, "installed.json"), "{ not json");
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
  fs.rmSync(path.join(dir, "installed.json"));
  assert.equal(voiceComponentsStatus(dir, "win32", NO_OVERRIDES).installed, false);
}));

test("model and cuda overrides count as installed for tests", withTempDir((dir) => {
  const model = path.join(dir, "m");
  const cuda = path.join(dir, "c");
  fs.mkdirSync(model);
  fs.mkdirSync(cuda);
  const env = { ATHENA_VOICE_MODEL_DIR: model, ATHENA_VOICE_CUDA_DIR: cuda };
  const voiceDir = path.join(dir, "voice");
  assert.equal(voiceComponentsStatus(voiceDir, "win32", env).installed, false, "empty folders do not count");
  for (const name of MODEL_FILES) fs.writeFileSync(path.join(model, name), "x");
  assert.equal(voiceComponentsStatus(voiceDir, "win32", env).installed, false, "cuda files are still missing");
  for (const name of CUDA_FILES) fs.writeFileSync(path.join(cuda, name), "x");
  assert.equal(voiceComponentsStatus(voiceDir, "win32", env).installed, true);
  assert.equal(voiceComponentsStatus(voiceDir, "linux", env).installed, false);
  assert.equal(voiceComponentsStatus(voiceDir, "win32", { ATHENA_VOICE_MODEL_DIR: model }).installed, false);
}));

// The installer is stood in for by node running a small script that prints what install.py prints.
function scriptLaunch(source) {
  return { command: process.execPath, args: ["-e", source], env: process.env, cwd: os.tmpdir() };
}

test("install reports progress that never steps back, accepts escaped JSON, and resolves on done", async () => {
  const seen = [];
  const run = installVoiceComponents(
    scriptLaunch(`
      const lines = [
        '{"event":"progress","done":10,"total":100,"file":"model/model.bin"}',
        '{"event":"progress","done":5,"total":100,"file":"model/model.bin"}',
        '{"event":"progress","done":40,"total":100,"file":"caf\\\\u00e9"}',
        '{"event":"done"}',
      ];
      process.stdout.write(lines.join("\\n") + "\\n");
    `),
    (progress) => seen.push(progress),
  );
  await run.done;
  assert.deepEqual(seen.map((p) => p.done), [10, 10, 40]);
  assert.deepEqual(seen.map((p) => p.total), [100, 100, 100]);
  assert.equal(seen[2].file, "café");
});

test("install rejects with the installer's message", async () => {
  const run = installVoiceComponents(
    scriptLaunch(`console.log(JSON.stringify({event:"error",message:"There is not enough free space."})); process.exit(1);`),
    () => undefined,
  );
  await assert.rejects(run.done, /There is not enough free space\./);
});

test("install that exits without done is an error", async () => {
  const run = installVoiceComponents(scriptLaunch(`process.exit(3);`), () => undefined);
  await assert.rejects(run.done, /code 3/);
});

test("cancelling the install kills the process", async () => {
  const run = installVoiceComponents(
    scriptLaunch(`console.log(JSON.stringify({event:"progress",done:1,total:2,file:"a"})); setInterval(() => {}, 1000);`),
    () => undefined,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  run.cancel();
  await assert.rejects(run.done, (error) => error.name === "VoiceInstallCancelled");
});


function removeLaunch(response) {
  const launch = scriptLaunch(`
    if (process.argv.at(-1) !== "--remove") process.exit(2);
    console.log(JSON.stringify(${JSON.stringify(response)}));
  `);
  launch.args.push("--");
  return launch;
}

test("removal requires confirmed stop and invokes the installer with --remove", withTempDir(async (dir) => {
  installVoiceFolder(dir);
  const launch = removeLaunch({ event: "done" });
  await assert.rejects(removeVoiceComponents(launch, async () => { throw new Error("still alive"); }), /still alive/);
  assert.ok(fs.existsSync(path.join(dir, "installed.json")));
  let stopped = false;
  await removeVoiceComponents(launch, async () => { stopped = true; });
  assert.equal(stopped, true);
}));

test("remove relays the installer lock or relative file error", async () => {
  for (const message of ["Voice components are being installed by another ATHENA window.", "Could not remove the voice components: cuda/file.dll"]) {
    await assert.rejects(removeVoiceComponents(removeLaunch({ event: "error", message }), async () => {}), { message });
  }
});

test("cancel and immediate retry wait for close and keep attempt IDs separate", async () => {
  const { VoiceDownloads } = await import("../dist-electron/voice-install.js");
  const runs = [];
  const downloads = new VoiceDownloads();
  const begin = (id) => downloads.start(id, () => {
    const run = { cancel() { this.cancelled = true; } };
    run.done = new Promise((resolve, reject) => Object.assign(run, { resolve, reject }));
    runs.push(run);
    return run;
  });
  const first = begin("old");
  let settled = false;
  const cancelled = downloads.cancel("old").then(() => { settled = true; });
  const next = begin("new");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].cancelled, true);
  runs[0].reject(new Error("cancelled"));
  await assert.rejects(first, /cancelled/);
  await cancelled;
  assert.equal(runs.length, 2);
  await downloads.cancel("old");
  assert.equal(runs[1].cancelled, undefined);
  runs[1].resolve();
  assert.equal(await next, "new");
  assert.equal(downloads.busy, false);
});
