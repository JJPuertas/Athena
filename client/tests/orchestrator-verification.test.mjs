import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { laboratory, first, second, work } from "./orchestrator-fixture.mjs";
import { orchestratorMailboxPaths } from "../dist-electron/orchestrator.js";

const v2 = (headers = "") => work("protocol: 2\n" + headers);
const brief = {
  objective: "Validate elapsed time", limits: "Only the example module", acceptance: "All four calendar cases pass", integrator: "coordinator",
};
const result = "Conclusion: Overnight time is valid\nEvidence: 45 minutes\nFiles: sample.ts\nTests: interval.test passed\nBlockers: none";
const view = x => x.engine.snapshot(x.chief.id);
const writeBrief = (x, fields = {}) => fs.writeFileSync(path.join(x.paths.dir, "brief.json"), JSON.stringify({ ...brief, ...fields }));
const publish = (x, body = result, file = first) => {
  const text = body + "\n<!-- athena:complete " + file + " " + x.row(file).attempt + " -->\n";
  x.reply(file, text);
  return text;
};
function review(x, file = first, fields = {}) {
  const target = path.join(x.paths.dir, "reviews", file + ".json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const sha256 = createHash("sha256").update(fs.readFileSync(path.join(x.paths.repliesDir, file))).digest("hex");
  fs.writeFileSync(target, JSON.stringify({
    attempt: x.row(file).attempt, sha256, verdict: "accept",
    decision: "Kept the calendar date", verification: "Ran calendar.test independently and all four checks passed", ...fields,
  }));
  return target;
}

test("the coordinator brief and task scope are projected without the private prompt", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2("objective: Reproduce midnight\nedits: src/time.ts, src/clock.ts\n"));
  assert.equal(view(x).objective, brief.objective);
  assert.equal(view(x).acceptance, brief.acceptance);
  assert.equal(view(x).limits, brief.limits);
  assert.equal(view(x).tasks[0].objective, "Reproduce midnight");
  assert.deepEqual(view(x).tasks[0].edits, ["src/time.ts", "src/clock.ts"]);
  assert.ok(!JSON.stringify(view(x)).includes("Review the interval calculation"));
  assert.equal(x.launches.length, 1);
});

test("bad briefs hold dispatch without losing work; a single integrator is required", async t => {
  const x = await laboratory(t);
  writeBrief(x, { integrator: ["one", "two"] });
  await x.start(v2());
  assert.equal(x.launches.length, 0);
  assert.match(view(x).tasks[0].label, /brief/i);
  writeBrief(x, { acceptance: "" });
  await x.tick();
  assert.equal(x.launches.length, 0);
  writeBrief(x);
  await x.tick();
  assert.equal(x.launches.length, 1);
});

test("two workers of one provider can work but an overlapping edit scope waits for integration", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  x.task(first, v2("edits: src/time\n"));
  x.task("02-codex-other.md", v2("edits: SRC\\time\\clock.ts\n"));
  x.task("03-codex-tests.md", v2("edits: tests/time.spec.ts\n"));
  await x.tick(5);
  assert.deepEqual(x.launches.map(l => l.binding.role), ["codex-review", "codex-tests"]);
  assert.match(view(x).tasks[1].label, /edit/i);
  publish(x, result.replace("sample.ts", "src/time/clock.ts"));
  await x.tick(4);
  assert.equal(x.launches.length, 2, "receipt is not an integration decision");
  review(x);
  await x.tick(3);
  assert.equal(x.launches.length, 3);
  assert.equal(x.launches[2].binding.role, "codex-other");
});

test("edit scope rejects traversal, absolute paths and mailbox paths", async t => {
  const x = await laboratory(t);
  for (const [i, file] of ["../hidden", "a/../b", "/etc/data", "D:\\elsewhere", ".athena/tasks", ".git/config", "lib/**", "con.txt"].entries()) {
    x.task(String(10 + i) + "-codex-test.md", v2("edits: " + file + "\n"));
  }
  await x.tick(5);
  assert.equal(x.launches.length, 0);
  assert.equal(view(x).tasks.filter(t => t.state === "not-dispatched").length, 8);
});

test("receipt needs independent, correlated acceptance and changed inputs revoke it", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  const text = publish(x);
  await x.tick(3);
  assert.equal(view(x).verified, 0);
  for (const fields of [{ attempt: "0".repeat(24) }, { sha256: "f".repeat(64) }, { verification: "" },
    { decision: "TODO" }, { verdict: "maybe" }, { verification: "not run because blocked" },
    { verification: "OK" }, { decision: "..." }, { verification: "passed" }]) {
    review(x, first, fields);
    await x.tick(3);
    assert.equal(view(x).verified, 0);
  }
  const proof = review(x);
  await x.tick(3);
  assert.equal(view(x).verified, 1);
  assert.match(view(x).tasks[0].verification, /independently/);
  const acceptedAt = x.row().verifiedAt;
  await x.restore();
  await x.tick(4);
  assert.equal(x.row().verifiedAt, acceptedAt);
  assert.equal(view(x).verified, 1);
  fs.unlinkSync(proof);
  await x.tick();
  assert.equal(view(x).verified, 0);
  review(x);
  await x.tick();
  assert.equal(view(x).verified, 1);
  x.reply(first, text.replace("45", "94"));
  await x.tick();
  assert.equal(view(x).verified, 0);
  assert.match(view(x).tasks[0].label, /change|stale/i);
  review(x);
  await x.tick(4);
  assert.equal(view(x).verified, 0, "a review cannot bless a different publication");
  x.reply(first, text);
  review(x);
  await x.tick();
  assert.equal(view(x).verified, 1);
  x.task(first, v2("fresh: true\n"));
  await x.tick();
  assert.equal(view(x).verified, 0, "a changed task also invalidates the proof");
});

test("a changed reply cannot appear as current evidence or be exported from a stale board", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  const text = publish(x);
  await x.tick(3);
  review(x);
  await x.tick();
  const accepted = view(x);
  assert.equal(accepted.verified, 1);
  x.reply(first, text.replace("45 minutes", "63 minutes"));
  const notes = path.join(x.paths.dir, "handoffs", first);
  await assert.rejects(x.engine.action({ ...accepted, kind: "prepare", file: first }), /changed/i);
  assert.equal(fs.existsSync(notes), false);
  await x.tick();
  const task = view(x).tasks[0];
  assert.equal(view(x).verified, 0);
  assert.match(task.label, /reply changed/i);
  assert.equal(task.sha256, null);
  assert.equal(task.evidence, "");
  assert.equal(task.publication, null);
  assert.doesNotMatch(fs.readFileSync(x.paths.statusPath, "utf8"), /45 minutes|SHA-256:/);
  assert.doesNotMatch(fs.readFileSync(path.join(x.paths.dir, "outcome.md"), "utf8"), /Overnight time is valid/);
  x.reply(first, text);
  await x.tick();
  assert.equal(view(x).verified, 1);
  assert.equal(view(x).tasks[0].sha256, accepted.tasks[0].sha256);
});

test("a disagreement needs a discriminating check even after recovery and review deletion", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  publish(x);
  await x.tick(3);
  const proof = review(x, first, { verdict: "conflict", decision: "Does every negative interval wrap?" });
  await x.tick();
  assert.match(view(x).tasks[0].label, /discriminating/i);
  fs.unlinkSync(proof);
  await x.restore();
  review(x);
  await x.tick();
  assert.equal(view(x).verified, 0);
  review(x, first, { discriminatingTest: "Earlier same-day finish raises an error instead of wrapping" });
  await x.tick();
  assert.equal(view(x).verified, 1);
  assert.match(view(x).tasks[0].discriminatingTest, /same-day/);
  await x.engine.action({ ...view(x), kind: "prepare", file: first });
  const notes = fs.readFileSync(path.join(x.paths.dir, "handoffs", first), "utf8");
  for (const finding of ["45 minutes", "same-day", "Kept the calendar date", "four checks"]) assert.ok(notes.includes(finding));
  await x.start(v2("context-from: codex-review\n"), "02-claude-check.md");
  assert.ok(x.launches[1].task.includes(path.join(x.paths.dir, "handoffs", first)));
});

test("incomplete or blocked results cannot pass review or satisfy dependencies", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  const bad = [
    result.replace("Files: sample.ts\n", ""), result.replace("interval.test passed", "not run"),
    result.replace("sample.ts", "TODO"), result.replace("interval.test passed", "pass"),
    result.replace("45 minutes", "TBD after review"),
    result.replace("45 minutes", "TODO"), result.replace("Blockers: none", "Blockers: permission pending"),
    result + "\nEvidence: second ambiguous claim",
  ];
  for (const [index, body] of bad.entries()) {
    const file = String(10 + index) + "-codex-review.md";
    await x.start(v2(), file);
    publish(x, body, file);
    await x.tick(3, 8000);
    review(x, file);
    await x.start(v2("depends-on: " + file + "\n"), String(20 + index) + "-claude-synthesis.md");
  }
  await x.tick();
  assert.equal(view(x).verified, 0);
  assert.ok(x.launches.every(l => l.kind === "codex"));
  assert.equal(view(x).tasks.filter(t => t.state === "not-dispatched").length, bad.length);
});

test("the acceptance record never upgrades a legacy, stopped or ATHENA result", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start();
  await x.answer(result);
  await x.start("stop: true", second);
  await x.start("effort: invalid\n---\nerror", "03-claude-check.md");
  await x.tick();
  for (const name of [first, second, "03-claude-check.md"]) review(x, name);
  await x.tick(3);
  assert.equal(view(x).verified, 0);
});

test("summaries, notes and events hide path and credential material", async t => {
  const x = await laboratory(t);
  writeBrief(x, { objective: "Sensitive work C:\\private\\outside", limits: "token=PRIVATE_VALUE" });
  await x.start(v2());
  publish(x, result.replace("45 minutes", "Bearer PRIVATE_VALUE").replace("sample.ts", "/home/person/file"));
  await x.tick(3);
  review(x, first, { verification: "result from https://example.invalid/?password=PRIVATE_VALUE" });
  await x.tick();
  await x.engine.action({ ...view(x), kind: "prepare", file: first });
  const notes = fs.readFileSync(path.join(x.paths.dir, "handoffs", first), "utf8");
  for (const text of [JSON.stringify(view(x)), notes]) assert.doesNotMatch(text, /PRIVATE_VALUE|outside|\/home\/person/);
});

test("the documented example actually launches and the handoff documents the correlation protocol", async t => {
  for (const kind of ["codex", "claude", "gemini"]) {
    const x = await laboratory(t, { kind });
    const text = fs.readFileSync(x.paths.readmePath, "utf8");
    // Windows wraps the same complete assignment in a literal PowerShell here-string.
    const example = /```task\r?\n([\s\S]*?)\r?\n```/.exec(text)
      ?? /```powershell\r?\n& [^\r\n]+ -Kind task -Task '[^']+' -Text @'\r?\n([\s\S]*?)\r?\n'@\r?\n```/.exec(text);
    assert.ok(example);
    await x.start(example[1]);
    assert.equal(x.launches.length, 1);
    assert.equal(x.row().protocol, 2);
    assert.ok(x.row().objective);
    for (const field of ["Conclusion", "Evidence", "Files", "Tests", "Blockers"]) assert.ok(x.launches[0].task.includes(field + ":"));
    assert.match(x.launches[0].task, /permission/i);
    assert.ok(x.launches[0].task.includes(x.row().attempt));
    assert.deepEqual(x.row().edits ?? [], []);
  }
});

test("concurrent mailboxes reserve overlapping files once without leaking their owners", async t => {
  const x = await laboratory(t);
  const peer = x.pane("other", "claude", "Other");
  x.panes.push(peer);
  const id = "b9de730a";
  const paths = orchestratorMailboxPaths(x.workspace, id);
  await x.engine.enable(peer, id);
  const peerTask = "01-codex-peer.md";
  x.task(first, v2("edits: src/time\n"));
  fs.writeFileSync(path.join(paths.tasksDir, peerTask), v2("edits: src/Time/table.ts\n"));
  x.host.agentInstalled = async () => {
    await new Promise(resolve => setImmediate(resolve));
    return true;
  };
  await x.tick(5);
  assert.equal(x.launches.length, 1);
  const mainWon = x.launches[0].binding.role === "codex-review";
  const losing = () => x.engine.snapshot(mainWon ? peer.id : x.chief.id);
  const held = losing().tasks[0];
  assert.equal(held.state, "waiting");
  assert.match(held.label, /edit/i);
  assert.ok(!JSON.stringify(losing()).includes(mainWon ? first : peerTask));
  fs.writeFileSync(path.join(paths.tasksDir, "02-codex-docs.md"), v2("edits: docs/clock.md\n"));
  await x.tick(3);
  assert.equal(x.launches.length, 2);
  assert.equal(x.launches[1].binding.role, "codex-docs");
  fs.writeFileSync(path.join(mainWon ? x.paths.tasksDir : paths.tasksDir,
    mainWon ? "03-codex-review.md" : "03-codex-peer.md"), "stop: true");
  await x.tick(4);
  assert.equal(x.launches.length, 3);
  assert.equal(losing().tasks[0].state, "dispatched");
});

test("modified tasks invalidate evidence before any review or dependent launch", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  publish(x);
  await x.tick(3);
  x.task(first, v2("objective: Changed the assignment\n"));
  const file = "02-claude-check.md";
  await x.start(v2("depends-on: " + first + "\n"), file);
  assert.equal(x.launches.length, 1);
  assert.equal(x.row(file).state, "not-dispatched");
  assert.match(view(x).tasks[1].label, /changed|insufficient/i);
});

test("a verified synthesis loses credit if the result it relied on changes", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  const text = publish(x);
  await x.tick(3);
  review(x);
  const file = "02-claude-check.md";
  await x.start(v2("depends-on: " + first + "\n"), file);
  publish(x, result, file);
  await x.tick(3);
  review(x, file);
  await x.tick(3);
  assert.equal(view(x).verified, 2);
  x.reply(first, text.replace("45", "54"));
  await x.tick(3);
  assert.equal(view(x).verified, 0);
  assert.match(view(x).tasks[1].label, /dependency/i);
  const revision = view(x).revision;
  await x.tick(3);
  assert.equal(view(x).revision, revision, "a stable invalidation should not emit duplicate events");
  await x.restore();
  assert.equal(view(x).verified, 0);
  assert.equal(x.launches.length, 2);
});

for (const field of ["task", "brief"]) {
  test("a reminder after reopening waits for the original " + field, async t => {
    const x = await laboratory(t);
    writeBrief(x);
    await x.start(v2());
    const attempt = x.row().attempt;
    if (field === "task") x.task(first, v2("objective: A different assignment\n"));
    else writeBrief(x, { acceptance: "Check something else" });
    x.wait(20_000);
    await x.restore();
    await x.tick(5);
    assert.equal(x.to("worker-1").length, 0);
    assert.match(view(x).tasks[0].label, /changed/i);
    assert.equal(x.row().attempt, attempt);

    x.task(first, v2());
    writeBrief(x);
    await x.tick(4);
    assert.equal(x.to("worker-1").length, 1);
    assert.equal(x.launches.length, 1);
  });
}

test("oversized task, reply or review suspends just its evidence chain until exact restoration", async t => {
  for (const kind of ["task", "reply", "review"]) {
    const x = await laboratory(t);
    writeBrief(x);
    await x.start(v2());
    publish(x);
    await x.tick(3);
    const reviewPath = review(x);
    await x.tick(2);
    assert.equal(view(x).verified, 1);
    const file = kind === "review" ? reviewPath : path.join(kind === "task" ? x.paths.tasksDir : x.paths.repliesDir, first);
    const original = fs.readFileSync(file);
    x.wait(20_000);
    x.host.nextState = "pending";
    await x.start(v2("depends-on: " + first + "\n"), second);
    const [queued] = x.to("worker-1");
    const oversized = Buffer.alloc((kind === "review" ? 16_384 : 1_048_576) + 1, 120);
    fs.writeFileSync(file, oversized);
    const synthesis = "03-claude-check.md";
    await x.start(v2("depends-on: " + first + "\n"), synthesis);
    await x.tick(3);
    assert.equal(view(x).verified, 0);
    assert.equal(view(x).recovery, null);
    assert.match(view(x).tasks[0].label, new RegExp(kind + ".*exceeds", "i"));
    assert.equal(view(x).tasks[2].state, "waiting");
    assert.equal(x.row(synthesis), undefined);
    assert.deepEqual(x.cancelled, [queued.id]);
    assert.equal(x.launches.length, 1);
    await x.restore();
    await x.tick(4);
    assert.equal(view(x).verified, 0);
    assert.equal(x.to("worker-1").length, 1);
    assert.deepEqual(fs.readFileSync(file), oversized);
    x.host.nextState = "delivered";
    fs.writeFileSync(file, original);
    await x.tick(5);
    assert.equal(view(x).verified, 1);
    assert.equal(x.row(synthesis).state, "dispatched");
    assert.deepEqual(x.to("worker-1").map(m => x.states.get(m.id)), ["failed", "delivered"]);
    assert.equal(x.to("worker-1")[1].key, queued.key);
  }
});

test("withdrawn receipt notices are not transport failures and oversized evidence cannot be displayed as current", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  x.host.nextState = "pending";
  const text = publish(x);
  await x.tick(3);
  review(x);
  await x.tick(2);
  assert.equal(view(x).verified, 1);
  const [notice] = x.to(x.chief.id);
  x.reply(first, "q".repeat(1_048_577));
  await x.tick(3);
  assert.deepEqual(x.cancelled, [notice.id]);
  assert.equal(view(x).verified, 0);
  assert.equal(view(x).tasks[0].sha256, null);
  assert.equal(view(x).tasks[0].evidence, "");
  assert.ok(!view(x).deliveries.some(d => d.key === "reply:" + first));
  assert.doesNotMatch(fs.readFileSync(x.paths.statusPath, "utf8"), /45 minutes|failed \(/);
  x.host.nextState = "delivered";
  x.reply(first, text);
  await x.tick(4);
  assert.equal(view(x).verified, 1);
  assert.equal(view(x).tasks[0].evidence, "45 minutes");
  assert.equal(x.to(x.chief.id).length, 2);
  assert.equal(x.to(x.chief.id)[1].key, notice.key);
});

test("oversized context holds queued follow-ups as well as future work", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  const text = publish(x);
  await x.tick(3);
  const other = "02-claude-check.md";
  const next = "03-claude-check.md";
  await x.start(v2(), other);
  publish(x, result, other);
  await x.tick(3);
  x.wait(20_000);
  x.host.nextState = "pending";
  await x.start(v2("context-from: codex-review\n"), next);
  const [queued] = x.to("worker-2");
  x.reply(first, "q".repeat(1_048_577));
  await x.start(v2("context-from: codex-review\n"), "04-gemini-summary.md");
  assert.deepEqual(x.cancelled, [queued.id]);
  assert.equal(x.launches.length, 2);
  assert.match(view(x).tasks[2].label, /context/i);
  assert.match(view(x).tasks[3].label, /context/i);
  x.host.nextState = "delivered";
  x.reply(first, text);
  await x.tick(4);
  assert.equal(x.launches.length, 3);
  assert.equal(x.to("worker-2").length, 2);
  assert.equal(x.to("worker-2")[1].key, queued.key);
});

test("a reply that grows during a slow provider call cannot start the dependent task", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  const original = publish(x);
  await x.tick(3);
  const check = x.host.agentInstalled;
  x.host.agentInstalled = async () => {
    x.reply(first, "q".repeat(1_048_577));
    x.host.agentInstalled = check;
    return true;
  };
  await x.start(v2("depends-on: " + first + "\n"), "02-claude-check.md");
  await x.tick(3);
  assert.equal(x.launches.length, 1);
  assert.equal(view(x).recovery, null);
  assert.equal(view(x).tasks[1].state, "waiting");
  x.reply(first, original);
  await x.tick(3);
  assert.equal(x.launches.length, 2);
});

test("a changed prerequisite withdraws queued work and prevents resending it across a pause", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  const original = publish(x);
  await x.tick(3);
  review(x);
  await x.tick(3);
  x.wait(20_000);
  x.host.nextState = "pending";
  await x.start(v2("depends-on: " + first + "\n"), second);
  const [pending] = x.to("worker-1");
  assert.equal(x.states.get(pending.id), "pending");

  x.reply(first, original.replace("45", "99"));
  await x.tick(2);
  assert.deepEqual(x.cancelled, [pending.id]);
  assert.match(view(x).tasks[1].label, /dependency/i);
  assert.equal(view(x).verified, 0);
  await x.engine.action({ ...view(x), kind: "pause" });
  x.host.nextState = "delivered";
  await x.engine.action({ ...view(x), kind: "resume" });
  await x.tick(4);
  assert.equal(x.to("worker-1").length, 1);
  assert.ok(!view(x).deliveries.some(d => d.key === "handoff:" + second && d.canRetry));

  x.reply(first, original);
  await x.tick(4);
  assert.deepEqual(x.to("worker-1").map(m => x.states.get(m.id)), ["failed", "delivered"]);
  assert.equal(x.to("worker-1")[1].key, pending.key);
  assert.equal(view(x).verified, 1);
});

test("rejecting an explicitly blocked edit releases its scope without crediting its result", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  const edit = v2("edits: src/time.ts\n");
  await x.start(edit);
  publish(x, result.replace("Blockers: none", "Blockers: missing capability"));
  await x.tick(3);
  await x.start(edit, "02-claude-check.md");
  assert.equal(x.launches.length, 1);
  review(x);
  await x.tick(3);
  assert.equal(x.launches.length, 1);
  assert.equal(view(x).verified, 0);

  review(x, first, { verdict: "reject", decision: "Discard this change and reassign it." });
  await x.tick(3);
  assert.equal(x.row().verdict, "reject");
  assert.equal(x.launches.length, 2);
  assert.equal(x.launches[1].binding.role, "claude-check");
  assert.equal(view(x).verified, 0);
});

test("provider launch diagnostics never publish private paths or credentials in the mailbox", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  x.host.spawnWorker = async () => { throw new Error("Failed in C:\\other-folder\\config password=PRIVATE_VALUE"); };
  await x.start(v2());
  await x.tick(3);
  assert.equal(x.row().state, "not-dispatched");
  const reply = fs.readFileSync(path.join(x.paths.repliesDir, first), "utf8");
  const status = fs.readFileSync(x.paths.statusPath, "utf8");
  assert.doesNotMatch(JSON.stringify([x.state(), view(x), reply, status, x.sent]), /PRIVATE_VALUE|other-folder/);
});

test("the last provider check cannot start a synthesis with newly changed evidence", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  const original = publish(x);
  await x.tick(3);
  const check = x.host.agentInstalled;
  x.host.agentInstalled = async () => {
    x.reply(first, original.replace("45", "54"));
    x.host.agentInstalled = check;
    return true;
  };
  const synthesis = "02-claude-check.md";
  await x.start(v2("depends-on: " + first + "\n"), synthesis);
  await x.tick(3);
  assert.equal(x.launches.length, 1);
  assert.equal(x.row(synthesis).state, "not-dispatched");
  assert.equal(view(x).verified, 0);
});

test("an edit without acceptance criteria can be rejected but never verified", async t => {
  const x = await laboratory(t);
  const edit = v2("edits: src/time.ts\n");
  await x.start(edit);
  publish(x);
  await x.tick(3);
  review(x);
  await x.start(edit, "02-claude-editor.md");
  assert.equal(x.launches.length, 1);
  assert.equal(view(x).verified, 0);
  review(x, first, { verdict: "reject", decision: "Discard this edit without acceptance criteria." });
  await x.tick(3);
  assert.equal(x.row().verdict, "reject");
  assert.equal(x.launches.length, 2);
  assert.equal(view(x).verified, 0);
});

test("a malformed header can be corrected without repeating its private value in a reply", async t => {
  const x = await laboratory(t);
  await x.start("model: C:\\other-folder\\config password=PRIVATE_VALUE\neffort: high\n---\nReview it.");
  await x.tick(3);
  assert.equal(x.launches.length, 0);
  const reply = fs.readFileSync(path.join(x.paths.repliesDir, first), "utf8");
  assert.match(reply, /model/i);
  assert.doesNotMatch(JSON.stringify([x.state(), view(x), reply, x.sent]), /PRIVATE_VALUE|other-folder/);
});

test("an unclassified file prevents an all-verified count even after reopening", async t => {
  const x = await laboratory(t);
  writeBrief(x);
  await x.start(v2());
  publish(x);
  await x.tick(3);
  review(x);
  await x.tick(3);
  assert.equal(view(x).verified, 1);
  x.task(second, "x".repeat(1_048_577));
  for (const reopen of [false, true]) {
    if (reopen) await x.restore();
    await x.tick(4);
    assert.equal(view(x).verified, 1);
    assert.equal(view(x).total, 2);
    assert.ok(view(x).tasks.find(task => task.file === second).fileIssue);
  }
});
