import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { writeAgentEnvelope } from "../dist-electron/agent-message-transport.js";
import { laboratory, work } from "./orchestrator-fixture.mjs";

// A real, disposable module and independent Node processes. None of the
// commands or executable code here come from a mailbox, model or host project.
const initial = `export function duration(start, end) {
  const minutes = value => Number(value.slice(11, 13)) * 60 + Number(value.slice(14, 16));
  return minutes(end) - minutes(start);
}
`;
const corrected = `export function duration(start, end) {
  const minutes = (Date.parse(end + ":00Z") - Date.parse(start + ":00Z")) / 60000;
  if (minutes < 0) throw new RangeError("Earlier end");
  return minutes;
}
`;
const cases = [
  ["2026-04-10T23:30", "2026-04-11T00:15"],
  ["2026-04-10T09:00", "2026-04-10T10:30"],
  ["2026-04-10T10:30", "2026-04-10T09:00"],
  ["2026-04-10T11:00", "2026-04-10T11:00"],
];
const expected = [45, 90, "RangeError", 0];

function measure(workspace) {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { duration } from "./duration.mjs";
    const results = ${JSON.stringify(cases)}.map(pair => {
      try { return duration(...pair); } catch (error) { return error.name; }
    });
    process.stdout.write(JSON.stringify(results));
  `], { cwd: workspace, encoding: "utf8", windowsHide: true, timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function publish(x, file, conclusion, evidence, tests, files = "none") {
  const text = [
    "Conclusion: " + conclusion, "Evidence: " + evidence, "Files: " + files, "Tests: " + tests,
    "Blockers: none", "<!-- athena:complete " + file + " " + x.row(file).attempt + " -->", "",
  ].join("\n");
  const dest = path.join(x.paths.repliesDir, file);
  const draft = path.join(x.paths.repliesDir, "." + file);
  fs.writeFileSync(draft, text);
  fs.renameSync(draft, dest);
}

function review(x, file, verdict, decision, verification, discriminatingTest) {
  const sha256 = createHash("sha256").update(fs.readFileSync(path.join(x.paths.repliesDir, file))).digest("hex");
  const record = { attempt: x.row(file).attempt, sha256, verdict, decision, verification, discriminatingTest };
  fs.writeFileSync(path.join(x.paths.dir, "reviews", file + ".json"), JSON.stringify(record));
}

for (const [lead, editor, reviewer] of [
  ["gemini", "codex", "claude"], ["codex", "claude", "gemini"], ["claude", "gemini", "codex"],
]) {
  test(`agenda: ${lead} integrates, ${editor} reproduces and edits once, ${reviewer} pauses for a human`, async t => {
    const x = await laboratory(t, { kind: lead });
    const module = path.join(x.workspace, "duration.mjs");
    fs.writeFileSync(module, initial);
    const before = measure(x.workspace);
    assert.deepEqual(before, [-1395, 90, -90, 0]);
    const reproduce = "01-" + editor + "-time.md";
    const audit = "02-" + reviewer + "-edges.md";
    const edit = "03-" + editor + "-time.md";
    const goal = {
      objective: "Fix calendar intervals across midnight",
      limits: "Only duration.mjs, separate provider accounts",
      acceptance: "Next day 45, daytime 90, earlier same day error, equal times zero",
      integrator: "coordinator",
    };
    fs.writeFileSync(path.join(x.paths.dir, "brief.json"), JSON.stringify(goal));
    const board = () => x.engine.snapshot(x.chief.id);

    // Every follow-up passes through the production input sequencer. The
    // simulated PTY records both paste and Enter per physical destination.
    const writes = [];
    const submit = (pane, text) => writeAgentEnvelope(pane.kind, text, "win32", {
      current: () => x.panes.includes(pane),
      asking: () => Boolean(pane.question),
      write: async data => { writes.push({ to: pane.id, data }); },
      delay: async () => {},
    });
    const send = x.host.sendMessage;
    x.host.sendMessage = async (target, text, key) => {
      const pane = x.panes.find(p => p.id === target);
      assert.ok(pane);
      const state = await submit(pane, text);
      const id = await send(target, text, key);
      x.states.set(id, state === "written" ? "delivered" : state === "queued" ? "pending" : state);
      return id;
    };
    x.task(reproduce, work("protocol: 2\nobjective: Reproduce elapsed time\n", "Measure the overnight failure. Read only."));
    x.task(audit, work("protocol: 2\nobjective: Challenge the wrap hypothesis\n", "Independently check the same-day edge case. Read only."));
    await x.tick(4);
    assert.deepEqual(x.launches.map(l => l.kind), [editor, reviewer]);
    const [, author, critic] = x.panes;
    const session = author.providerSessionId;
    const attempt = x.row(reproduce).attempt;
    assert.equal(board().objective, goal.objective);
    critic.question = "approval";
    x.engine.noteAttention({ id: critic.id, reason: "approval" });
    await x.tick(3);
    assert.equal(board().questions, 1);
    assert.equal(await submit(critic, "Review the interval again"), "queued");
    publish(x, reproduce, "The end date was discarded", "23:30 to next day 00:15 gave -1395", "Reproduced -1395 in duration.mjs");
    await x.tick(4);
    assert.equal(board().verified, 0);
    assert.deepEqual(writes.filter(w => w.to === critic.id), [], "no automatic text or Enter at approval");
    assert.deepEqual(x.to(critic.id), []);
    assert.deepEqual(measure(x.workspace), before);
    review(x, reproduce, "accept", "Use the date as well as time", "Independently reproduced -1395 for the overnight case");
    // The test double becomes available. No trust response is sent.
    critic.question = null;
    await x.tick();
    assert.equal(board().questions, 0);
    publish(x, audit, "Add a day whenever the answer is negative", "A wrap yields 45 minutes", "Overnight example passed");
    await x.tick(3);
    review(x, audit, "conflict", "A day may not be missing", "The overnight example alone cannot distinguish the fixes");
    await x.tick();
    assert.match(board().tasks[1].label, /discriminating/i);
    const blanketWrap = before.map(value => value < 0 ? value + 1440 : value);
    assert.equal(blanketWrap[0], expected[0]);
    assert.equal(blanketWrap[2], 1350);
    assert.notEqual(blanketWrap[2], expected[2]);
    const contrast = "10:30 to 09:00 on the same day would yield 1350 instead of an error";
    review(x, audit, "reject", "Reject unconditional wrap", "Compared both fixes on an earlier same-day finish", contrast);
    await x.tick();
    assert.equal(board().verified, 1);
    await x.engine.action({ ...board(), kind: "prepare", file: audit });
    x.task(edit, work("protocol: 2\nobjective: Apply the calendar fix\nedits: duration.mjs\ndepends-on: " + reproduce +
      "\ncontext-from: " + reviewer + "-edges\n", "Use dates. Reject earlier ends. Run all four cases."));
    await x.tick(3);
    assert.equal(x.launches.length, 2);
    assert.equal(x.row(edit).attempt, attempt);
    assert.equal(x.row(edit).workerPaneId, author.id);
    assert.equal(x.to(author.id).length, 1);
    assert.ok(x.to(author.id)[0].text.includes(path.join(x.paths.dir, "handoffs", audit)));
    assert.ok(x.to(author.id)[0].text.includes(edit));
    assert.equal(x.state().deliveries["handoff:" + edit].stage, "written");
    const handoff = x.state().deliveries["handoff:" + edit].key;

    // Close during editing. The physical pane can change on reopen, but its
    // provider conversation, role and original attempt must remain the same.
    const reopened = { ...author, restoredFrom: author.id, id: "restored-time", title: "Renamed editor" };
    x.panes[1] = reopened;
    await x.restore();
    await x.tick(6);
    assert.equal(x.row(edit).workerPaneId, reopened.id);
    assert.equal(x.state().workers[editor + "-time"].sessionId, session);
    assert.equal(x.row(edit).attempt, attempt);
    assert.equal(x.sent.filter(m => m.key === handoff).length, 1);
    assert.equal(x.to(reopened.id).length, 1, "one recovery hint to the same conversation");
    assert.notEqual(x.to(reopened.id)[0].key, handoff);
    assert.equal(writes.filter(w => w.to === author.id && w.data === "\r").length, 1);
    assert.deepEqual(writes.filter(w => w.to === critic.id), []);

    fs.writeFileSync(module, corrected);
    const after = measure(x.workspace);
    assert.deepEqual(after, expected);
    publish(x, edit, "Date-aware duration in minutes", "45 minutes, 90 minutes, RangeError, 0 minutes", "4 of 4 checks passed", "duration.mjs");
    await x.tick(4);
    assert.equal(board().verified, 1);
    assert.deepEqual(measure(x.workspace), expected, "independent rerun by integrator");
    review(x, edit, "accept", "Integrated date-aware duration", "Independent rerun passed 45, 90, RangeError, 0", contrast);
    await x.tick(4);
    await x.restore();
    await x.tick(4);
    assert.equal(board().verified, 2);
    assert.equal(board().tasks[1].verified, false);
    assert.equal(x.launches.length, 2);
    assert.equal(x.to(author.id).length, 1);
    assert.equal(x.to(reopened.id).length, 1);
    for (const file of [reproduce, audit]) {
      assert.equal(x.launches.filter(l => l.task.includes(path.join(x.paths.tasksDir, file))).length, 1);
    }
    const report = fs.readFileSync(path.join(x.paths.dir, "outcome.md"), "utf8");
    for (const text of ["Work", "Verified", "Risks", "Needs your input", "1350", "45 minutes", "90 minutes", "RangeError", "0 minutes"]) {
      assert.ok(report.includes(text), text);
    }
    assert.equal(report.includes(x.workspace), false);
    assert.deepEqual(x.logs, []);
    t.diagnostic(`${lead} · ${before.join(", ")} -> ${after.join(", ")} · 2 launches · 1 edit · 0 writes to approval`);
  });
}
