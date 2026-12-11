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
  controller.abort();
  release();
  await assert.rejects(started, (error) => error.name === "AbortError");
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
