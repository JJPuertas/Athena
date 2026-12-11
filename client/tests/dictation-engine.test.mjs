import assert from "node:assert/strict";
import test from "node:test";

import { DictationEngine } from "../src/voice/dictation-engine.ts";
import { CAPTURE_ERROR_TEXT, CaptureError } from "../src/voice/capture.ts";

// A main process and a microphone made of records: every call lands in `log`, in order. A capture opens at once
// unless the test holds it, and stop() can be held or made to fail.
function harness() {
  const log = [];
  const voiceListeners = new Set();
  const host = {
    failStart: null,
    failFinish: null,
    async voiceStatus() { return { supported: true, installed: true, bytes: 1, downloadBytes: 10, directory: "/voice" }; },
    async voiceInstall() { return this.voiceStatus(); },
    async voiceCancelInstall() {},
    onVoiceInstallProgress() { return () => {}; },
    voiceStart(session) {
      if (host.failStart) throw new Error(host.failStart);
      log.push(`start:${session}`);
    },
    voiceAudio(session) { log.push(`audio:${session}`); },
    voiceFinish(session) {
      if (host.failFinish) throw new Error(host.failFinish);
      log.push(`finish:${session}`);
    },
    voiceCancel(session) { log.push(`cancel:${session}`); },
    onVoiceEvent(listener) { voiceListeners.add(listener); return () => voiceListeners.delete(listener); },
    async submitDictation(id, text) { log.push(`submit:${id}:${text}`); },
  };
  const mic = { holdOpen: false, holdStop: false, failOpen: null, failStop: null, releases: [] };
  const startCapture = (options) => {
    return new Promise((resolve, reject) => {
      const open = () => {
        if (mic.failOpen) return reject(mic.failOpen);
        if (options.signal.aborted) return reject(new DOMException("aborted", "AbortError"));
        log.push("capture:open");
        resolve({
          stop: () => new Promise((done, fail) => {
            const finish = () => {
              options.onPcm(new Int16Array(4)); // the last partial block
              log.push("capture:stop");
              if (mic.failStop) fail(new Error(mic.failStop)); else done();
            };
            if (mic.holdStop) mic.releases.push(finish); else finish();
          }),
        });
      };
      if (mic.holdOpen) mic.releases.push(open); else open();
    });
  };
  let counter = 0;
  const engine = new DictationEngine({ host, startCapture, newSession: () => `s${++counter}` });
  const disconnect = engine.connect();
  const emit = (event) => { for (const listener of voiceListeners) listener(event); };
  const pane = (id) => engine.getSnapshot().state.panes[id];
  const release = () => { const pending = mic.releases.splice(0); for (const run of pending) run(); };
  return { engine, host, mic, log, emit, pane, release, disconnect };
}

const session = (id) => ({ id, title: id.toUpperCase(), status: "running" });
const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
const without = (log, prefix) => log.filter((entry) => !entry.startsWith(prefix));

test("A to B: A's microphone is emptied into A, A finishes, then B starts and opens its own", async () => {
  const { engine, log, pane } = harness();
  await settle();
  await engine.toggle(session("a"));
  await settle();
  await engine.toggle(session("b"));
  await settle();
  assert.equal(pane("a").status, "finishing");
  assert.equal(pane("b").status, "loading");
  assert.deepEqual(log, ["start:s1", "capture:open", "audio:s1", "capture:stop", "finish:s1", "start:s2", "capture:open"]);
});

test("a start still queued when its pane stops never opens the microphone", async () => {
  const { engine, mic, log, release } = harness();
  await settle();
  await engine.toggle(session("a"));
  await settle();
  mic.holdStop = true;
  await engine.toggle(session("b")); // A's stop is held, so B's start waits behind it
  await engine.toggle(session("b")); // and B stops before its turn
  await settle();
  mic.holdStop = false;
  release();
  await settle();
  assert.deepEqual(without(log, "audio:"), ["start:s1", "capture:open", "capture:stop", "finish:s1", "start:s2", "finish:s2"]);
});

test("a capture whose stop fails still finishes its session", async () => {
  const { engine, mic, log, pane, emit } = harness();
  await settle();
  await engine.toggle(session("a"));
  await settle();
  mic.failStop = "the device went away";
  await engine.toggle(session("a"));
  await settle();
  assert.ok(log.includes("finish:s1"));
  emit({ event: "finished", session: "s1" });
  assert.equal(pane("a").status, "muted");
});

test("a start the main process refuses puts the pane in error instead of loading forever", async () => {
  const { engine, host, log, pane } = harness();
  await settle();
  host.failStart = "An object could not be cloned.";
  await engine.toggle(session("a"));
  await settle();
  assert.equal(pane("a").status, "error");
  assert.equal(pane("a").error, "Dictation could not start: the voice process did not launch.");
  assert.equal(engine.getSnapshot().state.listeningPaneId, null);
  assert.ok(!log.includes("capture:open"));
  assert.ok(log.includes("cancel:s1"));
});

test("a microphone that cannot open puts the pane in error and drops its session", async () => {
  const { engine, mic, log, pane } = harness();
  await settle();
  mic.failOpen = new CaptureError("blocked");
  await engine.toggle(session("a"));
  await settle();
  assert.equal(pane("a").status, "error");
  assert.equal(pane("a").error, CAPTURE_ERROR_TEXT.blocked);
  assert.deepEqual(log, ["start:s1", "cancel:s1"]);
});

test("a finish the main process refuses does not leave the pane finishing", async () => {
  const { engine, host, pane } = harness();
  await settle();
  await engine.toggle(session("a"));
  await settle();
  host.failFinish = "The IPC channel is closed.";
  await engine.toggle(session("a"));
  await settle();
  assert.equal(pane("a").status, "error");
  assert.equal(pane("a").error, "Dictation stopped: the voice process ended.");
});

test("after unmount nothing queued runs, the microphone closes and every session still held is cancelled", async () => {
  const { engine, mic, log, release, disconnect } = harness();
  await settle();
  await engine.toggle(session("a"));
  await settle();
  mic.holdStop = true;
  await engine.toggle(session("b")); // A finishing with its stop held; B's start queued behind it
  await settle();
  disconnect();
  mic.holdStop = false;
  release();
  await settle();
  assert.ok(log.includes("cancel:s1"), "the finishing session is cancelled");
  assert.ok(!log.includes("start:s2"), "the queued start does not run");
  assert.equal(log.filter((entry) => entry === "capture:open").length, 1);
});

test("a send always ends: a submit that throws leaves the pane in error with its text and its tray", async () => {
  const { engine, host, pane, emit } = harness();
  await settle();
  await engine.toggle(session("a"));
  await settle();
  emit({ event: "final", session: "s1", text: "Hola." });
  await engine.toggle(session("a"));
  await settle();
  emit({ event: "finished", session: "s1" });
  engine.hideTray("a");
  host.submitDictation = () => { throw new Error("The pane went away."); };
  engine.send(session("a"));
  assert.equal(pane("a").sending, false);
  assert.equal(pane("a").status, "error");
  assert.equal(pane("a").error, "The pane went away.");
  assert.equal(pane("a").draft, "Hola.");
  assert.equal(pane("a").trayOpen, true);
});

test("components removed in Settings are known at once: the next click asks for the download", async () => {
  const { engine, host, log, pane } = harness();
  await settle();
  assert.equal(engine.getSnapshot().components.installed, true);
  host.voiceStatus = async () => ({ supported: true, installed: false, bytes: 0, downloadBytes: 10, directory: "/voice" });
  engine.adoptComponents({ supported: true, installed: false, bytes: 0, downloadBytes: 10, directory: "/voice" });
  assert.equal(engine.getSnapshot().components.installed, false);
  await engine.toggle(session("a"));
  await settle();
  assert.equal(pane("a").status, "confirm-download");
  assert.deepEqual(log, []);
});


test("unmount cancels a closing pane even while its final block is flushing", async () => {
  const { engine, mic, log, release, disconnect } = harness();
  await settle();
  await engine.toggle(session("a"));
  await settle();
  mic.holdStop = true;
  engine.syncSessions([]);
  await settle();
  disconnect();
  release();
  await settle();
  assert.deepEqual(log.filter((e) => e.startsWith("cancel:")), ["cancel:s1"]);
});

test("a delayed status cannot open a microphone after leaving the room", async () => {
  const { engine, host, log } = harness();
  await settle();
  const ready = await host.voiceStatus();
  engine.adoptComponents({ ...ready, installed: false });
  let release;
  host.voiceStatus = () => new Promise((resolve) => { release = resolve; });
  const click = engine.toggle(session("a"));
  engine.muteAll("room");
  release(ready);
  await click;
  await settle();
  assert.deepEqual(log, []);
});

test("an old installer cannot settle or clear a newer retry", async () => {
  const { engine, host, pane } = harness();
  await settle();
  const ready = await host.voiceStatus();
  host.voiceStatus = async () => ({ ...ready, installed: false });
  engine.adoptComponents(await host.voiceStatus());
  const jobs = [];
  host.voiceInstall = (id) => new Promise((resolve, reject) => jobs.push({ id, resolve, reject }));
  await engine.toggle(session("a"));
  engine.confirmDownload("a");
  await settle();
  engine.cancelDownload("a");
  await engine.toggle(session("a"));
  engine.confirmDownload("a");
  await settle();
  assert.equal(jobs.length, 2);
  assert.notEqual(jobs[0].id, jobs[1].id);
  jobs[0].reject(new Error("cancelled"));
  await settle();
  assert.equal(pane("a").status, "downloading");
  jobs[1].resolve({ ...ready, attemptId: jobs[1].id });
  await settle();
  assert.equal(pane("a").voiceReady, true);
});
