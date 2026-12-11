import assert from "node:assert/strict";
import test from "node:test";

import { appendDictated, dictationReducer, initialDictationState } from "../src/voice/dictation-state.ts";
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
  const f = step(p, { type: "download-finished", paneId: "a", now: 9, session: "s2" });
  assert.equal(f.panes.a.status, "loading");
  assert.equal(f.panes.a.session, "s2");
  assert.equal(f.panes.a.generation, 1);
  assert.equal(f.panes.a.download, null);
  assert.equal(f.listeningPaneId, "a");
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
  let s = step(listening(), { type: "provisional", paneId: "a", text: "ho" });
  s = step(s, { type: "provisional", paneId: "a", text: "hola" });
  assert.equal(s.panes.a.provisional, "hola");
  s = step(s, { type: "final", paneId: "a", text: "hola" });
  assert.equal(s.panes.a.draft, "hola");
  assert.equal(s.panes.a.provisional, "");
  assert.equal(s.panes.a.containsDictation, true);
});

test("capture ended finishes the received audio", () => {
  const s = step(listening({ draft: "hola" }), { type: "capture-ended", paneId: "a" });
  assert.equal(s.panes.a.status, "finishing");
  assert.equal(s.listeningPaneId, null);
  const done = step(s, { type: "finished", paneId: "a", session: "s1" });
  assert.equal(done.panes.a.status, "muted");
  assert.equal(done.panes.a.error, CAPTURE_ERROR_TEXT.ended);
  assert.equal(done.panes.a.error, "The microphone stopped.");
  assert.equal(done.panes.a.draft, "hola");
});

test("an error moves provisional text into the draft", () => {
  const s = dictationReducer(listening({ draft: "hola", provisional: "qué tal", sendAfterFinish: true, pendingSend: true }), { type: "error", paneId: "a", message: "x" });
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
  const s = step(listening({ provisional: "x", sendAfterFinish: true }), { type: "toggle-requested", paneId: "a", installed: true, now: 2, session: "z" });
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
