import assert from "node:assert/strict";
import test from "node:test";

import { floatToPcm16, peakLevel } from "../src/voice/pcm.ts";
import { CAPTURE_ERROR_TEXT, CaptureError, captureErrorFrom, startCapture } from "../src/voice/capture.ts";

test("pcm16 conversion saturates and owns its buffer", () => {
  const out = floatToPcm16(Float32Array.from([0, 1, -1, 2]));
  assert.deepEqual([...out], [0, 32767, -32767, 32767]);
  assert.equal(out.buffer.byteLength, out.byteLength);
});

test("pcm16 conversion of a view does not share the source buffer", () => {
  const source = Float32Array.from([0, 0.25, -0.25, 0, 0]);
  const out = floatToPcm16(source.subarray(1, 3));
  assert.equal(out.length, 2);
  assert.equal(out.buffer.byteLength, 4);
  assert.deepEqual([...out], [8192, -8192]);
  assert.equal(floatToPcm16(Float32Array.from([-2]))[0], -32767);
  assert.equal(floatToPcm16(Float32Array.from([Number.NaN]))[0], 0);
});

test("peakLevel is the largest absolute sample, clamped to 0..1", () => {
  assert.equal(peakLevel(new Float32Array(0)), 0);
  assert.equal(peakLevel(Float32Array.from([0.1, -0.6, 0.3])), Math.fround(0.6));
  assert.equal(peakLevel(Float32Array.from([3, 0])), 1);
});

test("capture errors map to a code", () => {
  const named = (name) => Object.assign(new Error("x"), { name });
  assert.equal(captureErrorFrom(named("NotAllowedError")).code, "blocked");
  assert.equal(captureErrorFrom(named("SecurityError")).code, "blocked");
  assert.equal(captureErrorFrom(named("NotFoundError")).code, "no-device");
  assert.equal(captureErrorFrom(named("OverconstrainedError")).code, "no-device");
  assert.equal(captureErrorFrom(named("NotReadableError")).code, "busy");
  assert.equal(captureErrorFrom(named("AbortError")).code, "busy");
  assert.equal(captureErrorFrom(named("TypeError")).code, "failed");
  assert.equal(captureErrorFrom("boom").code, "failed");
  assert.equal(captureErrorFrom(undefined).code, "failed");
  const own = new CaptureError("busy");
  assert.equal(captureErrorFrom(own), own);
});

test("capture error text is exact", () => {
  assert.deepEqual(CAPTURE_ERROR_TEXT, {
    blocked: "Windows is blocking the microphone for desktop apps. Turn it on in Settings › Privacy & security › Microphone.",
    "no-device": "No microphone found.",
    busy: "The microphone is in use by another app.",
    failed: "The microphone could not be opened.",
    ended: "The microphone stopped.",
  });
  assert.equal(new CaptureError("no-device").message, "No microphone found.");
});

function fakeStream() {
  const stopped = [];
  const track = { stop: () => stopped.push(true), addEventListener() {}, removeEventListener() {} };
  return { stream: { getTracks: () => [track], getAudioTracks: () => [track] }, stopped };
}
const noop = () => undefined;

test("a track that arrives after an abort is stopped and the start rejects with AbortError", async () => {
  const controller = new AbortController();
  const { stream, stopped } = fakeStream();
  let release;
  const gum = new Promise((resolve) => { release = () => resolve(stream); });
  const started = startCapture(
    { deviceId: null, signal: controller.signal, onPcm: noop, onLevel: noop, onEnded: noop },
    { getUserMedia: () => gum },
  );
  const rejected = assert.rejects(started, (error) => error.name === "AbortError");
  controller.abort();
  const prompt = await Promise.race([rejected.then(() => "stopped"), new Promise((resolve) => setImmediate(() => resolve("waiting")))]);
  release();
  await rejected;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompt, "stopped");
  assert.equal(stopped.length, 1);
});

test("an already aborted signal never asks for the microphone", async () => {
  const controller = new AbortController();
  controller.abort();
  let asked = 0;
  await assert.rejects(
    startCapture(
      { deviceId: null, signal: controller.signal, onPcm: noop, onLevel: noop, onEnded: noop },
      { getUserMedia: async () => { asked += 1; return fakeStream().stream; } },
    ),
    (error) => error.name === "AbortError",
  );
  assert.equal(asked, 0);
});

test("a getUserMedia refusal becomes a CaptureError and asks for the chosen device exactly", async () => {
  const controller = new AbortController();
  let constraints;
  await assert.rejects(
    startCapture(
      { deviceId: "mic-1", signal: controller.signal, onPcm: noop, onLevel: noop, onEnded: noop },
      { getUserMedia: async (c) => { constraints = c; throw Object.assign(new Error("denied"), { name: "NotAllowedError" }); } },
    ),
    (error) => error instanceof CaptureError && error.code === "blocked",
  );
  assert.deepEqual(constraints.audio.deviceId, { exact: "mic-1" });
  assert.equal(constraints.audio.channelCount, 1);
  assert.equal(constraints.audio.echoCancellation, true);
  assert.equal(constraints.audio.noiseSuppression, true);
  assert.equal(constraints.audio.autoGainControl, true);
});

test("constraints without a chosen device carry no deviceId key", async () => {
  let constraints;
  await assert.rejects(
    startCapture(
      { deviceId: null, signal: new AbortController().signal, onPcm: noop, onLevel: noop, onEnded: noop },
      { getUserMedia: async (c) => { constraints = c; throw new Error("stop here"); } },
    ),
  );
  assert.equal("deviceId" in constraints.audio, false);
});

test("a graph failure after the microphone opened is failed, not busy, and frees the track", async () => {
  const { stream, stopped } = fakeStream();
  const abortLike = Object.assign(new Error("module"), { name: "AbortError" });
  await assert.rejects(
    startCapture(
      { deviceId: null, signal: new AbortController().signal, onPcm: noop, onLevel: noop, onEnded: noop },
      { getUserMedia: async () => stream, openGraph: async () => { throw abortLike; } },
    ),
    (error) => error instanceof CaptureError && error.code === "failed",
  );
  assert.equal(stopped.length, 1);
});

test("a rejection after an abort stays an AbortError", async () => {
  const controller = new AbortController();
  await assert.rejects(
    startCapture(
      { deviceId: null, signal: controller.signal, onPcm: noop, onLevel: noop, onEnded: noop },
      { getUserMedia: async () => { controller.abort(); throw Object.assign(new Error("x"), { name: "NotAllowedError" }); } },
    ),
    (error) => error.name === "AbortError",
  );
});

function fakeGraph() {
  const log = [];
  const port = { onmessage: null, postMessage: (m) => log.push(`post:${m}`) };
  return { log, port, graph: { port, close: async () => { log.push("close"); } } };
}

test("stop waits for flushed, delivers the last block first, then releases everything", async () => {
  const { stream, stopped } = fakeStream();
  const { log, port, graph } = fakeGraph();
  const chunks = [];
  const handle = await startCapture(
    { deviceId: null, signal: new AbortController().signal, onPcm: (c) => chunks.push(c), onLevel: noop, onEnded: noop },
    { getUserMedia: async () => stream, openGraph: async () => graph, flushTimeoutMs: 1000 },
  );
  let done = false;
  const stopping = handle.stop().then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(log, ["post:flush"]);
  assert.equal(done, false);
  port.onmessage({ data: { pcm: new Int16Array(3), level: 0.5 } });
  port.onmessage({ data: "flushed" });
  await stopping;
  assert.equal(chunks.length, 1);
  assert.deepEqual(log, ["post:flush", "close"]);
  assert.equal(stopped.length, 1);
  await handle.stop();
  assert.equal(log.length, 2);
});

test("stop gives up waiting for flushed after the timeout", async () => {
  const { stream, stopped } = fakeStream();
  const { log, graph } = fakeGraph();
  const handle = await startCapture(
    { deviceId: null, signal: new AbortController().signal, onPcm: noop, onLevel: noop, onEnded: noop },
    { getUserMedia: async () => stream, openGraph: async () => graph, flushTimeoutMs: 30 },
  );
  await handle.stop();
  assert.deepEqual(log, ["post:flush", "close"]);
  assert.equal(stopped.length, 1);
});

test("the worklet posts exact 1600-sample blocks and the flush remainder before flushed", async () => {
  let Processor;
  globalThis.AudioWorkletProcessor = class { constructor() { this.port = { posted: [], postMessage(m) { this.posted.push(m); }, onmessage: null }; } };
  globalThis.registerProcessor = (name, cls) => { assert.equal(name, "athena-capture"); Processor = cls; };
  await import("../src/voice/capture-worklet.ts");
  const processor = new Processor();
  const input = [[new Float32Array(128).fill(0.5)]];
  for (let i = 0; i < 13; i += 1) assert.equal(processor.process(input), true); // 1664 samples
  const posted = processor.port.posted;
  assert.equal(posted.length, 1);
  assert.equal(posted[0].pcm.length, 1600);
  assert.equal(posted[0].pcm.byteLength, 3200);
  assert.equal(posted[0].pcm.buffer.byteLength, 3200);
  assert.equal(posted[0].level, 0.5);
  processor.port.onmessage({ data: "flush" });
  assert.equal(posted.length, 3);
  assert.equal(posted[1].pcm.length, 64);
  assert.equal(posted[1].pcm.buffer.byteLength, 128);
  assert.equal(posted[2], "flushed");
  processor.port.onmessage({ data: "flush" });
  assert.deepEqual(posted.slice(3), ["flushed"]);
});


for (const interruption of ["ended", "abort", "already ended"]) {
  test(`opening capture releases the stream on ${interruption} without waiting for the graph`, async () => {
    const controller = new AbortController();
    const track = new EventTarget();
    track.readyState = interruption === "already ended" ? "ended" : "live";
    let stops = 0, ended = 0;
    track.stop = () => stops++;
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    const { graph, log } = fakeGraph();
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const start = startCapture({
      deviceId: null, signal: controller.signal, onPcm: noop, onLevel: noop, onEnded: () => ended++,
    }, { getUserMedia: async () => stream, openGraph: () => pending });
    let outcome = "pending";
    start.then(() => { outcome = "open"; }, (error) => { outcome = error.name; });
    await new Promise((resolve) => setImmediate(resolve));
    if (interruption === "abort") controller.abort();
    else track.dispatchEvent(new Event("ended"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stops, 1);
    assert.equal(ended, interruption === "abort" ? 0 : 1);
    assert.equal(outcome, "AbortError");
    release(graph);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(log, interruption === "already ended" ? [] : ["close"]);
    assert.equal(stops, 1);
  });
}

test("a broken worklet port cannot keep the microphone open", async () => {
  const { stream, stopped } = fakeStream();
  const { port, graph, log } = fakeGraph();
  port.postMessage = () => { throw new Error("closed"); };
  const handle = await startCapture(
    { deviceId: null, signal: new AbortController().signal, onPcm: noop, onLevel: noop, onEnded: noop },
    { getUserMedia: async () => stream, openGraph: async () => graph },
  );
  await handle.stop();
  assert.equal(stopped.length, 1);
  assert.deepEqual(log, ["close"]);
});
