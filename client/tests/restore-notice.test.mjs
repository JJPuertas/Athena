import assert from "node:assert/strict";
import test from "node:test";

import { restoreNotice, restoreProblemReason, sameUnrestored } from "../src/restore-notice.ts";

const ledger = "D:\\Work\\ledger";

function unrestored(id, problem, detail = null, title = `Agent ${id}`) {
  return { id, kind: "codex", title, workspace: ledger, problem, detail };
}

test("a project on a drive that isn't connected: the dialog says so and waits for the folder", () => {
  const notice = restoreNotice("ledger", ledger, [
    unrestored("a", "workspace-unavailable", null, "Codex Builder"),
    unrestored("b", "workspace-unavailable", null, "Claude Resume"),
  ]);
  assert.equal(notice.title, "ledger isn't available");
  assert.equal(
    notice.message,
    "Athena can't reach D:\\Work\\ledger. If it's on a drive that isn't connected, connect it and its 2 agents come back on their own. "
      + "Cancel keeps them saved for the next time you open this project; Forget drops them.",
  );
  assert.deepEqual(notice.agents, [
    { id: "a", title: "Codex Builder", reason: "Waiting for the folder" },
    { id: "b", title: "Claude Resume", reason: "Waiting for the folder" },
  ]);
  assert.equal(notice.waitsForFolder, true);
});

test("one agent: the text speaks of it, not them", () => {
  const notice = restoreNotice("ledger", ledger, [unrestored("a", "workspace-unavailable")]);
  assert.match(notice.message, /connect it and its agent comes back on its own\./);
  assert.match(notice.message, /Cancel keeps it saved .*; Forget drops it\.$/);
});

test("agents that could not start: Retry is offered and nothing waits for a folder", () => {
  const notice = restoreNotice("ledger", ledger, [
    unrestored("a", "session-missing"),
    unrestored("b", "launch-failed", "spawn codex ENOENT"),
    unrestored("c", "launch-deferred"),
  ]);
  assert.equal(notice.title, "3 agents in ledger didn't come back");
  assert.equal(notice.message, "Retry tries again. Cancel keeps them saved for the next time you open this project; Forget drops them.");
  assert.deepEqual(notice.agents.map((agent) => agent.reason), [
    "Its conversation no longer exists",
    "Couldn't start: spawn codex ENOENT",
    "Not started",
  ]);
  assert.equal(notice.waitsForFolder, false);
  assert.equal(restoreNotice("ledger", ledger, [unrestored("a", "launch-failed")]).title, "An agent in ledger didn't come back");
});

test("each reason reads on its own, with the main process's detail when there is one", () => {
  assert.equal(restoreProblemReason("launch-deferred", "Memory is low."), "Not started: Memory is low.");
  assert.equal(restoreProblemReason("launch-failed", null), "Couldn't start");
});

test("a repeated check with no news is recognised, so the dialog stays as it is", () => {
  const first = [unrestored("a", "workspace-unavailable"), unrestored("b", "workspace-unavailable")];
  assert.equal(sameUnrestored(first, first.map((item) => ({ ...item }))), true);
  assert.equal(sameUnrestored(first, first.slice(1)), false);
  assert.equal(sameUnrestored(first, [first[0], { ...first[1], problem: "launch-failed" }]), false);
  assert.equal(sameUnrestored([], []), true);
});
