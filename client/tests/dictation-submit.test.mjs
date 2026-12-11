import assert from "node:assert/strict";
import test from "node:test";

import { TerminalAttentionTracker, TERMINAL_ATTENTION_TIMINGS } from "../dist-electron/terminal-attention.js";
import { planDictationSubmit, runDictationWrites, dictationSubmitError } from "../dist-electron/dictation-submit.js";
import { terminalInputWritesForKind } from "../dist-electron/input-sequencing.js";
import { isRedactedIpcChannel, summarizeIpcArgs } from "../dist-electron/ipc-redaction.js";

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
  assert.equal(dictationSubmitError("held-before-paste", "Codex"), dictationSubmitError("asking", "Codex"));
});

test("submitDictation text never reaches the breadcrumb file", () => {
  assert.equal(isRedactedIpcChannel("embeddedTerminal:submitDictation"), true);
  assert.equal(isRedactedIpcChannel("embeddedTerminal:write"), true);
  assert.equal(isRedactedIpcChannel("voice:status"), false);
});

test("the breadcrumb summary of a dictation call holds its size and not its words", () => {
  const dictated = "my secret dictated words";
  const summary = JSON.stringify(summarizeIpcArgs(["term-1", dictated], isRedactedIpcChannel("embeddedTerminal:submitDictation")));
  assert.ok(!summary.includes("secret") && !summary.includes("dictated"));
  assert.ok(summary.includes(String(dictated.length)));
});

test("the paste's own input note does not hide a prompt that appears during the delay", async () => {
  let now = 0;
  const timers = new Map();
  let handle = 0;
  const tracker = new TerminalAttentionTracker(undefined, {
    now: () => now,
    setTimer: (callback, ms) => {
      timers.set(++handle, { callback, dueAt: now + ms });
      return handle;
    },
    clearTimer: (h) => timers.delete(h),
  });
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      let next = null;
      for (const [h, t] of timers) if (t.dueAt <= target && (!next || t.dueAt < next[1].dueAt)) next = [h, t];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].dueAt;
      next[1].callback();
    }
    now = target;
  };
  tracker.register("t", { agent: true });
  const written = [];
  const result = await runDictationWrites([{ data: "PASTE", delayAfterMs: 4500 }, { data: "\r" }], {
    asking: () => tracker.awaitsUser("t") !== null,
    write: (d) => {
      tracker.noteInput("t", d);
      written.push(d);
    },
    delay: async () => {
      tracker.observe("t", "\x1b[5;2HDo you trust the contents of this project?\x1b[7;2H> Yes, I trust this folder\x1b[8;2H  No, exit");
      advance(TERMINAL_ATTENTION_TIMINGS.scanThrottleMs + 10);
    },
  });
  assert.equal(result, "held-before-enter");
  assert.deepEqual(written, ["PASTE"]);
});

test("the Enter's delay starts only after the paste write has resolved", async () => {
  const events = [];
  const result = await runDictationWrites([{ data: "PASTE", delayAfterMs: 9 }, { data: "\r" }], {
    asking: () => false,
    write: async (d) => {
      events.push(`start ${d === "\r" ? "enter" : "paste"}`);
      await new Promise((resolve) => setImmediate(resolve));
      events.push(`done ${d === "\r" ? "enter" : "paste"}`);
    },
    delay: async () => {
      events.push("delay");
    },
  });
  assert.equal(result, "sent");
  assert.deepEqual(events, ["start paste", "done paste", "delay", "start enter", "done enter"]);
});

test("a failed paste sends no Enter", async () => {
  const written = [];
  for (const fail of [(d) => Promise.reject(new Error(`boom ${d}`)), (d) => { throw new Error(`boom ${d}`); }]) {
    written.length = 0;
    const result = await runDictationWrites([{ data: "PASTE", delayAfterMs: 5 }, { data: "\r" }], {
      asking: () => false,
      write: (d) => {
        written.push(d);
        return fail(d);
      },
      delay: noDelay,
    });
    assert.equal(result, "failed");
    assert.deepEqual(written, ["PASTE"]);
  }
});

for (const stage of ["paste", "enter"]) {
  test(`fresh PTY output holds the ${stage} inside the scan throttle`, async () => {
    let now = 0;
    const tracker = new TerminalAttentionTracker(undefined, { now: () => now, setTimer: () => 1 });
    tracker.register("pane", { agent: true });
    const question = () => {
      tracker.observe("pane", "Working... Trust   this ");
      now += 1;
      tracker.observe("pane", "   folder?");
    };
    if (stage === "paste") question();
    const written = [];
    const result = await runDictationWrites([{ data: "body", delayAfterMs: 1 }, { data: "\r" }], {
      asking: () => tracker.holdsDictation("pane"),
      write: (data) => { written.push(data); tracker.noteInput("pane", data); },
      delay: async () => question(),
    });
    assert.equal(result, `held-before-${stage}`);
    assert.deepEqual(written, stage === "paste" ? [] : ["body"]);
  });
}

test("an action notification cannot dismiss an unanswered question for dictation", () => {
  const events = [];
  const tracker = new TerminalAttentionTracker((event) => events.push(event));
  tracker.observe("pane", "Trust this folder?");
  tracker.observe("pane", "\x1b]9;Permission required\x07");
  assert.equal(tracker.holdsDictation("pane"), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, "notification");
  tracker.noteInput("pane", "user input");
  assert.equal(tracker.holdsDictation("pane"), false);
});

test("dictation accepts only the three supported agent kinds", () => {
  for (const kind of ["shell", "opencode", "grok", "hermes"]) {
    assert.deepEqual(planDictationSubmit({ kind, status: "running", awaitsUser: false, text: "sample", platform: "win32" }),
      { ok: false, reason: "not-running" });
  }
});

test("a failed Enter warns about the paste already in the input box", async () => {
  const result = await runDictationWrites([{ data: "typed" }, { data: "\r" }], {
    asking: () => false,
    write: (data) => { if (data === "\r") throw new Error("offline"); },
    delay: noDelay,
  });
  assert.equal(result, "failed-after-paste");
  assert.match(dictationSubmitError(result, "Agent"), /check its input box/i);
});
