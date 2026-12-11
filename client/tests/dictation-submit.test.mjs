import assert from "node:assert/strict";
import test from "node:test";

import { planDictationSubmit, runDictationWrites, dictationSubmitError } from "../dist-electron/dictation-submit.js";
import { terminalInputWritesForKind } from "../dist-electron/input-sequencing.js";
import { isRedactedIpcChannel } from "../dist-electron/ipc-redaction.js";

const noDelay = async () => {};

test("a question that appears after the paste holds the Enter", async () => {
  let asking = false;
  const written = [];
  const result = await runDictationWrites([{ data: "PASTE", delayAfterMs: 5 }, { data: "\r" }], {
    asking: () => asking,
    write: (d) => {
      written.push(d);
      asking = true;
    },
    delay: noDelay,
  });
  assert.equal(result, "held-before-enter");
  assert.deepEqual(written, ["PASTE"]);
});

test("asking before the paste writes nothing", async () => {
  const written = [];
  const result = await runDictationWrites([{ data: "PASTE", delayAfterMs: 5 }, { data: "\r" }], {
    asking: () => true,
    write: (d) => written.push(d),
    delay: noDelay,
  });
  assert.equal(result, "held-before-paste");
  assert.deepEqual(written, []);
});

test("asking is checked again after the delay, not only before it", async () => {
  let asking = false;
  const written = [];
  const result = await runDictationWrites([{ data: "PASTE", delayAfterMs: 4500 }, { data: "\r" }], {
    asking: () => asking,
    write: (d) => written.push(d),
    delay: async () => {
      asking = true;
    },
  });
  assert.equal(result, "held-before-enter");
  assert.deepEqual(written, ["PASTE"]);
});

test("a quiet pane gets every write, waiting where the plan says", async () => {
  const written = [];
  const waits = [];
  const result = await runDictationWrites([{ data: "A", delayAfterMs: 7 }, { data: "\r" }], {
    asking: () => false,
    write: (d) => written.push(d),
    delay: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(result, "sent");
  assert.deepEqual(written, ["A", "\r"]);
  assert.deepEqual(waits, [7]);
});

test("a running agent gets the same writes as typed prompts", () => {
  assert.deepEqual(
    planDictationSubmit({ kind: "codex", status: "running", awaitsUser: false, text: "hola", platform: "win32" }),
    { ok: true, writes: terminalInputWritesForKind("codex", "hola", "win32") },
  );
});

test("exited panes, blank text and a pending question are refused", () => {
  const base = { kind: "claude", status: "running", awaitsUser: false, text: "hola", platform: "win32" };
  assert.deepEqual(planDictationSubmit({ ...base, status: "exited" }), { ok: false, reason: "not-running" });
  assert.deepEqual(planDictationSubmit({ ...base, text: "  \n " }), { ok: false, reason: "empty" });
  assert.deepEqual(planDictationSubmit({ ...base, awaitsUser: true }), { ok: false, reason: "asking" });
});

test("error messages never carry the dictated text", () => {
  assert.equal(dictationSubmitError("asking", "Codex"), "Codex is asking you something in its pane. Answer it first; your text stays here.");
  assert.equal(
    dictationSubmitError("held-before-enter", "Codex"),
    "Codex started asking something before the text was sent. The text may already be in its input box; check it before answering.",
  );
  assert.equal(dictationSubmitError("not-running", "Codex"), "Codex is not running.");
  assert.equal(dictationSubmitError("empty", "Codex"), "Nothing to send.");
});

test("submitDictation text never reaches the breadcrumb file", () => {
  assert.equal(isRedactedIpcChannel("embeddedTerminal:submitDictation"), true);
  assert.equal(isRedactedIpcChannel("embeddedTerminal:write"), true);
  assert.equal(isRedactedIpcChannel("voice:status"), false);
});
