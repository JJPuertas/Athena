// Real coordinator instructions and Windows PowerShell, confined to synthetic workspaces.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { first, laboratory, work } from "./orchestrator-fixture.mjs";

const windows = process.platform === "win32" ? test : test.skip;
const helper = fileURLToPath(new URL("../../scripts/Publish-Athena.ps1", import.meta.url));
const dist = fileURLToPath(new URL("../dist-electron/", import.meta.url));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const text = file => fs.readFileSync(file, "utf8");
const command = (cwd, ...args) => new Promise((resolve, reject) => {
  const ps = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const child = spawn(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", ...args],
    { cwd, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  let message = "";
  child.stdout.on("data", chunk => { message += chunk; });
  child.stderr.on("data", chunk => { message += chunk; });
  child.once("error", reject);
  child.once("close", (code, signal) => signal ? reject(Error(signal)) : resolve({ code, message }));
});
const success = result => {
  assert.equal(result.code, 0, result.message);
  assert.match(result.message, /Published/);
};
const denied = result => assert.notEqual(result.code, 0, result.message);
function instructions(paths, publisher) {
  const readme = text(paths.readmePath);
  const blocks = [...readme.matchAll(/```powershell\n([\s\S]*?)\n```/g)].map(match => match[1]);
  assert.equal(blocks.length, 3);
  for (const block of blocks) {
    assert.ok(block.startsWith("& " + quote(publisher) + " -Mailbox " + quote(path.basename(paths.dir))));
  }
  return blocks;
}

function example(cwd, block) {
  // The trusted example is the only program. Prompt content is passed separately as data.
  const source = path.join(cwd, "example.ps1");
  fs.writeFileSync(source, "\ufeff$ErrorActionPreference = 'Stop'\n" + block + "\n");
  return command(cwd, source);
}

test("the installed resources include the publisher alongside scripts", () => {
  const config = text(new URL("../electron-builder.yml", import.meta.url));
  assert.match(config, /from: \.\.\/scripts\s+to: scripts/);
  assert.ok(fs.statSync(helper).isFile());
});

windows("Gemini can follow three generated blocks from a project root without a second rename command", async t => {
  const x = await laboratory(t);
  const [brief, task, review] = instructions(x.paths, helper);
  success(await example(x.workspace, brief));
  success(await example(x.workspace, task));
  await x.tick(4);
  assert.equal(x.launches.length, 1);
  const attempt = x.row().attempt;
  await x.answer("Conclusion: Both dates matter\nEvidence: 45 minutes\nFiles: none\nTests: Midnight measured 45 minutes\nBlockers: none\n"
    + "<!-- athena:complete " + first + " " + attempt + " -->\n");
  const status = text(x.paths.statusPath);
  const id = status.match(/Attempt: ([a-f0-9]{24})/)[1];
  const hash = status.match(/SHA-256: ([a-f0-9]{64})/)[1];
  assert.equal(x.engine.snapshot(x.chief.id).verified, 0);
  success(await example(x.workspace, review.replace("<attempt>", id).replace("<hash>", hash)));
  await x.tick(3);
  assert.equal(x.engine.snapshot(x.chief.id).verified, 1);
});

windows("the packaged module uses resources/scripts even with quotes, spaces and a project decoy", async t => {
  const x = await laboratory(t);
  const resources = path.join(x.workspace, "Ana's ATHENA á", "resources");
  const app = path.join(resources, "app.asar");
  const installed = path.join(resources, "scripts", "Publish-Athena.ps1");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.copyFileSync(helper, installed);
  fs.mkdirSync(path.join(x.workspace, "scripts"));
  fs.writeFileSync(path.join(x.workspace, "scripts", path.basename(helper)), "throw 'Untrusted script'");
  const modules = path.join(app, "dist-electron");
  fs.mkdirSync(modules, { recursive: true });
  for (const file of fs.readdirSync(dist).filter(f => f.endsWith(".js"))) {
    fs.copyFileSync(path.join(dist, file), path.join(modules, file));
  }
  fs.writeFileSync(path.join(app, "package.json"), '{"type":"module"}');
  const { OrchestratorEngine, orchestratorMailboxPaths } = await import(pathToFileURL(path.join(app, "dist-electron/orchestrator.js")));
  const engine = new OrchestratorEngine(x.host, { setTimer: () => 1, clearTimer: () => {} });
  x.engine.shutdown();
  const project = path.join(x.workspace, "Área de revisión");
  fs.mkdirSync(project);
  const chief = { ...x.chief, workspace: project };
  x.panes[0] = chief;
  try {
    await engine.enable(chief, x.id);
    const paths = orchestratorMailboxPaths(project, x.id);
    const [brief] = instructions(paths, installed);
    success(await example(project, brief));
    assert.equal(JSON.parse(text(path.join(paths.dir, "brief.json"))).integrator, "coordinator");
    await engine.disable(chief.id);
    fs.unlinkSync(installed);
    await engine.enable(chief, "bac10001");
    const fallback = text(orchestratorMailboxPaths(project, "bac10001").readmePath);
    assert.doesNotMatch(fallback, /Publish-Athena/);
    assert.match(fallback, /rename atomically/);
    assert.match(fallback, /```task\nprotocol: 2\nmodel: default\neffort: medium\n/);
  } finally { engine.shutdown(); }
});

windows("concurrent writers publish one intact UTF-8 task and preserve foreign temporary files", async t => {
  const x = await laboratory(t);
  const foreign = path.join(x.paths.tasksDir, ".publish-foreign.tmp");
  fs.writeFileSync(foreign, "keep");
  const body = "Árbol, 'single', \"double\", $(throw 42), $env:TEMP\r\n第二行 🌙";
  const values = [body, body + " otra opción"].map(value => work("protocol: 2\n", value));
  const publish = value => command(x.workspace, helper, "-Mailbox", x.id, "-Kind", "task", "-Task", first, "-Text", value);
  const results = await Promise.all(values.map(publish));
  assert.deepEqual(results.map(r => r.code).sort(), [0, 1]);
  assert.deepEqual(fs.readFileSync(path.join(x.paths.tasksDir, first)), Buffer.from(values[results.findIndex(r => !r.code)]));
  assert.deepEqual(fs.readdirSync(x.paths.tasksDir).sort(), [".publish-foreign.tmp", first]);
  assert.equal(text(foreign), "keep");
});

windows("replacing a brief or review requires an explicit request and an existing regular file", async t => {
  const x = await laboratory(t);
  const brief = { objective: "Check dates", limits: "Read only", acceptance: "Check elapsed time", integrator: "coordinator" };
  const review = { attempt: "1".repeat(24), sha256: "f".repeat(64), verdict: "accept",
    decision: "Use both dates", verification: "Reran the overnight test and measured 45 minutes" };
  for (const [kind, data, field, target] of [
    ["brief", brief, "objective", "brief.json"], ["review", review, "decision", "reviews/" + first + ".json"],
  ]) {
    const file = path.join(x.paths.dir, target);
    const save = (value, ...args) => command(x.workspace, helper, "-Mailbox", x.id, "-Kind", kind,
      ...(kind === "review" ? ["-Task", first] : []), "-Text", JSON.stringify(value), ...args);
    const changed = { ...data, [field]: "Consider the full dates" };
    denied(await save(data, "-Replace"));
    success(await save(data));
    denied(await save(changed));
    assert.deepEqual(JSON.parse(text(file)), data);
    success(await save(changed, "-Replace"));
    assert.deepEqual(JSON.parse(text(file)), changed);
    assert.ok(!fs.readdirSync(path.dirname(file)).some(name => name.startsWith(".publish-")));
  }
});

windows("invalid metadata and oversized tasks are rejected before the mailbox changes", async t => {
  const x = await laboratory(t);
  const run = (...args) => command(x.workspace, helper, "-Mailbox", x.id, ...args);
  denied(await run("-Kind", "task", "-Task", "../" + first, "-Text", work()));
  denied(await run("-Kind", "task", "-Task", "99999999999999999-codex-task.md", "-Text", work()));
  denied(await run("-Kind", "task", "-Task", first, "-Replace", "-Text", work()));
  denied(await run("-Kind", "brief", "-Text", '{"objective":"broken"'));
  const incomplete = { attempt: "1".repeat(24), sha256: "f".repeat(64), verdict: "accept", decision: "Use both dates" };
  denied(await run("-Kind", "review", "-Task", first, "-Text", JSON.stringify(incomplete)));
  const call = "& " + quote(helper) + " -Mailbox " + x.id;
  const header = "model: default\neffort: medium\n---\n";
  const publish = call + " -Kind task -Task " + first + " -Text ";
  denied(await example(x.workspace, publish + "(" + quote(header) + " + ('á' * 524288))"));
  const brief = JSON.stringify({ objective: "Check dates", limits: "Read only", acceptance: "45 min", integrator: "coordinator" });
  denied(await example(x.workspace, call + " -Kind brief -Text (" + quote(brief) + ").PadRight(16385)"));
  assert.deepEqual(fs.readdirSync(x.paths.tasksDir), []);
  assert.deepEqual(fs.readdirSync(path.join(x.paths.dir, "reviews")), []);
  assert.ok(!fs.existsSync(path.join(x.paths.dir, "brief.json")));
  success(await example(x.workspace, publish + "(" + quote(header) + ").PadRight(1MB, 'x')"));
  assert.equal(fs.statSync(path.join(x.paths.tasksDir, first)).size, 1_048_576);
});

windows("a junction cannot redirect the Windows publisher", async t => {
  const x = await laboratory(t);
  const other = path.join(x.workspace, "other");
  fs.mkdirSync(other);
  fs.rmdirSync(x.paths.tasksDir);
  try {
    fs.symlinkSync(other, x.paths.tasksDir, "junction");
  } catch (error) {
    // Node on exFAT can return EISDIR for an unsupported junction. Require it on NTFS.
    if (process.env.TEST_NTFS === "1" || !["EPERM", "EINVAL", "EISDIR", "ENOTSUP", "UNKNOWN"].includes(error.code)) throw error;
    return t.skip("No junction support in this temporary directory");
  }
  try {
    denied(await command(x.workspace, helper, "-Mailbox", x.id, "-Kind", "task", "-Task", first, "-Text", work()));
    assert.deepEqual(fs.readdirSync(other), []);
  } finally { fs.unlinkSync(x.paths.tasksDir); }
});
