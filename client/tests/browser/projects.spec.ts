import { test, expect, type Page } from "@playwright/test";

// The projects screen and the workspace sidebar, in tests/browser/projects-harness.tsx.
const SHOTS = "../reports/projects-browser";
const NORTHWIND = "northwind-quarterly-reporting-dashboard-v2";

async function open(page: Page, query: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/tests/browser/projects.html?${query}`);
  await expect(page.getByRole("navigation", { name: "Workspaces" })).toBeVisible();
}

const calls = (page: Page) => page.evaluate(() => (window as any).projectsTest.calls as Array<Record<string, unknown>>);
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Workspaces" });
const openWorkspaces = (page: Page) => sidebar(page).getByRole("list", { name: "Open workspaces" });
const row = (page: Page, name: string) => openWorkspaces(page).locator(".sidebarWorkspaceMain", { hasText: name });

test("the projects screen lists every project, most recently opened first", async ({ page }) => {
  await open(page, "scenario=three");
  await expect(sidebar(page).getByRole("button", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  const cards = page.getByRole("list", { name: "Projects" }).getByRole("listitem");
  await expect(cards).toHaveCount(3);
  await expect(cards.locator(".projectCardName")).toHaveText(["athena-fork", NORTHWIND, "data-pipeline"]);
  await expect(cards.nth(0)).toContainText("Opened 3 min ago");
  await expect(cards.nth(0)).toContainText("3 running");
  await expect(cards.nth(1)).toContainText("Opened yesterday");
  await expect(cards.nth(1)).toContainText("Needs input 2");
  await expect(cards.nth(2)).toContainText("Opened 2 weeks ago");
  // While the projects screen shows, no workspace row is the current one.
  await expect(openWorkspaces(page).locator("[aria-current]")).toHaveCount(0);
});

test("a click on a card opens that project in the Command Room", async ({ page }) => {
  await open(page, "scenario=three");
  await page.getByRole("button", { name: "Open data-pipeline" }).click();
  expect(await calls(page)).toContainEqual({ type: "open", key: "/home/dev/src/data-pipeline" });
  await expect(page.getByRole("list", { name: "Projects" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /Terminals/ })).toBeVisible();
  await expect(row(page, "data-pipeline")).toHaveAttribute("aria-current", "true");
  await expect(sidebar(page).getByRole("button", { name: "Projects" })).not.toHaveAttribute("aria-current", "page");
});

test("the sidebar switches workspaces and goes back to the projects screen", async ({ page }) => {
  await open(page, "scenario=three&view=command");
  await expect(row(page, "athena-fork")).toHaveAttribute("aria-current", "true");
  await row(page, "northwind").click();
  expect(await calls(page)).toContainEqual({ type: "select", key: expect.stringContaining("northwind") });
  await expect(row(page, "northwind")).toHaveAttribute("aria-current", "true");
  await expect(row(page, "athena-fork")).not.toHaveAttribute("aria-current", "true");
  await sidebar(page).getByRole("button", { name: "Projects" }).click();
  await expect(page.getByRole("list", { name: "Projects" })).toBeVisible();
  await expect(sidebar(page).getByRole("button", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  // The workspace stays open underneath: one click on its row brings it back.
  await row(page, "northwind").click();
  await expect(page.getByRole("tab", { name: /Terminals/ })).toBeVisible();
});

test("a pane in the sidebar opens its workspace with that pane in view", async ({ page }) => {
  await open(page, "scenario=three&view=command");
  const panes = openWorkspaces(page).getByRole("list", { name: `Panes in ${NORTHWIND}` });
  await expect(panes.getByRole("button")).toHaveCount(2);
  // The pane that raised the badge says so.
  await expect(panes.getByRole("button", { name: /\(needs input\)$/ })).toHaveCount(1);
  await panes.getByRole("button", { name: "Gemini 1" }).click();
  const log = await calls(page);
  const id = log.find((call) => call.type === "selectSession")?.id;
  expect(id).toBeTruthy();
  await expect.poll(async () => (await calls(page)).find((call) => call.type === "revealed")).toEqual({ type: "revealed", id, workspace: NORTHWIND });
  await expect(row(page, "northwind")).toHaveAttribute("aria-current", "true");
  await expect(page.locator(`[data-pane-id="${id}"]`)).toBeVisible();
});

test("closing a workspace: its button, a middle click and the menu; the project stays", async ({ page }) => {
  await open(page, "scenario=three&view=command");
  await openWorkspaces(page).getByRole("button", { name: `Close ${NORTHWIND}` }).click();
  await expect(row(page, "northwind")).toHaveCount(0);
  await row(page, "athena-fork").click({ button: "middle" });
  await expect(row(page, "athena-fork")).toHaveCount(0);
  expect((await calls(page)).filter((call) => call.type === "close").map((call) => call.key)).toEqual([
    expect.stringContaining("northwind"),
    "d:/code/athena-fork",
  ]);
  // Nothing open any more: the projects screen takes over, and both projects are still there.
  await expect(page.getByRole("list", { name: "Projects" }).getByRole("listitem")).toHaveCount(3);
  await expect(sidebar(page)).toContainText("No workspace open");
});

test("the workspace menu opens from the mouse or the keyboard and closes with Escape", async ({ page }) => {
  await open(page, "scenario=three&view=command");
  await row(page, "athena-fork").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "athena-fork actions" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Open in file manager", "Rename…", "Close workspace"]);
  await expect(menu.getByRole("menuitem", { name: "Open in file manager" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Rename…" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  expect(await calls(page)).toContainEqual({ type: "rename", key: "d:/code/athena-fork" });

  // Shift+F10 (or the menu key) on the focused row.
  await row(page, "northwind").focus();
  await page.keyboard.press("Shift+F10");
  const keyboardMenu = page.getByRole("menu", { name: `${NORTHWIND} actions` });
  await expect(keyboardMenu).toBeVisible();
  const box = await keyboardMenu.boundingBox();
  const rowBox = await row(page, "northwind").boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(rowBox!.y);
  await page.keyboard.press("Escape");
  await expect(keyboardMenu).toHaveCount(0);
  await expect(row(page, "northwind")).toBeFocused();

  await row(page, "northwind").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close workspace" }).click();
  await expect(row(page, "northwind")).toHaveCount(0);
});

test("project cards: menu from a right click or the more button; remove forgets the project", async ({ page }) => {
  await open(page, "scenario=three");
  const card = page.getByRole("list", { name: "Projects" }).getByRole("listitem").filter({ hasText: "data-pipeline" });
  await card.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "data-pipeline actions" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Open in file manager", "Rename…", "Remove from projects"]);
  await menu.getByRole("menuitem", { name: "Open in file manager" }).click();
  expect(await calls(page)).toContainEqual({ type: "openInFiles", key: "/home/dev/src/data-pipeline" });

  const more = page.getByRole("button", { name: `More actions for ${NORTHWIND}` });
  await more.focus();
  await page.keyboard.press("Enter");
  const moreMenu = page.getByRole("menu", { name: `${NORTHWIND} actions` });
  await expect(moreMenu.getByRole("menuitem", { name: "Open in file manager" })).toBeFocused();
  // Tab leaves the menu and hands the focus back to the button that opened it.
  await page.keyboard.press("Tab");
  await expect(moreMenu).toHaveCount(0);
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await expect(moreMenu.getByRole("menuitem", { name: "Remove from projects" })).toBeFocused();
  await page.keyboard.press("Enter");
  // An open project is closed on the way out of the catalog.
  expect((await calls(page)).filter((call) => call.type === "remove" || call.type === "close").map((call) => call.type)).toEqual(["remove", "close"]);
  await expect(page.getByRole("list", { name: "Projects" }).getByRole("listitem")).toHaveCount(2);
  await expect(row(page, "northwind")).toHaveCount(0);
});

test("the keyboard reaches every card, shows where the focus is, and Enter opens", async ({ page }) => {
  await open(page, "scenario=three");
  await page.getByRole("button", { name: "New folder" }).last().focus();
  const target = page.getByRole("button", { name: "Open athena-fork" });
  for (let step = 0; step < 6 && !(await target.evaluate((element) => element === document.activeElement)); step += 1) {
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
  const outline = await target.evaluate((element) => getComputedStyle(element).outlineStyle);
  expect(outline).not.toBe("none");
  // The more button of a focused card is shown, not just reachable.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "More actions for athena-fork" })).toBeFocused();
  expect(await page.getByRole("button", { name: "More actions for athena-fork" }).evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  expect(await calls(page)).toContainEqual({ type: "open", key: "d:/code/athena-fork" });
});

test("with no projects, the screen invites adding the first folder", async ({ page }) => {
  await open(page, "scenario=empty");
  await expect(page.getByRole("heading", { name: "No projects yet" })).toBeVisible();
  await page.getByRole("button", { name: "Add a folder" }).click();
  await page.locator(".projectsEmpty").getByRole("button", { name: "New folder" }).click();
  await sidebar(page).getByRole("button", { name: "Add" }).click();
  expect((await calls(page)).map((call) => call.type)).toEqual(["add", "create", "add"]);
  await expect(sidebar(page)).toContainText("No workspace open");
});

test("long names are cut with an ellipsis, keep their full text in the title, and never widen the sidebar", async ({ page }) => {
  await open(page, "scenario=three&view=command");
  const sidebarBox = await sidebar(page).boundingBox();
  expect(sidebarBox!.width).toBeGreaterThanOrEqual(225);
  expect(sidebarBox!.width).toBeLessThanOrEqual(240);
  const name = row(page, "northwind").locator(".sidebarWorkspaceName");
  expect(await name.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await row(page, "northwind").getAttribute("title")).toContain(NORTHWIND);
  const pane = openWorkspaces(page).getByRole("button", { name: /Claude 2 · reviewing/ });
  expect(await pane.locator(".sidebarSessionTitle").evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  const paneBox = await pane.boundingBox();
  expect(paneBox!.x + paneBox!.width).toBeLessThanOrEqual(sidebarBox!.x + sidebarBox!.width);
  await expect(pane.locator(".sidebarSessionAttention")).toBeVisible();

  await sidebar(page).getByRole("button", { name: "Projects" }).click();
  const card = page.getByRole("button", { name: `Open ${NORTHWIND}` });
  expect(await card.getAttribute("title")).toContain("C:\\Users\\dev\\Documents\\Clients\\Northwind Traders");
  const path = card.locator(".projectCardPath");
  expect(await path.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  // Cut at the start: the folder name at the end of the path stays visible.
  const pathBox = await path.boundingBox();
  const tail = await path.evaluate((element) => {
    const range = document.createRange();
    const text = element.querySelector("bdi")!.firstChild!;
    range.setStart(text, text.textContent!.length - 3);
    range.setEnd(text, text.textContent!.length);
    const rect = range.getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  });
  expect(tail.right).toBeLessThanOrEqual(pathBox!.x + pathBox!.width + 1);
  expect(tail.left).toBeGreaterThanOrEqual(pathBox!.x);
});

test("fifteen projects: the sidebar scrolls on its own and nothing scrolls sideways", async ({ page }) => {
  await open(page, "scenario=fifteen");
  await expect(page.getByRole("list", { name: "Projects" }).getByRole("listitem")).toHaveCount(15);
  await expect(openWorkspaces(page).locator(".sidebarWorkspace")).toHaveCount(12);
  const list = openWorkspaces(page);
  expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await sidebar(page).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  // Add / New folder stay pinned at the bottom of the sidebar.
  await expect(sidebar(page).getByRole("button", { name: "New folder" })).toBeInViewport();
  // A project with no known open time says so plainly.
  await expect(page.getByRole("list", { name: "Projects" }).getByRole("listitem").last()).toContainText("Opened earlier");
});

// Screenshots to look at, in a light and a dark theme and in each density. Not compared: reports/ is not committed.
for (const [theme, density] of [
  ["classic", "default"],
  ["daylight", "default"],
  ["mono-light", "default"],
  ["contrast", "default"],
  ["nightfall", "default"],
  ["classic", "compact"],
  ["daylight", "comfortable"],
]) {
  test(`screenshots: ${theme}, ${density} density`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    for (const [scenario, view] of [["three", "projects"], ["fifteen", "projects"], ["three", "command"], ["empty", "projects"]]) {
      await open(page, `scenario=${scenario}&view=${view}&theme=${theme}&density=${density}`);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${SHOTS}/${scenario}-${view}-${theme}-${density}.png`, animations: "disabled" });
    }
    expect(errors).toEqual([]);
  });
}

for (const theme of ["classic", "daylight"]) {
  test(`screenshots: menus, hover and focus in ${theme}`, async ({ page }) => {
    await open(page, `scenario=three&theme=${theme}`);
    await page.getByRole("button", { name: "Open athena-fork" }).hover();
    await page.getByRole("button", { name: `More actions for ${NORTHWIND}` }).focus();
    await page.keyboard.press("Enter");
    await page.screenshot({ path: `${SHOTS}/menu-card-${theme}.png`, animations: "disabled" });
    await page.keyboard.press("Escape");
    await open(page, `scenario=three&view=command&theme=${theme}`);
    await row(page, "northwind").hover();
    await row(page, "athena-fork").click({ button: "right" });
    await page.screenshot({ path: `${SHOTS}/menu-sidebar-${theme}.png`, animations: "disabled" });
    await page.keyboard.press("Escape");
    await openWorkspaces(page).getByRole("button", { name: "Codex 1" }).focus();
    await page.keyboard.press("Tab");
    await page.screenshot({ path: `${SHOTS}/focus-sidebar-${theme}.png`, animations: "disabled", clip: { x: 0, y: 0, width: 420, height: 340 } });
  });
}

test("a badge that would squeeze a workspace name drops under it; a short name keeps it alongside", async ({ page }) => {
  for (const density of ["default", "compact", "comfortable"]) {
    // Long name: the badge goes to a second line and the name gets the whole row.
    await open(page, `scenario=three&view=command&density=${density}`);
    const longRow = row(page, "northwind");
    const longName = await longRow.locator(".sidebarWorkspaceName").boundingBox();
    const longBadge = await longRow.locator(".workspaceAttentionBadge").boundingBox();
    expect(longBadge!.y).toBeGreaterThanOrEqual(longName!.y + longName!.height - 1);
    expect(longName!.width).toBeGreaterThan(150);
    // Short names keep the badge on their line, like the running count.
    await open(page, `scenario=fifteen&view=command&density=${density}`);
    for (const name of ["client-portal", "data-pipeline"]) {
      const shortRow = row(page, name);
      const nameBox = await shortRow.locator(".sidebarWorkspaceName").boundingBox();
      const badgeBox = await shortRow.locator(".workspaceAttentionBadge").boundingBox();
      expect(Math.abs((badgeBox!.y + badgeBox!.height / 2) - (nameBox!.y + nameBox!.height / 2))).toBeLessThan(3);
      expect(await shortRow.locator(".sidebarWorkspaceName").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
  }
});
