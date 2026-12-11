import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveVoiceLaunch, VoiceWorkerHost } from "../dist-electron/voice-worker.js";

// Drives the real voice process, with the real model, through VoiceWorkerHost over Node's default pipes.
// It needs a model, cuBLAS and a Python that can run the backend; without them it is skipped.
const here = path.dirname(fileURLToPath(import.meta.url));
const clientRoot = path.resolve(here, "..");
const fixture = path.resolve(clientRoot, "..", "tests", "fixtures", "voice-es-synthetic.wav");
const configured = Boolean(
  process.env.ATHENA_VOICE_MODEL_DIR?.trim() && process.env.CONTEXT_WORKSPACE_VOICE_PYTHON?.trim(),
);

function readPcm16Wav(file) {
  const bytes = fs.readFileSync(file);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === "data") return bytes.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  throw new Error("The voice fixture has no data chunk.");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test(
  "a synthetic dictation at real time reaches ready, a final with commit, and finished within 3 s of finish",
  { skip: configured ? false : "ATHENA_VOICE_MODEL_DIR and CONTEXT_WORKSPACE_VOICE_PYTHON are not set", timeout: 300_000 },
  async () => {
    const voiceDir = fs.mkdtempSync(path.join(os.tmpdir(), "athena-voice-real-"));
    const events = [];
    const waiters = [];
    const host = new VoiceWorkerHost({
      launch: () => resolveVoiceLaunch(clientRoot, voiceDir, "worker"),
      onEvent: (event) => {
        events.push({ event, at: Date.now() });
        waiters.splice(0).forEach((wake) => wake());
      },
    });
    const waitFor = (label, predicate, timeoutMs) =>
      new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), timeoutMs);
        const check = () => {
          const found = events.find(({ event }) => predicate(event));
          const failure = events.find(({ event }) => event.event === "error");
          if (found) {
            clearTimeout(deadline);
            resolve(found);
          } else if (failure) {
            clearTimeout(deadline);
            reject(new Error(`The voice process reported an error while waiting for ${label}: ${failure.event.message}`));
          } else {
            waiters.push(check);
          }
        };
        check();
      });
    try {
      const pcm = readPcm16Wav(fixture);
      host.start("real", []);
      const ready = await waitFor("ready", (event) => event.event === "status" && event.state === "ready", 180_000);
      assert.ok(["cuda", "cpu"].includes(ready.event.device));

      // 100 ms of audio every 100 ms, on a schedule that does not drift.
      const chunk = 3200;
      const startedAt = Date.now();
      for (let offset = 0, n = 0; offset < pcm.length; offset += chunk, n += 1) {
        const wait = startedAt + n * 100 - Date.now();
        if (wait > 0) await sleep(wait);
        host.audio("real", pcm.subarray(offset, offset + chunk));
      }
      const finishAt = Date.now();
      host.finish("real");
      const finished = await waitFor("finished", (event) => event.event === "finished", 60_000);

      const text = events
        .filter(({ event }) => event.event === "final")
        .map(({ event }) => event.text)
        .join(" ")
        .toLowerCase();
      assert.ok(text.includes("commit"), "a final text mentions commit");
      assert.ok(finished.at - finishAt < 3000, `finished came ${finished.at - finishAt} ms after finish`);
      assert.equal(events.some(({ event }) => event.event === "error"), false);
      console.log(`# real session: device ${ready.event.device}, finish to finished ${finished.at - finishAt} ms`);
    } finally {
      await host.stop();
      fs.rmSync(voiceDir, { recursive: true, force: true });
    }
  },
);
