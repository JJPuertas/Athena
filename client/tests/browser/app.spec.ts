import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

// The real App wiring around the projects screen and the sidebar (tests/browser/app-harness.tsx).
const catalog = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("context-workspace:projects") ?? "null"));
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Workspaces" });
const row = (page: Page, name: string) => sidebar(page).locator(".sidebarWorkspaceMain", { hasText: name });
const cards = (page: Page) => page.getByRole("list", { name: "Projects" }).getByRole("listitem");

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/tests/browser/app.html");
  await expect(sidebar(page)).toBeVisible();
});

test("the title bar shows the packaged version beside ATHENA even at minimum window width", async ({ page }) => {
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const brand = page.locator(".appTitleBar .titleBrand");
  await expect(brand.locator("strong")).toHaveText("ATHENA");
  await expect(brand.locator(".titleVersion")).toHaveText(`v${version}`);
  for (const width of [1280, 960]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(brand.locator(".titleVersion")).toBeVisible();
    const fits = await brand.evaluate((element) => {
      const name = element.querySelector("strong")!;
      const label = element.querySelector<HTMLElement>(".titleVersion")!;
      const nav = document.querySelector(".titleCenter")!.getBoundingClientRect();
      const bounds = label.getBoundingClientRect();
      return name.scrollWidth <= name.clientWidth && label.scrollWidth <= label.clientWidth
        && name.getBoundingClientRect().right <= bounds.left && bounds.right <= nav.left;
    });
    expect(fits).toBe(true);
  }
});

test("Athena opens on the projects screen, seeded from the workspaces that were open", async ({ page }) => {
  await expect(page.getByRole("heading", { name: "Projects", level: 2 })).toBeVisible();
  await expect(cards(page).locator(".projectCardName")).toHaveText(["athena-fork", "client-portal"]);
  await expect(cards(page).first()).toContainText("Opened earlier");
  // The last workspace is not activated on its own any more.
  await expect(page.getByRole("tab", { name: /Terminals/ })).toHaveCount(0);
  await expect(sidebar(page).locator("[aria-current=true]")).toHaveCount(0);
  await expect.poll(() => catalog(page)).toEqual([
    { workspace: expect.objectContaining({ nativePath: "/srv/work/athena-fork" }), lastOpenedAt: null },
    { workspace: expect.objectContaining({ nativePath: "/srv/work/client-portal" }), lastOpenedAt: null },
  ]);
  // Seeding happens once: the stored catalog wins after a restart.
  await page.reload();
  await expect(cards(page)).toHaveCount(2);
});

test("a card opens its Command Room; panes show in the sidebar; closing keeps the project", async ({ page }) => {
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await expect(page.getByRole("tab", { name: /Terminals/ })).toBeVisible();
  await expect(row(page, "client-portal")).toHaveAttribute("aria-current", "true");
  await expect.poll(async () => (await catalog(page))[0].workspace.nativePath).toBe("/srv/work/client-portal");
  expect(typeof (await catalog(page))[0].lastOpenedAt).toBe("string");

  await page.getByRole("button", { name: "New Shell" }).click();
  const panes = sidebar(page).getByRole("list", { name: "Panes in client-portal" });
  await expect(panes.getByRole("button")).toHaveCount(1);

  // The projects screen leaves the workspace running underneath.
  await sidebar(page).getByRole("button", { name: "Projects" }).click();
  await expect(cards(page).first()).toContainText("1 running");
  await panes.getByRole("button").click();
  await expect(page.getByRole("tab", { name: /Terminals/ })).toBeVisible();

  // Closing a workspace with a running pane asks first, then the project stays in the catalog.
  await sidebar(page).getByRole("button", { name: "Close client-portal" }).click();
  await page.getByRole("button", { name: "Stop and close" }).click();
  await expect(row(page, "client-portal")).toHaveCount(0);
  expect((await catalog(page)).map((entry: any) => entry.workspace.nativePath)).toContain("/srv/work/client-portal");
});

test("closing the last workspace lands on the projects screen; Remove forgets a project", async ({ page }) => {
  await sidebar(page).getByRole("button", { name: "Close athena-fork" }).click();
  await sidebar(page).getByRole("button", { name: "Close client-portal" }).click();
  await expect(sidebar(page)).toContainText("No workspace open");
  await expect(cards(page)).toHaveCount(2);
  await cards(page).filter({ hasText: "athena-fork" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from projects" }).click();
  await expect(cards(page)).toHaveCount(1);
  await expect.poll(async () => (await catalog(page)).length).toBe(1);
});

test("Add, the palette and renames all go through the catalog", async ({ page }) => {
  // The browser fallback's folder picker returns /preview/context-workspace.
  await sidebar(page).getByRole("button", { name: "Add", exact: true }).click();
  await expect(row(page, "context-workspace")).toHaveAttribute("aria-current", "true");
  await expect.poll(async () => (await catalog(page))[0].workspace.nativePath).toBe("/preview/context-workspace");

  await row(page, "context-workspace").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await page.getByRole("textbox").fill("Preview");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(row(page, "Preview")).toBeVisible();
  await expect.poll(async () => (await catalog(page))[0].workspace.displayPath).toBe("Preview");

  await page.keyboard.press("Control+Shift+P");
  await page.keyboard.type("Show projects");
  await page.keyboard.press("Enter");
  await expect(sidebar(page).getByRole("button", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  await expect(cards(page).first().locator(".projectCardName")).toHaveText("Preview");

  // Picking the same folder again keeps the name it was given.
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(row(page, "Preview")).toHaveAttribute("aria-current", "true");
});

test("closing the active workspace shows the projects screen; closing another one changes nothing", async ({ page }) => {
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await expect(row(page, "client-portal")).toHaveAttribute("aria-current", "true");
  await sidebar(page).getByRole("button", { name: "Close athena-fork" }).click();
  await expect(row(page, "athena-fork")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /Terminals/ })).toBeVisible();
  await expect(row(page, "client-portal")).toHaveAttribute("aria-current", "true");

  await sidebar(page).getByRole("button", { name: "Add", exact: true }).click();
  await expect(row(page, "context-workspace")).toHaveAttribute("aria-current", "true");
  // The active one goes: nothing is active, and no other workspace is switched to (it would come up without its panes).
  await sidebar(page).getByRole("button", { name: "Close context-workspace" }).click();
  await expect(page.getByRole("heading", { name: "Projects", level: 2 })).toBeVisible();
  await expect(sidebar(page).getByRole("button", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  await expect(sidebar(page).locator("[aria-current=true]")).toHaveCount(0);
  await expect(row(page, "client-portal")).toHaveCount(1);
  await expect(page.getByRole("tab", { name: /Terminals/ })).toHaveCount(0);
});

test("an agent closing a workspace over the API: the active one leads to the projects screen", async ({ page }) => {
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await page.evaluate(() => (window as any).appTest.closeWorkspace("/srv/work/athena-fork"));
  await expect(row(page, "athena-fork")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /Terminals/ })).toBeVisible();
  await expect(row(page, "client-portal")).toHaveAttribute("aria-current", "true");

  await page.getByRole("button", { name: "Projects" }).click();
  await page.getByRole("button", { name: "Open athena-fork" }).click();
  await expect(row(page, "athena-fork")).toHaveAttribute("aria-current", "true");
  await page.evaluate(() => (window as any).appTest.closeWorkspace("/srv/work/athena-fork"));
  await expect(page.getByRole("heading", { name: "Projects", level: 2 })).toBeVisible();
  await expect(sidebar(page).locator("[aria-current=true]")).toHaveCount(0);
  await expect(row(page, "client-portal")).toHaveCount(1);
});

test("pane headings show the first task and the last finished turn without changing terminal controls", async ({ page }) => {
  await launchPanes(page, ["Codex"]);
  const id = await paneId(page, "Codex Builder");
  const chrome = page.locator(".terminalChrome");
  const title = chrome.locator(".paneTitle");
  const meta = chrome.locator(".paneMeta");
  const controls = await chrome.locator("button").count();
  const update = (header: object) => page.evaluate(({ id, header }) => {
    (window as any).appTest.emitSession(id, { header, providerSessionId: "native-id", sessionLabel: "native-id" });
  }, { id, header });
  await expect(meta).toHaveText("New");
  const task = "Actualizar la barra de ATHENA";
  await update({ title: task });
  await expect(title).toHaveText(task);
  await expect(meta).toHaveText("New");
  const time = await page.evaluate(() => new Date(2026, 11, 5, 9, 7).getTime());
  await update({ title: task, completedAt: time });
  await expect(meta).toHaveText("09:07 · 05/12/2026");
  await update({ title: task, completedAt: time + 60_000 });
  await expect(meta).toHaveText("09:08 · 05/12/2026");
  await expect(title).toHaveAttribute("title", task);
  await expect(chrome.locator("button")).toHaveCount(controls);
  await expect(chrome.getByRole("button", { name: "Rename " + task })).toBeVisible();
  await expect(chrome.locator(".paneStatusDot")).toBeVisible();
  await expect(chrome.getByText("native-id")).toHaveCount(0);
  await expect(meta).toBeVisible();
  for (const width of [650, 380]) {
    await chrome.evaluate((el, width) => { el.style.width = width + "px"; }, width);
    await expect(meta).toBeVisible();
    expect(await meta.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await chrome.evaluate(el => el.querySelector(".paneActions")!.getBoundingClientRect().right <= el.getBoundingClientRect().right)).toBe(true);
  }
  await chrome.getByRole("button", { name: "Rename " + task }).click();
  const field = page.getByRole("dialog").getByRole("textbox");
  await expect(field).toHaveValue(task);
  await field.fill("Proyecto privado");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(title).toHaveText("Proyecto privado");
  await expect(meta).toHaveText("09:08 · 05/12/2026");
});

test("the existing status light changes on work, coordinator toggles, worker turns and disconnect", async ({ page }) => {
  await launchPanes(page, ["Codex"]);
  const id = await paneId(page, "Codex Builder");
  const dot = page.locator(".terminalChrome .paneStatusDot");
  const change = (patch: object) => page.evaluate(({ id, patch }) => (window as any).appTest.emitSession(id, patch), { id, patch });
  const check = async (label: string, rgb: string) => {
    await expect(dot).toHaveCount(1);
    await expect(dot).toHaveAccessibleName(label);
    await expect(dot).toHaveAttribute("title", label);
    await expect(dot).toHaveCSS("background-color", rgb);
    await expect(dot).toHaveCSS("width", "7px");
    await expect(dot).toHaveCSS("height", "7px");
  };
  const green = () => check("Available", "rgb(34, 197, 94)");
  const yellow = () => check("Waiting for a task", "rgb(250, 204, 21)");
  const red = () => check("Working", "rgb(239, 68, 68)");
  await green();
  await change({ working: true });
  await red();
  await orchestratorSwitch(page, "Codex Builder").click();
  await expect(orchestratorSwitch(page, "Codex Builder")).toHaveAttribute("aria-checked", "true");
  await red();
  await change({ working: false });
  await yellow();
  await orchestratorSwitch(page, "Codex Builder").click();
  await green();
  await change({ orchestratorWorker: true });
  await yellow();
  await change({ working: true });
  await red();
  await change({ working: false });
  await yellow();
  await change({ status: "failed", error: "offline", working: true });
  await check("Failed: offline", "rgb(148, 163, 184)");
  await change({ status: "exited", exitCode: 0 });
  await check("Exited with code 0", "rgb(148, 163, 184)");
});

// Orchestrator mode, over the simulated main process of the harness (appTest.orchestrator).
const paneNamed = (page: Page, title: string) => page.locator(`[data-pane-id][aria-label="${title} terminal pane"]`);
const orchestratorSwitch = (page: Page, title: string) => paneNamed(page, title).getByRole("switch");
const orchestratorCalls = (page: Page) => page.evaluate(() => (window as any).appTest.orchestrator.calls as Array<{ id: string; enabled: boolean }>);
const paneId = (page: Page, title: string) => paneNamed(page, title).getAttribute("data-pane-id");

// Opens client-portal and launches one pane per label from the New menu ("Shell" uses New Shell).
async function launchPanes(page: Page, labels: string[]) {
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await launchMorePanes(page, labels);
}

async function launchMorePanes(page: Page, labels: string[]) {
  for (const label of labels) {
    const count = await page.locator("[data-pane-id]").count();
    if (label === "Shell") await page.getByRole("button", { name: "New Shell" }).click();
    else {
      await page.getByRole("button", { name: "New", exact: true }).click();
      await page.getByRole("menuitem", { name: new RegExp(`^${label}`) }).click();
    }
    await expect(page.locator("[data-pane-id]")).toHaveCount(count + 1);
  }
}

async function expectOrchestratorLook(page: Page, title: string, on: boolean) {
  const pane = paneNamed(page, title);
  await expect(orchestratorSwitch(page, title)).toHaveAttribute("aria-checked", String(on));
  if (on) await expect(pane).toHaveClass(/\borchestratorPane\b/);
  else await expect(pane).not.toHaveClass(/\borchestratorPane\b/);
  await expect(pane.getByRole("img", { name: "Orchestrator mode" })).toHaveCount(on ? 1 : 0);
}

test("the Orchestrator switch: on Claude, Codex and Gemini panes only, right after the mic in the title bar, hover text «Modo Orquestador»", async ({ page }) => {
  await launchPanes(page, ["Claude Code", "Codex", "Gemini", "Shell", "OpenCode", "Grok", "Hermes"]);
  for (const title of ["Claude Builder", "Codex Builder", "Gemini Builder"]) {
    const toggle = orchestratorSwitch(page, title);
    await expect(toggle).toHaveCount(1);
    await expect(toggle).toHaveAttribute("title", "Modo Orquestador");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(toggle).toBeEnabled();
    // The dictation mic comes first, then the switch; the four buttons keep their order after it.
    const actions = paneNamed(page, title).locator(".paneActions > *");
    await expect(actions).toHaveCount(6);
    await expect(actions.nth(0)).toHaveAttribute("aria-label", `Dictation (${title})`);
    await expect(actions.nth(1)).toHaveAttribute("role", "switch");
    for (const [index, name] of ["Rename", "Minimize", "Maximize", "Close"].entries()) {
      await expect(actions.nth(index + 2)).toHaveAttribute("aria-label", `${name} ${title}`);
    }
  }
  for (const title of ["Shell", "OpenCode Builder", "Grok Builder", "Hermes"]) {
    await expect(paneNamed(page, title).getByRole("button", { name: `Rename ${title}` })).toBeVisible();
    await expect(orchestratorSwitch(page, title)).toHaveCount(0);
    await expect(paneNamed(page, title).locator(".paneActions > *")).toHaveCount(4);
  }
  // The switch fits the row: an agent pane's title bar is as tall as a shell's.
  const agentBar = await paneNamed(page, "Claude Builder").locator(".terminalChrome").boundingBox();
  const shellBar = await paneNamed(page, "Shell").locator(".terminalChrome").boundingBox();
  expect(agentBar!.height).toBe(shellBar!.height);
  const toggleBox = await orchestratorSwitch(page, "Claude Builder").boundingBox();
  const renameBox = await paneNamed(page, "Claude Builder").getByRole("button", { name: "Rename Claude Builder" }).boundingBox();
  expect(toggleBox!.height).toBeLessThanOrEqual(renameBox!.height);
});

test("clicking the switch asks the main process with the pane id, then the pane wears the Orchestrator look", async ({ page }) => {
  await launchPanes(page, ["Claude Code", "Codex"]);
  const id = await paneId(page, "Codex Builder");
  await orchestratorSwitch(page, "Codex Builder").click();
  await expectOrchestratorLook(page, "Codex Builder", true);
  await expectOrchestratorLook(page, "Claude Builder", false);
  expect(await orchestratorCalls(page)).toEqual([{ id, enabled: true }]);
  // The frame takes the theme's Orchestrator color (once its transition ends).
  await expect.poll(() => paneNamed(page, "Codex Builder").evaluate((pane) => {
    const probe = document.createElement("i");
    probe.style.color = "var(--orchestrator-line)";
    pane.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(pane).borderTopColor === expected;
  })).toBe(true);
  // Collapsed to its title bar and maximized, the pane still shows it.
  await page.getByRole("button", { name: "Minimize Codex Builder" }).click();
  await expect(paneNamed(page, "Codex Builder")).toHaveClass(/\bcollapsed\b/);
  await expectOrchestratorLook(page, "Codex Builder", true);
  await page.getByRole("button", { name: "Maximize Codex Builder" }).click();
  await expect(paneNamed(page, "Codex Builder")).toHaveClass(/\bmaximized\b/);
  await expectOrchestratorLook(page, "Codex Builder", true);

  await orchestratorSwitch(page, "Codex Builder").click();
  await expectOrchestratorLook(page, "Codex Builder", false);
  expect(await orchestratorCalls(page)).toEqual([{ id, enabled: true }, { id, enabled: false }]);
});

test("a session event with orchestrator on turns the switch on without a click", async ({ page }) => {
  await launchPanes(page, ["Gemini"]);
  const id = await paneId(page, "Gemini Builder");
  await page.evaluate((paneId) => (window as any).appTest.emitSession(paneId, { orchestrator: true }), id);
  await expectOrchestratorLook(page, "Gemini Builder", true);
  await page.evaluate((paneId) => (window as any).appTest.emitSession(paneId, { orchestrator: false }), id);
  await expectOrchestratorLook(page, "Gemini Builder", false);
  expect(await orchestratorCalls(page)).toEqual([]);
});

test("the switch works from the keyboard and shows a focus ring", async ({ page }) => {
  await launchPanes(page, ["Claude Code"]);
  const id = await paneId(page, "Claude Builder");
  const toggle = orchestratorSwitch(page, "Claude Builder");
  await page.getByRole("button", { name: "Rename Claude Builder" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toBeFocused();
  const outline = await toggle.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
  expect(outline.style).toBe("solid");
  expect(outline.width).toBeGreaterThanOrEqual(2);
  await page.keyboard.press("Space");
  await expectOrchestratorLook(page, "Claude Builder", true);
  await page.keyboard.press("Enter");
  await expectOrchestratorLook(page, "Claude Builder", false);
  expect(await orchestratorCalls(page)).toEqual([{ id, enabled: true }, { id, enabled: false }]);
});

test("a rejected request leaves the switch off and shows why", async ({ page }) => {
  await launchPanes(page, ["Codex"]);
  await page.evaluate(() => { (window as any).appTest.orchestrator.failWith = "The agent is still starting"; });
  await orchestratorSwitch(page, "Codex Builder").click();
  await expect(page.locator(".toast")).toHaveText("Could not turn on Orchestrator mode for Codex Builder: The agent is still starting");
  await expectOrchestratorLook(page, "Codex Builder", false);
  await expect(orchestratorSwitch(page, "Codex Builder")).toBeEnabled();
});

test("the switch waits for an answer, and a pane that is not running cannot change mode", async ({ page }) => {
  await launchPanes(page, ["Claude Code"]);
  const toggle = orchestratorSwitch(page, "Claude Builder");
  await page.evaluate(() => { (window as any).appTest.orchestrator.hold = true; });
  // A double-click while the request is out sends one request and does not maximize the pane.
  await toggle.dblclick();
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(paneNamed(page, "Claude Builder")).not.toHaveClass(/\bmaximized\b/);
  expect(await orchestratorCalls(page)).toHaveLength(1);
  await page.evaluate(() => {
    const { orchestrator } = (window as any).appTest;
    orchestrator.hold = false;
    orchestrator.release();
  });
  await expectOrchestratorLook(page, "Claude Builder", true);
  await expect(toggle).toBeEnabled();

  // Pressing on the switch and moving away does not drag the pane.
  await launchMorePanes(page, ["Codex"]);
  const before = await page.locator("[data-pane-id]").evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")));
  const box = await toggle.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + 400, box!.y + 40, { steps: 8 });
  await expect(page.locator(".slotPane.dragging")).toHaveCount(0);
  await page.mouse.up();
  expect(await page.locator("[data-pane-id]").evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")))).toEqual(before);
  expect(await orchestratorCalls(page)).toHaveLength(1);

  const id = await paneId(page, "Claude Builder");
  await page.evaluate((paneId) => (window as any).appTest.emitSession(paneId, { status: "exited", exitCode: 0 }), id);
  await expect(toggle).toBeDisabled();
});

test("the sidebar marks a pane in Orchestrator mode", async ({ page }) => {
  await launchPanes(page, ["Claude Code", "Gemini"]);
  const panes = sidebar(page).getByRole("list", { name: "Panes in client-portal" });
  await expect(panes.getByRole("button")).toHaveCount(2);
  await expect(panes.locator(".orchestratorMark")).toHaveCount(0);
  await orchestratorSwitch(page, "Gemini Builder").click();
  const row = panes.getByRole("button", { name: "Gemini Builder (Orchestrator mode)" });
  await expect(row).toBeVisible();
  await expect(row.locator(".orchestratorMark")).toBeVisible();
  await expect(panes.getByRole("button", { name: "Claude Builder", exact: true })).toBeVisible();
  await expect(panes.locator(".orchestratorMark")).toHaveCount(1);
});

// Screenshots to look at, not compared (reports/ is not committed): one pane in Orchestrator mode among normal
// ones while another pane is the active one, then that pane collapsed to its title bar and maximized.
for (const theme of ["classic", "daylight"]) {
  test(`screenshots: an Orchestrator pane among others in ${theme}`, async ({ page }) => {
    const shots = "../reports/orchestrator-browser";
    await page.evaluate((value) => localStorage.setItem("context-workspace:uiTheme", value), theme);
    await page.reload();
    await launchPanes(page, ["Claude Code", "Codex", "Gemini", "Shell"]);
    await orchestratorSwitch(page, "Codex Builder").click();
    await expectOrchestratorLook(page, "Codex Builder", true);
    await paneNamed(page, "Claude Builder").locator(".paneTitle").click();
    await expect(paneNamed(page, "Claude Builder")).toHaveClass(/\bactiveTerminalPane\b/);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${shots}/grid-${theme}.png`, animations: "disabled" });
    await page.getByRole("button", { name: "Minimize Codex Builder" }).click();
    await page.mouse.move(640, 790);
    await page.screenshot({ path: `${shots}/collapsed-${theme}.png`, animations: "disabled" });
    await page.getByRole("button", { name: "Maximize Codex Builder" }).click();
    await expect(paneNamed(page, "Codex Builder")).toHaveClass(/\bmaximized\b/);
    await page.mouse.move(640, 790);
    await page.screenshot({ path: `${shots}/maximized-${theme}.png`, animations: "disabled" });
  });
}

test("the sidebar folds to a narrow rail and back, and stays as it was left", async ({ page }) => {
  const width = async () => (await sidebar(page).boundingBox())!.width;
  const wide = await width();
  await sidebar(page).getByRole("button", { name: "Collapse sidebar" }).click();
  expect(await width()).toBeLessThan(60);
  // Names give way to initials; every workspace is still one click away, by name.
  await expect(sidebar(page).locator(".sidebarWorkspaceName").first()).toBeHidden();
  await expect(sidebar(page).getByRole("button", { name: "Add" })).toBeHidden();
  await sidebar(page).getByRole("button", { name: "client-portal", exact: true }).click();
  await expect(page.getByRole("tab", { name: /Terminals/ })).toBeVisible();
  await expect(sidebar(page).locator(".sidebarWorkspace.active .sidebarWorkspaceInitial")).toHaveText("C");
  await sidebar(page).getByRole("button", { name: "Projects" }).click();
  await expect(cards(page)).toHaveCount(2);

  await page.reload();
  await expect(sidebar(page)).toBeVisible();
  expect(await width()).toBeLessThan(60);
  await sidebar(page).getByRole("button", { name: "Expand sidebar" }).click();
  expect(await width()).toBe(wide);
  await expect(row(page, "client-portal")).toBeVisible();
  await page.reload();
  await expect(sidebar(page).getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
});

// Saved panes in the simulated main process (app-harness's `restore`).
const portal = "/srv/work/client-portal";
const savedAgents = [
  { id: "saved-codex", kind: "codex", title: "Codex Builder", workspace: portal },
  { id: "saved-claude", kind: "claude", title: "Claude Resume", workspace: portal },
];
const forkAgent = { id: "saved-gemini", kind: "gemini", title: "Gemini Builder", workspace: "/srv/work/athena-fork" };
const savedShell = { id: "saved-shell", kind: "shell", title: "Shell", workspace: portal };
const restoreState = (page: Page) => page.evaluate(() => {
  const { restore, paneIds } = (window as any).appTest;
  return { saved: restore.saved.map((pane: any) => pane.id), calls: restore.calls.length, forgotten: restore.forgotten, panes: paneIds().length };
});
const startupPrompt = (page: Page, count: number) => page.getByRole("dialog", {
  name: `Restore ${count} agent${count === 1 ? "" : "s"}?`, exact: true,
});
async function restartWithSavedPanes(page: Page, saved: typeof savedAgents, paused = false) {
  await page.evaluate(setup => sessionStorage.setItem("appTest:restoreSetup", JSON.stringify(setup)), { saved, paused });
  await page.reload();
}

for (const paused of [false, true]) {
  test(`startup restore opens only project agents from the last close and stays on Projects${paused ? " after a pause" : ""}`, async ({ page }) => {
    const outside = { ...forkAgent, id: "uncatalogued", workspace: "/srv/work/old" };
    const older = { ...forkAgent, id: "older-pane", title: "Older agent", atLastClose: false };
    const saved = [forkAgent, ...savedAgents, savedShell, outside, older];
    await restartWithSavedPanes(page, saved, paused);
    const prompt = startupPrompt(page, 3);
    await expect(prompt).toContainText("2 projects");
    expect(await restoreState(page)).toEqual({ saved: saved.map(pane => pane.id), calls: 0, forgotten: [], panes: 0 });
    await prompt.getByRole("button", { name: "Restore all", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Projects", level: 2 })).toBeVisible();
    await expect(sidebar(page).locator("[aria-current=true]")).toHaveCount(0);
    await expect(sidebar(page).getByRole("list", { name: "Panes in client-portal" }).getByRole("button")).toHaveCount(2);
    await expect(sidebar(page).getByRole("list", { name: "Panes in athena-fork" }).getByRole("button")).toHaveCount(1);
    expect(await restoreState(page)).toEqual({ saved: [savedShell.id, outside.id, older.id], calls: 2, forgotten: [], panes: 3 });
    expect(await page.evaluate(() => (window as any).appTest.restore.paused)).toBe(false);
    // Selecting the workspace later adds just its shell, keeping the same agents.
    await page.getByRole("button", { name: "Open client-portal" }).click();
    await expect(paneNamed(page, "Shell")).toBeVisible();
    await expect(page.locator("[data-pane-id]")).toHaveCount(3);
    expect(await restoreState(page)).toMatchObject({ saved: [outside.id, older.id], forgotten: [], panes: 4 });
  });
}

for (const choice of ["Not now", "Escape"]) {
  test(`startup restore keeps the saved agent for manual opening after ${choice}`, async ({ page }) => {
    await restartWithSavedPanes(page, [forkAgent]);
    const prompt = startupPrompt(page, 1);
    await expect(prompt).toBeVisible();
    if (choice === "Escape") await page.keyboard.press("Escape");
    else await prompt.getByRole("button", { name: choice }).click();
    await expect(prompt).toHaveCount(0);
    expect(await restoreState(page)).toEqual({ saved: [forkAgent.id], calls: 0, forgotten: [], panes: 0 });
    await page.getByRole("button", { name: "Open athena-fork" }).click();
    await expect(paneNamed(page, forkAgent.title)).toBeVisible();
    expect(await restoreState(page)).toEqual({ saved: [], calls: 1, forgotten: [], panes: 1 });
  });
}

test("startup restore keeps an unavailable project's agent and continues with the next project", async ({ page }) => {
  await restartWithSavedPanes(page, [forkAgent, ...savedAgents]);
  await page.evaluate(folder => { (window as any).appTest.restore.missingFolders = [folder]; }, forkAgent.workspace);
  await startupPrompt(page, 3).getByRole("button", { name: "Restore all", exact: true }).click();
  const result = page.getByRole("dialog");
  await expect(result).toContainText("still saved");
  expect(await restoreState(page)).toEqual({ saved: [forkAgent.id], calls: 2, forgotten: [], panes: 2 });
  await result.getByRole("button", { name: "Done" }).click();
  await expect(result).toHaveCount(0);
  await page.evaluate(() => { (window as any).appTest.restore.missingFolders = []; });
  await page.getByRole("button", { name: "Open athena-fork" }).click();
  await expect(paneNamed(page, forkAgent.title)).toBeVisible();
  expect(await restoreState(page)).toMatchObject({ saved: [], forgotten: [], panes: 3 });
});

test("startup restore skips the question when only a shell is saved", async ({ page }) => {
  await restartWithSavedPanes(page, [savedShell]);
  await expect(cards(page)).toHaveCount(2);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await expect(paneNamed(page, "Shell")).toBeVisible();
});

test("startup restore retries temporarily deferred launches without duplicating a project", async ({ page }) => {
  await restartWithSavedPanes(page, [forkAgent]);
  await page.evaluate(pane => {
    (window as any).appTest.restore.failNext = [{ ...pane, problem: "launch-deferred", detail: "memory" }];
  }, forkAgent);
  await startupPrompt(page, 1).getByRole("button", { name: "Restore all" }).click();
  await expect(page.getByRole("dialog")).toContainText("Waiting for memory");
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 8000 });
  expect(await restoreState(page)).toEqual({ saved: [], calls: 2, forgotten: [], panes: 1 });
});

test("stopping an ongoing restore keeps unstarted agents saved", async ({ page }) => {
  await restartWithSavedPanes(page, [forkAgent, ...savedAgents]);
  await page.evaluate(() => { (window as any).appTest.restore.busyResponses = 4; });
  await startupPrompt(page, 3).getByRole("button", { name: "Restore all" }).click();
  await page.getByRole("button", { name: "Stop after this project" }).click();
  await expect(page.getByRole("dialog")).toContainText("3 agents are still saved");
  expect(await restoreState(page)).toMatchObject({ forgotten: [], panes: 0 });
});

test("resuming a paused restore retries only the active project and keeps the other project's agents", async ({ page }) => {
  const saved = [...savedAgents, forkAgent];
  await restartWithSavedPanes(page, saved, true);
  await startupPrompt(page, 3).getByRole("button", { name: "Not now" }).click();
  expect(await page.evaluate(() => (window as any).appTest.restore.paused)).toBe(true);
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await expect(row(page, "client-portal")).toHaveAttribute("aria-current", "true");
  const rooms = page.getByRole("navigation", { name: "Rooms" });
  await rooms.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Workspace" }).click();
  const resume = page.getByRole("button", { name: "Resume restore" });
  await expect(resume).toBeVisible();
  expect(await restoreState(page)).toMatchObject({ saved: saved.map(pane => pane.id), forgotten: [], panes: 0 });

  await resume.click();
  await expect(resume).toHaveCount(0);
  await expect.poll(() => restoreState(page)).toMatchObject({ saved: ["saved-gemini"], forgotten: [], panes: 2 });
  await rooms.getByRole("button", { name: "Command Room" }).click();
  const originalIds = await Promise.all(savedAgents.map(pane => paneId(page, pane.title)));
  await row(page, "athena-fork").click();
  await expect(paneNamed(page, "Gemini Builder")).toBeVisible();
  await row(page, "client-portal").click();
  for (const [index, pane] of savedAgents.entries()) {
    await expect(paneNamed(page, pane.title)).toHaveAttribute("data-pane-id", originalIds[index]!);
  }
  expect(await restoreState(page)).toMatchObject({ saved: [], forgotten: [], panes: 3 });
});

test("a busy restore retries the selected project without duplicating its panes", async ({ page }) => {
  await page.evaluate(saved => {
    Object.assign((window as any).appTest.restore, { saved, busyResponses: 2 });
  }, savedAgents);
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await expect.poll(() => restoreState(page), { timeout: 4500 })
    .toMatchObject({ calls: 3, saved: [], panes: 2, forgotten: [] });
});

test("closing the tab cancels its pending busy restore", async ({ page }) => {
  await page.evaluate(saved => {
    Object.assign((window as any).appTest.restore, { saved, busyResponses: 10 });
  }, savedAgents);
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await expect.poll(async () => (await restoreState(page)).calls).toBeGreaterThan(0);
  await sidebar(page).getByRole("button", { name: "Close client-portal" }).click();
  await expect(row(page, "client-portal")).toHaveCount(0);
  const closed = await restoreState(page);
  await page.waitForTimeout(1000);
  expect(await restoreState(page)).toEqual(closed);
  expect(closed.saved).toEqual(["saved-codex", "saved-claude"]);
});

async function unplugPortal(page: Page) {
  await page.evaluate(([folder, saved]) => {
    const { restore } = (window as any).appTest;
    restore.missingFolders = [folder];
    restore.saved = saved;
  }, [portal, savedAgents] as const);
}

test("a project whose drive is unplugged: the dialog keeps its agents and they come back once the folder is there", async ({ page }) => {
  await unplugPortal(page);
  await page.getByRole("button", { name: "Open client-portal" }).click();
  const dialog = page.getByRole("alertdialog", { name: "client-portal isn't available" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Athena can't reach /srv/work/client-portal.");
  await expect(dialog.getByRole("list", { name: "Saved agents" }).getByRole("listitem")).toHaveText([
    /Codex Builder\s*Waiting for the folder/,
    /Claude Resume\s*Waiting for the folder/,
  ]);
  await expect(dialog.getByRole("status")).toHaveText("Looking for the folder every few seconds…");
  await expect(dialog.getByRole("button", { name: "Retry" })).toBeFocused();

  // Cancel keeps them saved, and nothing was launched.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await restoreState(page)).toMatchObject({ saved: ["saved-codex", "saved-claude"], forgotten: [], panes: 0 });

  // Opening the project again asks again. Plugging the drive in brings the agents back without a click.
  await row(page, "client-portal").click();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => { (window as any).appTest.restore.missingFolders = []; });
  await expect(dialog).toHaveCount(0, { timeout: 10_000 });
  await expect(sidebar(page).getByRole("list", { name: "Panes in client-portal" }).getByRole("button")).toHaveCount(2);
  expect(await restoreState(page)).toMatchObject({ saved: [], panes: 2 });
});

test("Retry checks again at once; Escape keeps the agents; Forget drops them", async ({ page }) => {
  await unplugPortal(page);
  await page.getByRole("button", { name: "Open client-portal" }).click();
  const dialog = page.getByRole("alertdialog", { name: "client-portal isn't available" });
  await expect(dialog).toBeVisible();

  const before = (await restoreState(page)).calls;
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect.poll(async () => (await restoreState(page)).calls).toBeGreaterThan(before);
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect((await restoreState(page)).saved).toEqual(["saved-codex", "saved-claude"]);
  // Dismissed: the folder is no longer looked for.
  const afterCancel = (await restoreState(page)).calls;
  await page.waitForTimeout(3_500);
  expect((await restoreState(page)).calls).toBe(afterCancel);

  await row(page, "client-portal").click();
  await dialog.getByRole("button", { name: "Forget" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await restoreState(page)).toMatchObject({ saved: [], forgotten: ["saved-codex", "saved-claude"], panes: 0 });
});

// Screenshots to look at, not compared (reports/ is not committed): the restore dialog of a project whose drive is
// unplugged, and of agents that could not start.
for (const theme of ["classic", "daylight"]) {
  test(`screenshots: the restore dialog in ${theme}`, async ({ page }) => {
    const shots = "../reports/restore-browser";
    await page.evaluate((value) => localStorage.setItem("context-workspace:uiTheme", value), theme);
    await page.reload();
    await unplugPortal(page);
    await page.getByRole("button", { name: "Open client-portal" }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${shots}/unplugged-${theme}.png`, animations: "disabled" });
    await page.keyboard.press("Escape");

    // The same dialog when the folder is there but the agents did not start.
    await page.evaluate(() => {
      const { restore } = (window as any).appTest;
      restore.missingFolders = [];
      restore.failNext = [
        { id: "saved-codex", kind: "codex", title: "Codex Builder", workspace: "/srv/work/client-portal", problem: "session-missing", detail: null },
        { id: "saved-claude", kind: "claude", title: "Claude Resume", workspace: "/srv/work/client-portal", problem: "launch-failed", detail: "Workspace does not exist: /srv/work/client-portal" },
      ];
    });
    await row(page, "client-portal").click();
    await expect(page.getByRole("alertdialog", { name: "2 agents in client-portal didn't come back" })).toBeVisible();
    await page.screenshot({ path: `${shots}/not-started-${theme}.png`, animations: "disabled" });
  });
}
