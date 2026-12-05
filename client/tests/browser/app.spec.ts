import { test, expect, type Page } from "@playwright/test";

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
