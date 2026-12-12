import fs from "node:fs";
import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import type { OrchestratorAction, OrchestratorSnapshot } from "../../electron/orchestrator-view-types";
import { laboratory, first, work } from "../orchestrator-fixture.mjs";

type Lab = Awaited<ReturnType<typeof laboratory>>;
const test = base.extend<{ lab: (options: object) => Promise<Lab> }>({
  lab: async ({}, use) => {
    const cleanup: Array<() => void> = [];
    try { await use(options => laboratory({ after: (fn: () => void) => cleanup.push(fn) }, options)); }
    finally { cleanup.forEach(fn => fn()); }
  },
});

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const board = (page: Page) => page.getByRole("region", { name: "Orchestrator board" });
const toggle = (page: Page) => button(page, "Orchestrator board");
const pane = (page: Page, name: string) => page.locator(`[data-pane-id][aria-label="${name} Builder terminal pane"]`);
const ids = (page: Page) => page.evaluate(() => (window as any).appTest.paneIds() as string[]);
const refresh = (page: Page, x: Lab) => page.evaluate(view => (window as any).appTest.emitBoard(view), x.engine.snapshot(x.chief.id));
const writes = (page: Page) => page.evaluate(() => (window as any).appTest.terminalIo.written);
const firstResult = "Conclusion: date rollover matters\nEvidence: 45 minutes across midnight\nFiles: sample.ts\nTests: overnight check passed\nBlockers: none";

async function open(page: Page, labels = ["Gemini", "Codex"], theme = "classic") {
  await page.addInitScript(theme => localStorage.setItem("context-workspace:uiTheme", theme), theme);
  await page.goto("/tests/browser/app.html");
  await button(page, "Open client-portal").click();
  for (const label of labels) {
    await button(page, "New").click();
    await page.getByRole("menuitem", { name: new RegExp("^" + label) }).click();
  }
  await expect(page.locator("[data-pane-id]")).toHaveCount(labels.length);
  const [chiefId, ...workerIds] = await ids(page);
  return { chiefId, workerIds };
}

async function connect(page: Page, ...labs: Lab[]) {
  const commands: OrchestratorAction[] = [];
  const find = (id: string) => labs.find(x => x.chief.id === id)!;
  const control = {
    commands, rejectRead: false, rejectAction: false, hold: false, release: () => {},
  };
  await page.exposeFunction("readBoard", (id: string) => {
    if (control.rejectRead) throw new Error("Cannot read C:\\private\\secret");
    return find(id).engine.snapshot(id);
  });
  await page.exposeFunction("boardCommand", async (command: OrchestratorAction) => {
    commands.push(command);
    if (control.hold) await new Promise<void>(resolve => { control.release = resolve; });
    if (control.rejectAction) throw new Error("password=PRIVATE");
    return find(command.paneId).engine.action(command);
  });
  return control;
}

test.describe("Orchestrator board", () => {
  test("load error, empty mailbox, keyboard, busy actions and double click", async ({ page, lab }) => {
    const x = await lab(await open(page));
    const control = await connect(page, x);
    control.rejectRead = true;
    await expect(pane(page, "Gemini").getByRole("switch")).toHaveAccessibleDescription(/trust/i, { timeout: 2000 });
    await pane(page, "Gemini").getByRole("switch").click();
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    await toggle(page).focus();
    await page.keyboard.press("Space");
    await expect(board(page).getByRole("alert")).toBeVisible();
    await expect(board(page)).not.toContainText("private");
    control.rejectRead = false;
    await button(page, "Reload board").click();
    await expect(board(page)).toContainText("No tasks yet");
    const permissions = board(page).getByText("Worker permissions", { exact: true });
    await permissions.click();
    await expect(board(page)).toContainText("session trust");
    await expect(board(page)).toContainText("replies folder");
    await permissions.click();
    control.hold = true;
    await button(page, "Pause dispatch").dblclick();
    await expect.poll(() => control.commands.length).toBe(1);
    await expect(button(page, "Pause dispatch")).toBeDisabled();
    control.hold = false;
    control.release();
    await expect(button(page, "Resume dispatch")).toBeEnabled();
    expect(x.state().paused).toBe(true);
    control.rejectAction = true;
    await button(page, "Resume dispatch").click();
    await expect(board(page).getByRole("alert")).toBeVisible();
    await expect(board(page)).not.toContainText("PRIVATE");
    control.rejectAction = false;
    await button(page, "Resume dispatch").click();
    await expect(button(page, "Pause dispatch")).toBeEnabled();
    expect(x.state().paused).toBe(false);
    await button(page, "Pause dispatch").focus();
    await page.keyboard.press("Escape");
    await expect(toggle(page)).toBeFocused();
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    await pane(page, "Gemini").getByRole("switch").click();
    await expect(board(page)).toHaveCount(0);
  });

  for (const [width, theme] of [[1440, "classic"], [820, "daylight"]] as const) {
    test(`events, evidence, dependencies and question in ${theme} at ${width}`, async ({ page, lab }, info) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", event => { if (event.type() === "error") errors.push(event.text()); });
      const panes = await open(page, ["Gemini", "Codex", "Claude Code"], theme);
      const x = await lab(panes);
      await connect(page, x);
      await pane(page, "Gemini").getByRole("switch").click();
      await toggle(page).click();
      await expect(board(page)).toContainText("No tasks yet");
      const stale: OrchestratorSnapshot = x.engine.snapshot(x.chief.id);
      fs.writeFileSync(path.join(x.paths.dir, "brief.json"), JSON.stringify({
        objective: "Check elapsed time across midnight", limits: "Calendar calculations only",
        acceptance: "Overnight, daytime, earlier and equal timestamps", integrator: "coordinator",
      }));
      await x.start(work("protocol: 2\nobjective: Reproduce elapsed time\n"));
      x.panes[1].question = "approval";
      const other = "02-claude-check.md";
      await x.start(work("protocol: 2\n"), other);
      await x.answer(firstResult + "\n<!-- athena:complete " + other + " " + x.row(other).attempt + " -->", other);
      fs.writeFileSync(path.join(x.paths.dir, "reviews", other + ".json"), JSON.stringify({
        attempt: x.row(other).attempt, sha256: x.row(other).resultDigest,
        verdict: "accept", decision: "Use both calendar dates", verification: "Reran the overnight check and measured 45 minutes",
      }));
      await x.start(work("protocol: 2\ndepends-on: " + first + "\n"), "03-gemini-merge.md");
      await refresh(page, x);
      await page.evaluate(view => (window as any).appTest.emitBoard(view), stale);
      await expect(button(page, "Open question")).toBeEnabled();
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => document.fonts.ready);
      await expect(board(page)).toContainText("1 question");
      await expect(board(page)).toContainText("Check elapsed time across midnight");
      await expect(board(page)).toContainText("1/3 verified");
      await expect(board(page)).toContainText("Unconfirmed");
      await expect(board(page)).not.toContainText("session-");
      expect(await board(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`questions-${theme}.png`), animations: "disabled" });
      await button(page, "Select 03-gemini-merge.md").click();
      await expect(board(page)).toContainText("Depends on");
      await button(page, "Select " + other).click();
      await expect(board(page)).toContainText("45 minutes across midnight");
      await expect(board(page)).toContainText("Use both calendar dates");
      await expect(board(page)).toContainText("Reran the overnight check");
      await button(page, "Prepare handover").click();
      await expect(board(page)).toContainText("handoffs/" + other);
      await page.screenshot({ path: info.outputPath(`evidence-${theme}.png`), animations: "disabled" });
      await button(page, "Event history").click();
      await expect(board(page)).toContainText("Result received for review");
      await button(page, "Select " + first).click();
      const before = await writes(page);
      await button(page, "Open question").click();
      await expect(pane(page, "Codex")).toHaveClass(/activeTerminalPane/);
      expect(await writes(page)).toEqual(before);
      expect(x.to(panes.workerIds[0])).toHaveLength(0);
      expect(errors).toEqual([]);
    });
  }

  test("chooses a mailbox within the current project and discards stale updates", async ({ page, lab }) => {
    const panes = await open(page);
    const gemini = await lab(panes);
    const codex = await lab({ chiefId: panes.workerIds[0], kind: "codex", mailboxId: "abcdef99" });
    await connect(page, gemini, codex);
    await pane(page, "Gemini").getByRole("switch").click();
    await pane(page, "Codex").getByRole("switch").click();
    await toggle(page).click();
    await board(page).getByRole("combobox").selectOption(codex.chief.id);
    await button(page, "Pause dispatch").click();
    await expect(button(page, "Resume dispatch")).toBeVisible();
    expect(codex.state().paused).toBe(true);
    expect(gemini.state().paused).not.toBe(true);
    await page.locator(".sidebarWorkspaceMain").filter({ hasText: "athena-fork" }).click();
    await refresh(page, codex);
    await expect(board(page)).toHaveCount(0);
    await page.locator(".sidebarWorkspaceMain").filter({ hasText: "client-portal" }).click();
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  });

  test("explicit retry after a confirmed failure, then a vanished pane", async ({ page, lab }) => {
    const x = await lab(await open(page));
    const control = await connect(page, x);
    await x.start();
    const send = x.host.sendMessage;
    x.host.sendMessage = async () => { throw new Error("Offline"); };
    await x.answer();
    await x.tick(5, 4000);
    x.host.sendMessage = send;
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    await button(page, "Retry delivery").click();
    await expect(button(page, "Retry delivery")).toHaveCount(0);
    expect(x.row().announcedAt).toBeTruthy();
    x.panes.pop();
    await button(page, "Open worker").click();
    await expect(board(page).getByRole("alert")).toBeVisible();
    expect(await writes(page)).toEqual([]);
    expect(control.commands.map(c => c.kind)).toEqual(["retry", "inspect"]);
    await x.tick();
    await refresh(page, x);
    await expect(button(page, "Open worker")).toBeDisabled();
    await expect(button(page, "Stop worker")).toBeDisabled();
  });

  test("narrow display holds an uncertain write for inspection", async ({ page, lab }, info) => {
    const x = await lab(await open(page));
    await connect(page, x);
    await x.start();
    await x.answer();
    x.host.nextState = "uncertain";
    await x.start(work(), "02-codex-review.md");
    await pane(page, "Gemini").getByRole("switch").click();
    await button(page, "Collapse sidebar").click();
    await toggle(page).click();
    await button(page, "Select 02-codex-review.md").click();
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(board(page)).toContainText("Delivery uncertain");
    await expect(button(page, "Retry delivery")).toHaveCount(0);
    await expect(button(page, "Stop worker")).toBeDisabled();
    await expect(button(page, "Open worker")).toBeEnabled();
    await expect.poll(() => board(page).evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath("uncertain-narrow.png"), animations: "disabled" });
    expect(x.to(x.panes[1].id)).toHaveLength(1);
  });

  test("an unsuccessful replacement offers the original conversation", async ({ page, lab }) => {
    const x = await lab(await open(page));
    await connect(page, x);
    await x.start();
    x.wait(20_000);
    const spawn = x.host.spawnWorker;
    x.host.spawnWorker = async () => { throw new Error("Offline"); };
    await x.start(work().replace("medium", "high"), "02-codex-review.md");
    x.host.spawnWorker = spawn;
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    await button(page, "Select 02-codex-review.md").click();
    await button(page, "Restore attempt").click();
    await expect(board(page)).toContainText("Previous attempt restored");
    expect(x.launches.at(-1).resumeSessionId).toBe(x.row("02-codex-review.md").previous.sessionId);
    expect(x.launches.at(-1).task).toBe("");
  });

  test("file diagnostics keep pause, focus and explicit stop available across reopening", async ({ page, lab }, info) => {
    const x = await lab(await open(page, ["Gemini", "Codex"], "daylight"));
    const control = await connect(page, x);
    const invalid = "02-claude-check.md";
    const other = "03-gemini-audit.md";
    const large = "PRIVATE_PAYLOAD".padEnd(1_048_577, "x");
    fs.writeFileSync(path.join(x.paths.dir, "brief.json"), JSON.stringify({
      objective: "Check elapsed time across midnight", limits: "Calendar calculations only",
      acceptance: "Overnight, daytime, earlier and equal timestamps", integrator: "coordinator",
    }));
    await x.start(work("protocol: 2\nobjective: Reproduce elapsed time\n"));
    x.task(invalid, large);
    x.reply(first, large);
    await x.tick(3);
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    await expect(board(page).getByRole("alert")).toHaveCount(0);
    await expect(board(page).getByRole("status")).toContainText("Reply exceeds 1 MiB");
    await expect(board(page)).not.toContainText("PRIVATE_PAYLOAD");
    await expect(button(page, "Pause dispatch")).toBeEnabled();
    await button(page, "Select " + invalid).click();
    await expect(board(page).getByRole("status")).toContainText("Task exceeds 1 MiB");
    await expect(board(page)).toContainText(invalid);
    await expect(button(page, "Stop worker")).toBeDisabled();
    await button(page, "Pause dispatch").focus();
    await page.keyboard.press("Enter");
    await expect(button(page, "Resume dispatch")).toBeFocused();
    await pane(page, "Gemini").getByRole("switch").click();
    await expect(board(page)).toHaveCount(0);
    x.task(other, work("protocol: 2\n"));
    await x.restore();
    await x.tick(4);
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    await expect(board(page)).toContainText("Dispatch paused");
    await expect(board(page)).toContainText("0/3 verified");
    expect(x.launches).toHaveLength(1);
    await button(page, "Select " + first).click();
    await expect(button(page, "Stop worker")).toBeEnabled();
    await expect(board(page).getByRole("status")).toContainText("Reply exceeds 1 MiB");
    await page.screenshot({ path: info.outputPath("oversized-paused.png"), animations: "disabled" });
    await button(page, "Stop worker").click();
    await expect(button(page, "Cancel")).toBeFocused();
    await button(page, "Confirm stop").click();
    await expect.poll(() => x.closed.length).toBe(1);
    await expect(button(page, "Resume dispatch")).toBeEnabled();
    await button(page, "Resume dispatch").click();
    await expect(button(page, "Pause dispatch")).toBeEnabled();
    await x.tick(3);
    expect(x.launches.map(l => l.binding.role)).toEqual(["codex-review", "gemini-audit"]);
    expect(control.commands.map(c => c.kind)).toEqual(["pause", "stop", "resume"]);
    expect(await writes(page)).toEqual([]);
    expect(fs.readFileSync(path.join(x.paths.repliesDir, first), "utf8")).toBe(large);
  });

  test("a failed replacement without a conversation offers a confirmed stop after reopening", async ({ page, lab }, info) => {
    const x = await lab(await open(page, ["Gemini"]));
    const control = await connect(page, x);
    const spawn = x.host.spawnWorker;
    x.host.spawnWorker = async (...args: Parameters<typeof spawn>) => {
      const worker = await spawn(...args);
      x.panes[1].providerSessionId = worker.providerSessionId = null;
      return worker;
    };
    await x.start(work("protocol: 2\n"));
    x.wait(20_000);
    x.host.spawnWorker = async () => { throw new Error("Rejected before launch"); };
    await x.start(work("protocol: 2\nfresh: true\n"), "02-codex-review.md");
    x.host.spawnWorker = spawn;
    await x.restore();
    await x.tick(3);
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    await expect(board(page)).toContainText("No saved conversation");
    await expect(button(page, "Restore attempt")).toHaveCount(0);
    const stop = button(page, "Stop failed attempt");
    await stop.click();
    await expect(button(page, "Cancel")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(stop).toBeFocused();
    expect(control.commands).toEqual([]);
    await stop.click();
    await expect(board(page)).toContainText("including queued tasks");
    await page.screenshot({ path: info.outputPath("failed-replacement.png"), animations: "disabled" });
    await button(page, "Confirm stop").click();
    await expect(board(page)).toContainText("Failed replacement stopped");
    expect(x.row("03-codex-review.md").state).toBe("stopped");
    expect(x.closed).toHaveLength(1);
    expect(control.commands.map(c => c.kind)).toEqual(["abandon"]);
    expect(await writes(page)).toEqual([]);
  });

  test("opens a question between tasks without typing or changing a completed result", async ({ page, lab }) => {
    const x = await lab(await open(page));
    const control = await connect(page, x);
    await x.start();
    await x.answer();
    x.panes[1].question = "trust";
    await x.tick();
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    await expect(board(page)).toContainText("1 question");
    const before = await writes(page);
    await expect(button(page, "Open question")).toBeEnabled({ timeout: 2000 });
    await button(page, "Open question").click();
    await expect(pane(page, "Codex")).toHaveClass(/activeTerminalPane/);
    expect(await writes(page)).toEqual(before);
    expect(control.commands.map(c => c.kind)).toEqual(["inspect"]);
    expect(x.row().state).toBe("replied");
    x.panes[1].question = null;
    await x.tick();
    await refresh(page, x);
    await expect(button(page, "Open question")).toHaveCount(0);
  });

  test("prioritises pending work, protects earlier receipts and guards stop against a second click", async ({ page, lab }) => {
    const x = await lab(await open(page));
    const control = await connect(page, x);
    await x.start();
    await x.answer();
    await x.start(work(), "02-codex-review.md");
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    const active = button(page, "Select 02-codex-review.md");
    await expect(active).toHaveAttribute("aria-pressed", "true", { timeout: 2000 });
    await button(page, "Select " + first).click();
    await expect(button(page, "Stop worker")).toBeDisabled();
    await active.click();
    await button(page, "Stop worker").dblclick();
    await expect(button(page, "Cancel")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(button(page, "Stop worker")).toBeFocused();
    await page.keyboard.press("Enter");
    await button(page, "Confirm stop").dispatchEvent("click", { detail: 2 });
    await expect(button(page, "Cancel")).toBeVisible();
    expect(control.commands).toEqual([]);
    await button(page, "Confirm stop").click();
    await expect.poll(() => x.closed.length).toBe(1);
    expect(control.commands.map(c => c.kind)).toEqual(["stop"]);
  });

  test("shows stop consequences and requires confirmation for this worker", async ({ page, lab }) => {
    const x = await lab(await open(page));
    const control = await connect(page, x);
    await x.start();
    await x.start(work(), "02-codex-review.md");
    await pane(page, "Gemini").getByRole("switch").click();
    await toggle(page).click();
    await button(page, "Stop worker").click();
    await expect(board(page)).toContainText("2 unfinished tasks");
    await button(page, "Cancel").click();
    expect(x.closed).toHaveLength(0);
    await button(page, "Stop worker").click();
    await button(page, "Confirm stop").click();
    await expect.poll(() => x.closed.length).toBe(1);
    await expect(board(page)).toContainText("worker stopped");
    expect(control.commands.map(c => c.kind)).toEqual(["stop"]);
  });
});

test("a mixed mailbox keeps the live task selected and v1 replies available on demand", async ({ page, lab }, info) => {
  const x = await lab(await open(page, ["Gemini", "Codex", "Claude"]));
  await x.start(work());
  await x.answer("Unconfirmed legacy reply.");
  const old = x.state();
  const row = old.tasks[first];
  for (const key of ["attempt", "publication", "taskDigest", "resultDigest", "receivedAt"]) delete row[key];
  for (let i = 2; i <= 14; i++) {
    const file = String(i).padStart(2, "0") + "-codex-review.md";
    // Historical follow-ups have no delivery acknowledgement after a real
    // restart. Their uncertain notices must not displace live assignments.
    old.tasks[file] = { ...row, handoffMessageId: "old-message-" + i };
    x.task(file, work());
    x.reply(file, "Unconfirmed legacy reply.");
  }
  x.engine.shutdown();
  fs.writeFileSync(x.paths.statePath, JSON.stringify(old));
  await x.restore();
  await x.tick(3);
  const current = "15-claude-check.md";
  fs.writeFileSync(path.join(x.paths.dir, "brief.json"), JSON.stringify({
    objective: "Check elapsed time across midnight", limits: "Calendar calculations only",
    acceptance: "Confirm the overnight duration", integrator: "coordinator",
  }));
  await x.start(work("protocol: 2\nobjective: Measure the overnight interval\n"), current);
  await x.answer(firstResult + "\n<!-- athena:complete " + current + " " + x.row(current).attempt + " -->", current);
  const control = await connect(page, x);
  await pane(page, "Gemini").getByRole("switch").click();
  await toggle(page).click();
  const history = board(page).getByText("Legacy v1 · 14 unverified", { exact: true });
  await expect(board(page)).toContainText("0/1 verified");
  await expect(button(page, "Select " + current)).toHaveAttribute("aria-pressed", "true");
  await expect(history).toBeVisible();
  await expect(button(page, "Select " + first)).toBeHidden();
  fs.writeFileSync(path.join(x.paths.dir, "reviews", current + ".json"), JSON.stringify({
    attempt: x.row(current).attempt, sha256: x.row(current).resultDigest,
    verdict: "accept", decision: "Use both calendar dates", verification: "Reran the overnight check and measured 45 minutes",
  }));
  await x.tick(3);
  await refresh(page, x);
  await expect(board(page)).toContainText("1/1 verified");
  await page.screenshot({ path: info.outputPath("legacy-v1.png"), animations: "disabled" });
  await history.focus();
  await page.keyboard.press("Enter");
  await expect(button(page, "Select " + first)).toBeVisible();
  await button(page, "Select 02-codex-review.md").click();
  await expect(board(page).locator(".boardDetail")).toContainText("uncertain");
  await button(page, "Select " + first).click();
  await expect(board(page).locator(".boardDetail")).toContainText("Legacy v1 · provisional reply");
  await expect(button(page, "Stop worker")).toBeDisabled();
  await expect(button(page, "Open worker")).toBeDisabled();
  expect(control.commands).toEqual([]);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await board(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await button(page, "Select " + current).click();
  await expect(board(page).locator(".boardDetail")).toContainText("Reran the overnight check");
});

test("a legacy-only mailbox opens its provisional replies without a disclosure click", async ({ page, lab }) => {
  const x = await lab(await open(page, ["Gemini", "Codex"]));
  await x.start(work());
  await x.answer("Unconfirmed legacy reply.");
  await connect(page, x);
  await pane(page, "Gemini").getByRole("switch").click();
  await toggle(page).click();
  await expect(board(page).locator(".boardLegacy")).toHaveJSProperty("open", true);
  await expect(button(page, "Select " + first)).toBeVisible();
  await expect(board(page)).not.toContainText("0/0 verified");
});
