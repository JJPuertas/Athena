import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

import {
  encodeVoiceFrame,
  resolveVoiceLaunch,
  VOICE_IDLE_MS,
  VOICE_MAX_QUEUED_BYTES,
  VoiceLineDecoder,
  VoiceWorkerHost,
} from "../dist-electron/voice-worker.js";

// A stand-in for the voice process. Its stdin keeps what it was given; with `stall` it accepts at most
// `highWaterMark` bytes until release() is called, which is what a worker that stopped reading looks like.
class FakeChild extends EventEmitter {
  constructor({ stall = false } = {}) {
    super();
    this.written = [];
    this.pendingCallbacks = [];
    this.killed = 0;
    this.exitCode = null;
    this.signalCode = null;
    const owner = this;
    this.stdin = new Writable({
      highWaterMark: 16,
      write(chunk, _encoding, callback) {
        owner.written.push(Buffer.from(chunk));
        if (stall) owner.pendingCallbacks.push(callback);
        else callback();
      },
    });
    this.stdin.on("error", () => undefined);
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
  }
  release() {
    for (const callback of this.pendingCallbacks.splice(0)) callback();
  }
  kill(signal) {
    this.killed += 1;
    this.lastSignal = signal;
    return true;
  }
  die(code) {
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
  say(event) {
    this.stdout.write(`${JSON.stringify(event)}\n`);
  }
  frames() {
    const bytes = Buffer.concat(this.written);
    const frames = [];
    for (let offset = 0; offset < bytes.length; ) {
      const length = bytes.readUInt32LE(offset + 1);
      frames.push({ kind: bytes[offset], data: bytes.subarray(offset + 5, offset + 5 + length) });
      offset += 5 + length;
    }
    return frames;
  }
  commands() {
    return this.frames().filter((frame) => frame.kind === 1).map((frame) => JSON.parse(frame.data.toString("utf8")));
  }
}

const LAUNCH = { command: "voice", args: [], env: {}, cwd: "." };

function makeHost(options = {}) {
  const children = [];
  const events = [];
  const spawnCalls = [];
  const host = new VoiceWorkerHost({
    launch: () => LAUNCH,
    onEvent: (event) => events.push(event),
    spawnImpl: (command, args, spawnOptions) => {
      spawnCalls.push({ command, args, spawnOptions });
      const child = new FakeChild(options.child);
      children.push(child);
      return child;
    },
    ...options.host,
  });
  return { host, children, events, spawnCalls };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("frames carry kind and little-endian length", () =>
  assert.deepEqual([...encodeVoiceFrame(2, Uint8Array.from([7, 8, 9]))], [2, 3, 0, 0, 0, 7, 8, 9]));

test("split UTF-8 and partial lines are decoded once complete", () => {
  const decoder = new VoiceLineDecoder();
  const line = Buffer.from('{"event":"final","session":"a","text":"canción"}\n');
  const cut = line.indexOf(0xc3) + 1; // inside the two bytes of "ó"
  assert.deepEqual(decoder.push(line.subarray(0, cut)), []);
  assert.deepEqual(decoder.push(line.subarray(cut)), [{ event: "final", session: "a", text: "canción" }]);
});

test("decoder accepts ASCII-escaped JSON and ignores lines that are not events", () => {
  const decoder = new VoiceLineDecoder();
  const escaped = '{"event":"final","session":"a","text":"canci\\u00f3n"}\n';
  assert.deepEqual(decoder.push(Buffer.from(`not json\n${escaped}[1]\n\n`)), [
    { event: "final", session: "a", text: "canción" },
  ]);
});

test("the first start spawns once, with default pipe stdio, and sends the start command", () => {
  const { host, children, spawnCalls } = makeHost();
  host.start("a", [["foo", "bar"]]);
  host.start("b", []);
  assert.equal(children.length, 1);
  assert.equal(spawnCalls[0].spawnOptions.windowsHide, true);
  assert.equal("stdio" in spawnCalls[0].spawnOptions, false, "default stdio is 'pipe', never 'overlapped'");
  assert.deepEqual(children[0].commands(), [
    { cmd: "start", session: "a", corrections: [["foo", "bar"]] },
    { cmd: "start", session: "b", corrections: [] },
  ]);
  host.dispose();
});

test("audio, finish and cancel only reach the active session", () => {
  const { host, children } = makeHost();
  host.audio("a", Uint8Array.from([1, 2])); // nothing started yet
  host.start("a", []);
  host.audio("a", Uint8Array.from([1, 2]));
  host.audio("other", Uint8Array.from([3, 4]));
  host.finish("other");
  host.finish("a");
  const frames = children[0].frames();
  assert.deepEqual(frames.map((frame) => frame.kind), [1, 2, 1]);
  assert.deepEqual(JSON.parse(frames[2].data.toString()), { cmd: "finish", session: "a" });
  host.dispose();
});

test("events pass through and a stopped status is only reported by the host", () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  children[0].say({ event: "status", state: "ready", device: "fake" });
  children[0].say({ event: "final", session: "a", text: "hola" });
  return tick().then(() => {
    assert.deepEqual(events, [
      { event: "status", state: "ready", device: "fake" },
      { event: "final", session: "a", text: "hola" },
    ]);
    host.dispose();
  });
});

test("unexpected exit reports one error and the next start respawns", async () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  const first = children[0];
  first.die(3); // the process exits...
  first.stdin.destroy(new Error("EPIPE")); // ...the pipe breaks...
  first.emit("error", new Error("late failure")); // ...and the process reports it as well
  first.emit("close", 3, null);
  await tick();
  assert.deepEqual(events, [
    { event: "error", session: "a", message: "Dictation stopped: the voice process exited (code 3)." },
    { event: "status", state: "stopped" },
  ]);
  host.start("b", []);
  assert.equal(children.length, 2);
  assert.deepEqual(children[1].commands(), [{ cmd: "start", session: "b", corrections: [] }]);
  host.dispose();
});

test("a pipe error alone reports nothing and kills the child; a later child error reports once", async () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  const child = children[0];
  child.stdin.destroy(new Error("EPIPE"));
  await tick();
  assert.deepEqual(events, [], "nothing is reported until the process has ended");
  assert.equal(child.killed >= 1, true);
  child.emit("error", new Error("late"));
  child.die(7);
  assert.deepEqual(events.map((event) => event.message ?? event.state), [
    "Dictation could not start: the voice process failed to launch.",
    "stopped",
  ]);
});

test("a pipe error then an exit gives exactly one error with the real code and one stopped", async () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  children[0].stdin.destroy(new Error("EPIPE"));
  await tick();
  children[0].die(7);
  assert.deepEqual(events, [
    { event: "error", session: "a", message: "Dictation stopped: the voice process exited (code 7)." },
    { event: "status", state: "stopped" },
  ]);
});

test("a process that fails to launch reports it once, then stopped", () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  children[0].emit("error", Object.assign(new Error("spawn voice ENOENT"), { code: "ENOENT" }));
  children[0].die(-4058);
  assert.deepEqual(events, [
    { event: "error", session: "a", message: "Dictation could not start: the voice process failed to launch." },
    { event: "status", state: "stopped" },
  ]);
  host.start("b", []);
  assert.equal(children.length, 2);
});

test("starts are refused with an error while the components are being removed", () => {
  const { host, children, events } = makeHost();
  host.refuseStarts("Voice components are being removed.");
  host.start("a", [["x", "y"]]);
  assert.equal(children.length, 0, "the process is not respawned");
  assert.deepEqual(events, [{ event: "error", session: "a", message: "Voice components are being removed." }]);
  host.refuseStarts(null);
  host.start("b", []);
  assert.equal(children.length, 1);
  host.dispose();
});

test("stopAndReport tells the renderer: an error for the active session, then stopped", async () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  const stopping = host.stopAndReport("Dictation stopped: the voice components were removed.");
  children[0].die(null);
  await stopping;
  assert.deepEqual(events, [
    { event: "error", session: "a", message: "Dictation stopped: the voice components were removed." },
    { event: "status", state: "stopped" },
  ]);
  events.length = 0;
  await host.stopAndReport("unused");
  assert.deepEqual(events, [], "nothing to report when no process was running");
});

test("stopAndReport without an active session only reports stopped", async () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  children[0].say({ event: "finished", session: "a" });
  await tick();
  events.length = 0;
  const stopping = host.stopAndReport("unused");
  children[0].die(null);
  await stopping;
  assert.deepEqual(events, [{ event: "status", state: "stopped" }]);
});

test("stop cannot hang on a process that never exits", async () => {
  const { host, children } = makeHost({ host: { stopTimeoutMs: 30 } });
  host.start("a", []);
  const stop = host.stop();
  assert.equal(host.stop(), stop);
  await assert.rejects(stop, /did not exit/);
  await assert.rejects(host.stop(), /did not exit/);
  children[0].die(null);
  await host.stop();
  assert.equal(children[0].lastSignal, "SIGKILL");
});

test("cancelActive cancels the session of a renderer that went away", () => {
  const { host, children } = makeHost();
  host.cancelActive(); // nothing is running: harmless
  host.start("a", []);
  host.cancelActive();
  assert.deepEqual(children[0].commands().at(-1), { cmd: "cancel", session: "a" });
  host.dispose();
});

test("a death with no session reports a null session", () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  children[0].say({ event: "finished", session: "a" });
  return tick().then(() => {
    events.length = 0;
    children[0].die(1);
    assert.equal(events[0].session, null);
    assert.equal(events[1].state, "stopped");
    host.dispose();
  });
});

test("backpressure waits for drain and keeps the order", async () => {
  const { host, children } = makeHost({ child: { stall: true } });
  host.start("a", []);
  const child = children[0];
  host.audio("a", Buffer.alloc(100, 1));
  host.audio("a", Buffer.alloc(100, 2));
  host.finish("a");
  await tick();
  assert.equal(child.written.length, 1, "only the first write is in flight while the pipe is full");
  for (let i = 0; i < 6; i += 1) {
    child.release();
    await tick();
  }
  assert.deepEqual(
    child.frames().map((frame) => frame.kind),
    [1, 2, 2, 1],
  );
  assert.equal(child.frames()[1].data[0], 1);
  assert.equal(child.frames()[2].data[0], 2);
  host.dispose();
});

test("overflow stops the session with an error and a cancel", async () => {
  const { host, children, events } = makeHost({ child: { stall: true } });
  host.start("a", []);
  const child = children[0];
  const chunk = Buffer.alloc(64_000, 5);
  for (let sent = 0; sent <= VOICE_MAX_QUEUED_BYTES + chunk.length; sent += chunk.length) host.audio("a", chunk);
  assert.deepEqual(events, [{ event: "error", session: "a", message: "Dictation fell behind and stopped." }]);
  // Nothing more is accepted for the cancelled session, and the cancel goes out once the pipe drains.
  host.audio("a", chunk);
  for (let i = 0; i < 40; i += 1) {
    child.release();
    await tick();
  }
  const commands = child.commands();
  assert.deepEqual(commands.at(-1), { cmd: "cancel", session: "a" });
  assert.equal(child.frames().filter((frame) => frame.kind === 2).length, 0, "no stale audio is written after the cancel");
  host.dispose();
});

test("idle worker is stopped after idleMs and reports stopped", async () => {
  const { host, children, events } = makeHost({ host: { idleMs: 20 } });
  host.start("a", []);
  children[0].say({ event: "finished", session: "a" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(children[0].killed >= 1, true);
  assert.deepEqual(events.slice(-1), [{ event: "status", state: "stopped" }]);
  assert.equal(events.filter((event) => event.event === "error").length, 0);
  children[0].die(null);
  host.start("b", []);
  assert.equal(children.length, 2);
  host.dispose();
});

test("an active session keeps the worker alive past idleMs", async () => {
  const { host, children, events } = makeHost({ host: { idleMs: 20 } });
  host.start("a", []);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(children[0].killed, 0);
  assert.deepEqual(events, []);
  host.dispose();
});

test("dispose kills the voice process after sending shutdown", () => {
  const { host, children, events } = makeHost();
  host.start("a", []);
  host.dispose();
  assert.equal(children[0].killed, 1);
  assert.deepEqual(children[0].commands().at(-1), { cmd: "shutdown" });
  children[0].die(null);
  assert.deepEqual(events, [], "an intended stop is not an error");
});

test("stop resolves when the process has exited", async () => {
  const { host, children } = makeHost();
  host.start("a", []);
  let resolved = false;
  const stopping = host.stop().then(() => {
    resolved = true;
  });
  await tick();
  assert.equal(resolved, false);
  children[0].die(0);
  await stopping;
  assert.equal(resolved, true);
});

test("launch resolves the packaged executable and the development module", () => {
  const packaged = resolveVoiceLaunch(path.join("C:", "App", "resources", "app.asar"), "V", "worker");
  assert.equal(packaged.command, path.join("C:", "App", "resources", "backend-runtime", "athena-backend", process.platform === "win32" ? "athena-backend.exe" : "athena-backend"));
  assert.deepEqual(packaged.args, ["--voice-worker", "--voice-dir", "V"]);
  assert.equal(packaged.cwd, path.join("C:", "App", "resources"));
  assert.equal(packaged.env.PYTHONPATH, "");
  assert.equal(packaged.env.HF_HUB_OFFLINE, "1");
  assert.deepEqual(resolveVoiceLaunch(path.join("C:", "App", "resources", "app.asar"), "V", "install").args, ["--voice-install", "--voice-dir", "V"]);

  const saved = { voice: process.env.CONTEXT_WORKSPACE_VOICE_PYTHON, python: process.env.CONTEXT_WORKSPACE_PYTHON, fake: process.env.ATHENA_VOICE_FAKE_ENGINE };
  process.env.CONTEXT_WORKSPACE_VOICE_PYTHON = "voice-python";
  process.env.CONTEXT_WORKSPACE_PYTHON = "other-python";
  process.env.ATHENA_VOICE_FAKE_ENGINE = "1";
  try {
    const appRoot = path.resolve("client");
    const dev = resolveVoiceLaunch(appRoot, "V", "worker");
    assert.equal(dev.command, "voice-python");
    assert.deepEqual(dev.args, ["-m", "backend.voice.worker", "--voice-dir", "V"]);
    assert.equal(dev.cwd, path.resolve(appRoot, ".."));
    assert.ok(dev.env.PYTHONPATH.startsWith(path.resolve(appRoot, "..")));
    assert.equal(dev.env.ATHENA_VOICE_FAKE_ENGINE, "1");
    delete process.env.CONTEXT_WORKSPACE_VOICE_PYTHON;
    assert.equal(resolveVoiceLaunch(appRoot, "V", "install").command, "other-python");
    assert.deepEqual(resolveVoiceLaunch(appRoot, "V", "install").args.slice(0, 2), ["-m", "backend.voice.install"]);
  } finally {
    for (const [key, value] of [["CONTEXT_WORKSPACE_VOICE_PYTHON", saved.voice], ["CONTEXT_WORKSPACE_PYTHON", saved.python], ["ATHENA_VOICE_FAKE_ENGINE", saved.fake]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("voice channels with dictated text stay out of the IPC breadcrumbs", () => {
  // Breadcrumbs are recorded only by the handle() wrapper. voice:start carries corrections, and voice:audio,
  // voice:finish and voice:cancel belong with it, so all four must be ipcMain.on channels, outside the wrapper.
  const source = fs.readFileSync(new URL("../electron/ipc-handlers.ts", import.meta.url), "utf8");
  assert.equal(source.split("recordIpcBreadcrumb(").length - 1, 2, "the definition and the handle() wrapper are the only users");
  for (const channel of ["voice:start", "voice:audio", "voice:finish", "voice:cancel"]) {
    assert.ok(source.includes(`ipcMain.on("${channel}"`), `${channel} is registered with ipcMain.on`);
    assert.equal(source.includes(`handle("${channel}"`), false, `${channel} does not go through handle()`);
  }
  // The renderer going away cancels its session; the install is cancelled at quit; status is polled, so it is hot.
  assert.match(source, /sender\.once\("destroyed"/);
  assert.match(source, /sender\.on\("render-process-gone"/);
  const flat = source.replace(/\r?\n\s*/g, " ");
  assert.ok(flat.includes("disposeVoiceWorker(): void { void voiceInstallation.cancel();"));
  assert.ok(flat.includes('IPC_HOT_CHANNELS = new Set([ "voice:status"'));
  const preload = fs.readFileSync(new URL("../electron/preload.ts", import.meta.url), "utf8");
  assert.match(preload, /onVoiceEvent = createIpcSubscription/);
  assert.match(preload, /onVoiceInstallProgress = createIpcSubscription/);
  // The invoke channels carry no text in their arguments.
  for (const channel of ["voice:status", "voice:install", "voice:cancelInstall", "voice:remove"]) {
    assert.ok(source.includes(`handle("${channel}"`), `${channel} is registered with handle()`);
  }
});

test("the idle limit is ten minutes", () => assert.equal(VOICE_IDLE_MS, 600_000));

test("cancelling the next pane behind backpressure keeps the previous audio and finish", async () => {
  const { host, children } = makeHost({ child: { stall: true } });
  host.start("a", []);
  host.audio("a", Buffer.alloc(100, 1));
  host.finish("a");
  host.start("b", []);
  host.audio("b", Buffer.alloc(200, 2));
  host.cancel("b");
  const child = children[0];
  for (let i = 0; i < 6; i++) {
    child.release();
    await tick();
  }
  assert.deepEqual(child.commands().map(({ cmd, session }) => [cmd, session]), [["start", "a"], ["finish", "a"], ["cancel", "b"]]);
  assert.deepEqual(child.frames().filter((f) => f.kind === 2).map((f) => f.data[0]), [1]);
  assert.equal(host.running.queuedBytes, 0);
  child.die(0);
});

test("stop waits for close after escalation and refuses another worker meanwhile", async () => {
  const { host, children } = makeHost({ host: { stopTimeoutMs: 60 } });
  host.start("a", []);
  let done = false;
  const stopping = host.stop().then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(children[0].lastSignal, "SIGKILL");
  assert.equal(done, false);
  host.start("b", []);
  assert.equal(children.length, 1);
  children[0].die(null);
  await stopping;
});

test("the runtime smoke accepts only complete mono 16 kHz PCM16 fixtures", async () => {
  const { pcmFromWav } = await import("../../scripts/voice-smoke.mjs");
  const wav = fs.readFileSync(new URL("../../tests/fixtures/voice-es-synthetic.wav", import.meta.url));
  assert.ok(pcmFromWav(wav).length > 3200);
  const fmt = wav.indexOf("fmt ") + 8;
  for (const [offset, value] of [[0, 3], [2, 2], [4, 8000], [14, 8]]) {
    const bad = Buffer.from(wav);
    bad.writeUInt16LE(value, fmt + offset);
    assert.throws(() => pcmFromWav(bad), /PCM16/);
  }
  assert.throws(() => pcmFromWav(wav.subarray(0, -2)), /truncated/);
});

test("the runtime smoke reports a closed input pipe and stops writing", async () => {
  const { voiceInput } = await import("../../scripts/voice-smoke.mjs");
  const pipe = new Writable({ write(_frame, _encoding, done) { done(new Error("broken")); } });
  let failed = false;
  const send = voiceInput(pipe, () => { failed = true; });
  await assert.rejects(send(Buffer.of(1)), /input/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failed, true);
  await assert.rejects(send(Buffer.of(2)), /input/);
});

test("an error after spawn holds removal until the child really closes", async () => {
  const { host, children, events } = makeHost({ host: { stopTimeoutMs: 8 } });
  host.start("x", []);
  const child = children[0];
  child.emit("spawn");
  child.emit("error", new Error("could not signal"));
  await assert.rejects(host.stop(), /did not exit/);
  assert.match(events[0].message, /stopped/);
  assert.doesNotMatch(events[0].message, /launch/);
  child.die(1);
  host.start("y", []);
  assert.equal(children.length, 2);
  children[1].die(0);
});
