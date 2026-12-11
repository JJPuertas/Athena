import assert from "node:assert/strict";
import test from "node:test";

import { fakeAudioSwitches, isAllowedMediaCheck, isAllowedMediaRequest } from "../dist-electron/media-permissions.js";

const app = "file:///C:/app/resources/app.asar/dist/index.html";
const dev = "http://127.0.0.1:5173/";
const audio = (requestingUrl, extra = {}) => ({ mediaTypes: ["audio"], requestingUrl, isMainFrame: true, ...extra });

test("only audio from the app's main frame is allowed", () => {
  assert.equal(isAllowedMediaRequest("media", audio(app), app), true);
  assert.equal(isAllowedMediaRequest("media", { ...audio(app), mediaTypes: ["audio", "video"] }, app), false);
  assert.equal(isAllowedMediaRequest("media", { ...audio(app), mediaTypes: ["video"] }, app), false);
  assert.equal(isAllowedMediaRequest("media", { ...audio(app), mediaTypes: undefined }, app), false);
  assert.equal(isAllowedMediaRequest("media", audio("https://example.com/"), app), false);
  assert.equal(isAllowedMediaRequest("media", audio(app, { isMainFrame: false }), app), false);
  assert.equal(isAllowedMediaRequest("media", audio(undefined), app), false);
  assert.equal(isAllowedMediaRequest("notifications", {}, app), null);
  assert.equal(isAllowedMediaRequest("clipboard-read", audio(app), app), null);
});

test("a hash or query on the app page, or letter case on Windows, still matches", () => {
  assert.equal(isAllowedMediaRequest("media", audio(`${app}#/chat?x=1`), app), true);
  assert.equal(isAllowedMediaRequest("media", audio(`${app}?pane=2`), app), true);
  assert.equal(isAllowedMediaRequest("media", audio("file:///c:/APP/Resources/app.asar/dist/INDEX.html"), app), true);
  assert.equal(isAllowedMediaRequest("media", audio("file:///C:/app/resources/app.asar/dist/other.html"), app), false);
  assert.equal(isAllowedMediaRequest("media", audio("file:///C:/app/resources/app.asar/dist/%69ndex.html"), app), true);
});

test("the development server is matched by origin and path, ignoring hash and query", () => {
  assert.equal(isAllowedMediaRequest("media", audio("http://127.0.0.1:5173/"), dev), true);
  assert.equal(isAllowedMediaRequest("media", audio("http://127.0.0.1:5173/#/x?y=1"), dev), true);
  assert.equal(isAllowedMediaRequest("media", audio("http://127.0.0.1:5174/"), dev), false);
  assert.equal(isAllowedMediaRequest("media", audio("http://localhost:5173/"), dev), false);
  assert.equal(isAllowedMediaRequest("media", audio("https://127.0.0.1:5173/"), dev), false);
});

test("the permission check follows the same rules", () => {
  const check = (origin, details) => isAllowedMediaCheck("media", origin, details, app);
  assert.equal(check("file:///", { mediaType: "audio", requestingUrl: app, isMainFrame: true }), true);
  assert.equal(check("file:///", { mediaType: "audio", requestingUrl: `${app}#a?b`, isMainFrame: true }), true);
  assert.equal(check("file:///", { mediaType: "video", requestingUrl: app, isMainFrame: true }), false);
  assert.equal(check("file:///", { mediaType: "unknown", requestingUrl: app, isMainFrame: true }), false);
  assert.equal(check("file:///", { mediaType: "audio", requestingUrl: app, isMainFrame: false }), false);
  assert.equal(check("https://example.com", { mediaType: "audio", requestingUrl: "https://example.com/", isMainFrame: true }), false);
  assert.equal(isAllowedMediaCheck("notifications", "file:///", {}, app), null);
  // Without the requesting URL nothing says the page is the app's, so the origin alone never grants audio.
  assert.equal(check("file:///", { mediaType: "audio", isMainFrame: true }), false);
  assert.equal(check("file://", { mediaType: "audio", isMainFrame: true }), false);
  assert.equal(check("https://example.com", { mediaType: "audio", isMainFrame: true }), false);
  assert.equal(isAllowedMediaCheck("media", "http://127.0.0.1:5173", { mediaType: "audio", isMainFrame: true }, dev), false);
  assert.equal(isAllowedMediaCheck("media", "http://127.0.0.1:5173", { mediaType: "audio", requestingUrl: "http://127.0.0.1:5173/", isMainFrame: true }, dev), true);
  assert.equal(isAllowedMediaCheck("media", "http://127.0.0.1:5173", { mediaType: "audio", isMainFrame: true }, app), false);
});

test("the fake microphone never skips the permission handler", () => {
  assert.deepEqual(fakeAudioSwitches({}), []);
  assert.deepEqual(fakeAudioSwitches({ ATHENA_FAKE_AUDIO_WAV: "" }), []);
  const switches = fakeAudioSwitches({ ATHENA_FAKE_AUDIO_WAV: "C:/tmp/a.wav" });
  assert.deepEqual(switches, [
    ["use-fake-device-for-media-stream", undefined],
    ["use-file-for-fake-audio-capture", "C:/tmp/a.wav"],
  ]);
  assert.ok(!switches.some(([name]) => name === "use-fake-ui-for-media-stream"));
});
