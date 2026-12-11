import assert from "node:assert/strict";
import test from "node:test";

import { appendDictated, dictationReducer, initialDictationState, isListening } from "../src/voice/dictation-state.ts";
import { CAPTURE_ERROR_TEXT } from "../src/voice/capture.ts";

const basePane = {
  status: "muted", generation: 0, session: null, draft: "", provisional: "", trayOpen: false, error: null, startedAt: null,
  sendAfterFinish: false, pendingSend: false, sending: false, cpuMode: false, containsDictation: false, download: null,
};
function withPane(paneId, over, extra = {}) {
  return { ...initialDictationState, panes: { [paneId]: { ...basePane, ...over } }, ...extra };
}
function listening(over = {}) {
  return withPane("a", { status: "listening", generation: 1, session: "s1", trayOpen: true, startedAt: 1, ...over }, { listeningPaneId: "a", workerReady: true });
}
const step = (state, action) => dictationReducer(state, action);

test("appendDictated spaces and keeps newlines", () => {
  assert.equal(appendDictated("", "Hola"), "Hola");
  assert.equal(appendDictated("Hola.", "Qué tal"), "Hola. Qué tal");
  assert.equal(appendDictated("Hola\n", "x"), "Hola\nx");
  assert.equal(appendDictated("Hola", "  "), "Hola");
});

test("not installed asks before downloading", () => {
  const s = step(initialDictationState, { type: "toggle-requested", paneId: "a", installed: false, now: 5, session: "s1" });
  assert.equal(s.panes.a.status, "confirm-download");
  assert.equal(s.panes.a.generation, 0);
  assert.equal(s.listeningPaneId, null);
  const d = step(s, { type: "download-confirmed", paneId: "a" });
  assert.equal(d.panes.a.status, "downloading");
  assert.deepEqual(d.panes.a.download, { done: 0, total: 0 });
  const p = step(d, { type: "download-progress", paneId: "a", done: 10, total: 100 });
  assert.deepEqual(p.panes.a.download, { done: 10, total: 100 });
  const f = step(p, { type: "download-finished", paneId: "a" });
  assert.equal(f.panes.a.status, "muted");
  assert.equal(f.panes.a.trayOpen, true);
  assert.equal(f.panes.a.generation, 0);
  assert.equal(f.panes.a.session, null);
  assert.equal(f.panes.a.download, null);
  assert.equal(f.listeningPaneId, null);
  const failed = step(p, { type: "download-failed", paneId: "a", message: "No space" });
  assert.equal(failed.panes.a.status, "error");
  assert.equal(failed.panes.a.error, "No space");
  assert.equal(failed.panes.a.download, null);
  const cancelled = step(p, { type: "download-cancelled", paneId: "a" });
  assert.equal(cancelled.panes.a.status, "muted");
  assert.equal(cancelled.panes.a.download, null);
});

test("starting opens the tray, loads until the worker is ready and bumps the generation", () => {
  const s = step(initialDictationState, { type: "toggle-requested", paneId: "a", installed: true, now: 7, session: "s1" });
  assert.equal(s.panes.a.status, "loading");
  assert.equal(s.panes.a.trayOpen, true);
  assert.equal(s.panes.a.generation, 1);
  assert.equal(s.panes.a.session, "s1");
  assert.equal(s.panes.a.startedAt, 7);
  assert.equal(s.listeningPaneId, "a");
  const ready = step(s, { type: "worker-status", state: "ready", device: "cuda" });
  assert.equal(ready.workerReady, true);
  assert.equal(ready.panes.a.status, "listening");
  assert.equal(ready.panes.a.cpuMode, false);
  const cpu = step(s, { type: "worker-status", state: "ready", device: "cpu" });
  assert.equal(cpu.panes.a.cpuMode, true);
  const warm = step({ ...initialDictationState, workerReady: true }, { type: "toggle-requested", paneId: "b", installed: true, now: 1, session: "s9" });
  assert.equal(warm.panes.b.status, "listening");
});

test("starting a pane mutes the one that was listening", () => {
  const s = step(listening(), { type: "toggle-requested", paneId: "b", installed: true, now: 9, session: "s2" });
  assert.equal(s.panes.a.status, "finishing");
  assert.equal(s.panes.b.status, "listening");
  assert.equal(s.listeningPaneId, "b");
  const done = step(s, { type: "finished", paneId: "a", session: "s1" });
  assert.equal(done.panes.a.status, "muted");
  assert.equal(done.listeningPaneId, "b");
});

test("toggle while loading finishes instead of starting twice", () => {
  const loading = step(initialDictationState, { type: "toggle-requested", paneId: "a", installed: true, now: 1, session: "s1" });
  const s = step(loading, { type: "toggle-requested", paneId: "a", installed: true, now: 2, session: "s2" });
  assert.equal(s.panes.a.status, "finishing");
  assert.equal(s.panes.a.generation, 1);
  assert.equal(s.panes.a.session, "s1");
  assert.equal(s.listeningPaneId, null);
  const again = step(s, { type: "toggle-requested", paneId: "a", installed: true, now: 3, session: "s3" });
  assert.deepEqual(again, s);
});

test("events from an old generation or session are ignored", () => {
  const s = listening({ generation: 3, session: "s3" });
  assert.equal(step(s, { type: "final", paneId: "a", text: "x", session: "old" }), s);
  assert.equal(step(s, { type: "provisional", paneId: "a", text: "x", session: "old" }), s);
  assert.equal(step(s, { type: "finished", paneId: "a", session: "old" }), s);
  assert.equal(step(s, { type: "error", paneId: "a", message: "x", session: "old" }), s);
  assert.equal(step(s, { type: "capture-ended", paneId: "a", generation: 2 }), s);
  assert.equal(step(s, { type: "error", paneId: "a", message: "x", generation: 2 }), s);
  assert.equal(step(s, { type: "final", paneId: "gone", text: "x" }), s);
  const ok = step(s, { type: "final", paneId: "a", text: "hola", session: "s3" });
  assert.equal(ok.panes.a.draft, "hola");
});

test("final text goes to the draft and provisional replaces itself", () => {
  let s = step(listening(), { type: "provisional", paneId: "a", text: "ho", session: "s1" });
  s = step(s, { type: "provisional", paneId: "a", text: "hola", session: "s1" });
  assert.equal(s.panes.a.provisional, "hola");
  s = step(s, { type: "final", paneId: "a", text: "hola", session: "s1" });
  assert.equal(s.panes.a.draft, "hola");
  assert.equal(s.panes.a.provisional, "");
  assert.equal(s.panes.a.containsDictation, true);
});

test("capture ended finishes the received audio", () => {
  const s = step(listening({ draft: "hola" }), { type: "capture-ended", paneId: "a", generation: 1 });
  assert.equal(s.panes.a.status, "finishing");
  assert.equal(s.listeningPaneId, null);
  const done = step(s, { type: "finished", paneId: "a", session: "s1" });
  assert.equal(done.panes.a.status, "muted");
  assert.equal(done.panes.a.error, CAPTURE_ERROR_TEXT.ended);
  assert.equal(done.panes.a.error, "The microphone stopped.");
  assert.equal(done.panes.a.draft, "hola");
});

test("an error moves provisional text into the draft", () => {
  const s = dictationReducer(listening({ draft: "hola", provisional: "qué tal", sendAfterFinish: true, pendingSend: true }), { type: "error", paneId: "a", message: "x", generation: 1 });
  assert.equal(s.panes.a.draft, "hola qué tal");
  assert.equal(s.panes.a.status, "error");
  assert.equal(s.panes.a.error, "x");
  assert.equal(s.panes.a.provisional, "");
  assert.equal(s.panes.a.sendAfterFinish, false);
  assert.equal(s.panes.a.pendingSend, false);
  assert.equal(s.listeningPaneId, null);
});

test("an error in another pane leaves the listening pane alone", () => {
  const s = { ...listening(), panes: { ...listening().panes, b: { ...basePane, status: "finishing", generation: 1, session: "s0" } } };
  const out = step(s, { type: "error", paneId: "b", message: "x" });
  assert.equal(out.listeningPaneId, "a");
});

test("finished mutes, clears provisional and arms a pending send", () => {
  const s = step(listening({ draft: "hola", provisional: "x" }), { type: "send-requested", paneId: "a" });
  assert.equal(s.panes.a.status, "finishing");
  const done = step(s, { type: "finished", paneId: "a", session: "s1" });
  assert.equal(done.panes.a.status, "muted");
  assert.equal(done.panes.a.provisional, "");
  assert.equal(done.panes.a.pendingSend, true);
  assert.equal(done.panes.a.sendAfterFinish, false);
});

test("send while listening finishes first, then sends", () => {
  let s = step(listening({ draft: "hola" }), { type: "send-requested", paneId: "a" });
  assert.equal(s.panes.a.status, "finishing");
  assert.equal(s.panes.a.sendAfterFinish, true);
  s = step(s, { type: "send-requested", paneId: "a" });
  assert.equal(s.panes.a.sendAfterFinish, true);
  s = step(s, { type: "finished", paneId: "a", session: "s1" });
  assert.equal(s.panes.a.pendingSend, true);
});

test("send while muted needs a draft", () => {
  const empty = withPane("a", {});
  assert.equal(step(empty, { type: "send-requested", paneId: "a" }), empty);
  const full = step(withPane("a", { draft: "hola" }), { type: "send-requested", paneId: "a" });
  assert.equal(full.panes.a.pendingSend, true);
});

test("double send is ignored while sending", () => {
  let s = step(withPane("a", { draft: "hola" }), { type: "send-requested", paneId: "a" });
  assert.equal(s.panes.a.pendingSend, true);
  assert.equal(step(s, { type: "send-requested", paneId: "a" }), s);
  s = step(s, { type: "send-started", paneId: "a" });
  assert.equal(s.panes.a.sending, true);
  assert.equal(s.panes.a.pendingSend, false);
  assert.equal(step(s, { type: "send-requested", paneId: "a" }), s);
});

test("sent clears the draft and send-failed keeps it", () => {
  const sending = step(withPane("a", { draft: "hola", trayOpen: true, containsDictation: true, pendingSend: true }), { type: "send-started", paneId: "a" });
  const sent = step(sending, { type: "sent", paneId: "a" });
  assert.equal(sent.panes.a.draft, "");
  assert.equal(sent.panes.a.trayOpen, false);
  assert.equal(sent.panes.a.sending, false);
  assert.equal(sent.panes.a.containsDictation, false);
  const failed = step(sending, { type: "send-failed", paneId: "a", message: "Could not send" });
  assert.equal(failed.panes.a.status, "error");
  assert.equal(failed.panes.a.error, "Could not send");
  assert.equal(failed.panes.a.sending, false);
  assert.equal(failed.panes.a.draft, "hola");
  assert.equal(failed.panes.a.containsDictation, true);
});

test("worker stopped clears workerReady", () => {
  const s = step({ ...initialDictationState, workerReady: true }, { type: "worker-status", state: "stopped" });
  assert.equal(s.workerReady, false);
});

test("tray actions: edit, hide, clear and remove", () => {
  let s = withPane("a", { draft: "hola", trayOpen: true, containsDictation: true, error: "x" });
  s = step(s, { type: "draft-edited", paneId: "a", draft: "hola mundo" });
  assert.equal(s.panes.a.draft, "hola mundo");
  assert.equal(s.panes.a.containsDictation, true);
  assert.equal(step(s, { type: "hide-tray", paneId: "a" }).panes.a.trayOpen, false);
  const cleared = step(s, { type: "clear", paneId: "a" });
  assert.equal(cleared.panes.a.draft, "");
  assert.equal(cleared.panes.a.containsDictation, false);
  assert.equal(cleared.panes.a.error, null);
  assert.equal(cleared.panes.a.trayOpen, false);
  const removed = step(listening(), { type: "pane-removed", paneId: "a" });
  assert.equal(removed.panes.a, undefined);
  assert.equal(removed.listeningPaneId, null);
});

test("mute requests finish an active pane and ignore the rest", () => {
  const s = step(listening(), { type: "mute-requested", paneId: "a", reason: "hidden" });
  assert.equal(s.panes.a.status, "finishing");
  assert.equal(s.listeningPaneId, null);
  const idle = withPane("a", {});
  assert.equal(step(idle, { type: "mute-requested", paneId: "a", reason: "user" }), idle);
});

test("starting again after an error clears the error and keeps the draft", () => {
  const s = step(withPane("a", { status: "error", error: "x", draft: "hola", containsDictation: true }), { type: "toggle-requested", paneId: "a", installed: true, now: 1, session: "s5" });
  assert.equal(s.panes.a.status, "loading");
  assert.equal(s.panes.a.error, null);
  assert.equal(s.panes.a.draft, "hola");
});

test("a send in flight is not disturbed by the mic, a download or a clear", () => {
  const sending = withPane("a", { draft: "hola", sending: true, trayOpen: true, containsDictation: true, generation: 1, session: "s1" });
  assert.equal(step(sending, { type: "toggle-requested", paneId: "a", installed: true, now: 1, session: "s2" }), sending);
  assert.equal(step(sending, { type: "clear", paneId: "a" }), sending);
  const pending = withPane("a", { draft: "hola", pendingSend: true });
  assert.equal(step(pending, { type: "toggle-requested", paneId: "a", installed: true, now: 1, session: "s2" }), pending);
  const dl = withPane("a", { status: "downloading", sending: true, download: { done: 0, total: 0 } });
  assert.equal(step(dl, { type: "download-finished", paneId: "a" }), dl);
});

test("sent and send-failed apply only while sending (sequence A and B)", () => {
  const started = step(withPane("a", { draft: "hola", pendingSend: true, containsDictation: true }), { type: "send-started", paneId: "a" });
  const toggled = step(started, { type: "toggle-requested", paneId: "a", installed: true, now: 1, session: "s2" });
  const a = step(step(toggled, { type: "final", paneId: "a", text: "y mas", session: "s2" }), { type: "sent", paneId: "a" });
  assert.equal(a.panes.a.draft, "");
  assert.equal(step(a, { type: "sent", paneId: "a" }), a);
  const idle = withPane("a", { draft: "hola y mas", containsDictation: true });
  assert.equal(step(idle, { type: "sent", paneId: "a" }), idle);
  assert.equal(step(idle, { type: "send-failed", paneId: "a", message: "x" }), idle);
  const b = step(toggled, { type: "send-failed", paneId: "a", message: "Could not send" });
  assert.equal(b.panes.a.draft, "hola");
  assert.equal(b.panes.a.status, "error");
});

test("clear during a send keeps the draft for send-failed", () => {
  const sending = withPane("a", { draft: "hola", sending: true, containsDictation: true });
  const s = step(step(sending, { type: "clear", paneId: "a" }), { type: "send-failed", paneId: "a", message: "x" });
  assert.equal(s.panes.a.draft, "hola");
  assert.equal(s.panes.a.containsDictation, true);
});

test("a download that finishes after the pane was muted leaves it muted", () => {
  let s = step(initialDictationState, { type: "toggle-requested", paneId: "a", installed: false, now: 1, session: "s1" });
  s = step(s, { type: "download-confirmed", paneId: "a" });
  s = step(s, { type: "mute-requested", paneId: "a", reason: "workspace" });
  s = step(s, { type: "download-finished", paneId: "a" });
  assert.equal(s.panes.a.status, "muted");
  assert.equal(s.listeningPaneId, null);
});

test("worker stopped frees every waiting pane and keeps their text", () => {
  let s = listening({ draft: "hola" });
  s = step(s, { type: "toggle-requested", paneId: "b", installed: true, now: 2, session: "s2" });
  assert.equal(s.panes.a.status, "finishing");
  s = step(s, { type: "provisional", paneId: "a", text: "que tal", session: "s1" });
  s = step(s, { type: "error", paneId: "b", message: "Dictation fell behind and stopped.", session: "s2" });
  s = step(s, { type: "worker-status", state: "stopped" });
  assert.equal(s.workerReady, false);
  assert.equal(s.panes.a.status, "error");
  assert.equal(s.panes.a.error, "Dictation stopped: the voice process ended.");
  assert.equal(s.panes.a.draft, "hola que tal");
  assert.equal(s.panes.a.provisional, "");
  assert.equal(s.panes.b.error, "Dictation fell behind and stopped.");
  assert.equal(s.listeningPaneId, null);
  const again = step(s, { type: "toggle-requested", paneId: "a", installed: true, now: 3, session: "s3" });
  assert.equal(again.panes.a.status, "loading");
  const sendWait = step(listening({ draft: "x" }), { type: "send-requested", paneId: "a" });
  const stopped = step(sendWait, { type: "worker-status", state: "stopped" });
  assert.equal(stopped.panes.a.sendAfterFinish, false);
  assert.equal(stopped.panes.a.pendingSend, false);
});

test("download failure and cancel apply only to a download", () => {
  const idle = withPane("a", { draft: "hola" });
  assert.equal(step(idle, { type: "download-failed", paneId: "a", message: "x" }), idle);
  assert.equal(step(idle, { type: "download-cancelled", paneId: "a" }), idle);
});

test("finished only applies to a waiting pane and only arms a send with a draft", () => {
  const idle = withPane("a", { status: "error", error: "x", session: "s1" });
  assert.equal(step(idle, { type: "finished", paneId: "a", session: "s1" }), idle);
  const muted = withPane("a", { session: "s1" });
  assert.equal(step(muted, { type: "finished", paneId: "a", session: "s1" }), muted);
  const blank = step(withPane("a", { status: "finishing", session: "s1", sendAfterFinish: true, draft: " " }), { type: "finished", paneId: "a", session: "s1" });
  assert.equal(blank.panes.a.pendingSend, false);
});

test("mute-requested capture-ended behaves like the capture-ended action", () => {
  const s = step(listening(), { type: "mute-requested", paneId: "a", reason: "capture-ended" });
  assert.equal(s.panes.a.status, "finishing");
  assert.equal(s.panes.a.error, CAPTURE_ERROR_TEXT.ended);
});

test("send can be retried from error, and toggle does nothing while a download waits", () => {
  const failed = step(withPane("a", { status: "error", error: "x", draft: "hola" }), { type: "send-requested", paneId: "a" });
  assert.equal(failed.panes.a.pendingSend, true);
  for (const status of ["confirm-download", "downloading"]) {
    const s = withPane("a", { status });
    assert.equal(step(s, { type: "toggle-requested", paneId: "a", installed: true, now: 1, session: "z" }), s);
  }
});

test("a failed send reopens a hidden tray, so the reason shows", () => {
  const sending = withPane("a", { draft: "hola", sending: true, trayOpen: false, containsDictation: true });
  const failed = step(sending, { type: "send-failed", paneId: "a", message: "Could not send" });
  assert.equal(failed.panes.a.trayOpen, true);
  assert.equal(failed.panes.a.draft, "hola");
});

test("declining the download hides an empty tray and keeps one with text (Ruling 47)", () => {
  const asking = step(initialDictationState, { type: "toggle-requested", paneId: "a", installed: false, now: 1, session: "s1" });
  const declined = step(asking, { type: "download-cancelled", paneId: "a" });
  assert.equal(declined.panes.a.status, "muted");
  assert.equal(declined.panes.a.trayOpen, false);
  const withText = withPane("a", { status: "confirm-download", draft: "hola", trayOpen: true });
  assert.equal(step(withText, { type: "download-cancelled", paneId: "a" }).panes.a.trayOpen, true);
  const stopped = withPane("a", { status: "downloading", trayOpen: true, download: { done: 5, total: 10 } });
  assert.equal(step(stopped, { type: "download-cancelled", paneId: "a" }).panes.a.trayOpen, false);
});

test("a finished download shows the ready line until the next mic click (Ruling 47)", () => {
  let s = step(initialDictationState, { type: "toggle-requested", paneId: "a", installed: false, now: 1, session: "s1" });
  assert.equal(s.panes.a.voiceReady, false);
  s = step(step(s, { type: "download-confirmed", paneId: "a" }), { type: "download-finished", paneId: "a" });
  assert.equal(s.panes.a.voiceReady, true);
  assert.equal(s.panes.a.trayOpen, true);
  const started = step(s, { type: "toggle-requested", paneId: "a", installed: true, now: 2, session: "s2" });
  assert.equal(started.panes.a.status, "loading");
  assert.equal(started.panes.a.voiceReady, false);
});

test("isListening covers loading and listening, nothing else", () => {
  assert.equal(isListening(undefined), false);
  for (const status of ["loading", "listening"]) assert.equal(isListening({ status }), true);
  for (const status of ["muted", "confirm-download", "downloading", "finishing", "error"]) assert.equal(isListening({ status }), false);
});


test("Clear has no effect until all final words have arrived", () => {
  for (const status of ["loading", "listening", "finishing"]) {
    const active = listening({ status, draft: "First.", provisional: "tail" });
    const after = step(active, { type: "clear", paneId: "a" });
    assert.equal(after, active);
    const late = step(after, { type: "final", session: "s1", paneId: "a", text: "Last." });
    assert.equal(late.panes.a.draft, "First. Last.");
    assert.equal(late.panes.a.trayOpen, true);
  }
});

test("a running CPU worker applies to new and reopened panes until stopped", () => {
  const toggle = { type: "toggle-requested", paneId: "b", installed: true, session: "s2", now: 1 };
  let s = step(initialDictationState, { type: "worker-status", state: "ready", device: "cpu" });
  s = step(s, toggle);
  assert.equal(s.panes.b.cpuMode, true);
  s = step(step(s, { type: "pane-removed", paneId: "b" }), toggle);
  assert.equal(s.panes.b.cpuMode, true);
  s = step(s, { type: "worker-status", state: "stopped" });
  assert.equal(s.panes.b.cpuMode, false);
  assert.equal(step(s, toggle).panes.b.cpuMode, false);
});

test("progress, failure and success cannot cross a download retry", () => {
  const toggle = { type: "toggle-requested", paneId: "a", installed: false, session: "s1", now: 1 };
  let s = step(initialDictationState, toggle);
  const event = (type, attemptId, extra) => ({ type, paneId: "a", attemptId, ...extra });
  s = step(s, event("download-confirmed", "old"));
  s = step(s, event("download-cancelled", "old"));
  s = step(step(s, toggle), event("download-confirmed", "new"));
  s = step(s, event("download-progress", "new", { done: 2, total: 100 }));
  for (const type of ["download-progress", "download-failed", "download-finished", "download-cancelled"]) {
    assert.equal(step(s, event(type, "old", { done: 80, total: 100, message: "old" })), s);
  }
  assert.equal(s.panes.a.download.done, 2);
  assert.equal(step(s, event("download-finished", "new")).panes.a.voiceReady, true);
});
