import { test, expect, type Page } from "@playwright/test";

// A pane's terminal in the real App (tests/browser/app-harness.tsx): what the user sees when scrolling up.
// The browser preview draws the terminal as text (no WebGL), so the rows on screen can be read.
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Workspaces" });
const rows = (page: Page) => page.locator(".terminalPane .xterm-rows");
const screenText = async (page: Page) => (await rows(page).innerText()).replace(/ /g, " ");

async function openShell(page: Page, workspace = "client-portal"): Promise<string> {
  await page.getByRole("button", { name: `Open ${workspace}` }).click();
  await page.getByRole("button", { name: "New Shell" }).click();
  await expect(rows(page)).toBeVisible();
  const ids: string[] = await page.evaluate(() => (window as any).appTest.paneIds());
  return ids[ids.length - 1];
}

const emit = (page: Page, id: string, data: string) =>
  page.evaluate(([pane, text]) => (window as any).appTest.emitOutput(pane, text), [id, data]);

// A conversation long enough to leave the screen: numbered lines, the way an agent's answer scrolls by.
async function printConversation(page: Page, id: string, lines: number): Promise<void> {
  let text = "";
  for (let line = 1; line <= lines; line += 1) text += `answer line ${String(line).padStart(4, "0")}\r\n`;
  await emit(page, id, text);
  await expect.poll(() => screenText(page)).toContain(`answer line ${String(lines).padStart(4, "0")}`);
}

async function pageUntilStill(page: Page, key: string): Promise<void> {
  await page.locator(".terminalPane .xterm-helper-textarea").focus();
  let previous = "";
  for (let turn = 0; turn < 60; turn += 1) {
    for (let press = 0; press < 10; press += 1) await page.keyboard.press(key);
    const current = await screenText(page);
    if (current === previous) return;
    previous = current;
  }
}

async function scrollToTop(page: Page): Promise<void> {
  // The wheel first, as a user would start, then page by page until the screen stops moving.
  await page.locator(".terminalPane .xterm-screen").hover();
  await page.mouse.wheel(0, -4000);
  await pageUntilStill(page, "Shift+PageUp");
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/tests/browser/app.html");
  await expect(sidebar(page)).toBeVisible();
});

test("scrolling up shows the start of a long conversation", async ({ page }) => {
  const id = await openShell(page);
  await printConversation(page, id, 3000);
  await scrollToTop(page);
  await expect.poll(() => screenText(page)).toContain("answer line 0001");
});

test("the conversation is still whole after the pane was minimized, and after another workspace was shown", async ({ page }) => {
  // Main only replays the end of a pane's output to a view that attaches again.
  await page.evaluate(() => { (window as any).appTest.terminalIo.retainedChars = 2_000; });
  const id = await openShell(page);
  await printConversation(page, id, 600);

  await page.getByRole("button", { name: "Minimize Shell" }).click();
  await expect(rows(page)).toHaveCount(0);
  // The program keeps printing while its pane is out of sight.
  await emit(page, id, "printed while minimized\r\n");
  await page.getByRole("button", { name: "Restore Shell" }).click();
  await expect.poll(() => screenText(page)).toContain("printed while minimized");
  await scrollToTop(page);
  await expect.poll(() => screenText(page)).toContain("answer line 0001");

  await sidebar(page).locator(".sidebarWorkspaceMain", { hasText: "athena-fork" }).click();
  await expect(rows(page)).toHaveCount(0);
  await emit(page, id, "printed while away\r\n");
  await sidebar(page).locator(".sidebarWorkspaceMain", { hasText: "client-portal" }).click();
  await expect(rows(page)).toBeVisible();
  // Coming back does not move the view: it is where the user left it, at the top.
  await expect.poll(() => screenText(page)).toContain("answer line 0001");
  await pageUntilStill(page, "Shift+PageDown");
  await expect.poll(() => screenText(page)).toContain("printed while away");
  expect(await screenText(page)).not.toContain("[cut]");
  // One view of the pane's output for its whole life.
  expect(await page.evaluate(() => (window as any).appTest.terminalIo.attaches.length)).toBe(1);
});

test("a full-screen program is still on its own screen after the pane comes back", async ({ page }) => {
  await page.evaluate(() => { (window as any).appTest.terminalIo.retainedChars = 600; });
  const id = await openShell(page);
  await emit(page, id, "before the program\r\n");
  // It switches to the alternate screen and redraws its frame in place, many times.
  let frames = "\x1b[?1049h";
  for (let frame = 1; frame <= 200; frame += 1) frames += `\x1b[H\x1b[2Jframe ${frame}\r\nstatus bar`;
  await emit(page, id, frames);
  await expect.poll(() => screenText(page)).toContain("frame 200");

  await page.getByRole("button", { name: "Minimize Shell" }).click();
  await page.getByRole("button", { name: "Restore Shell" }).click();
  await expect.poll(() => screenText(page)).toContain("frame 200");
  // Its frames never reached the scrollback, and leaving it shows what was there before.
  await scrollToTop(page);
  expect(await screenText(page)).not.toContain("frame 199");
  await emit(page, id, "\x1b[?1049l");
  await expect.poll(() => screenText(page)).toContain("before the program");
});

test("closing a pane drops its terminal: a pane opened later starts clean", async ({ page }) => {
  const id = await openShell(page);
  await printConversation(page, id, 50);
  await page.getByRole("button", { name: "Close Shell" }).click();
  await page.getByRole("button", { name: "Confirm closing Shell" }).click();
  await expect(rows(page)).toHaveCount(0);
  await page.getByRole("button", { name: "New Shell" }).click();
  await expect(rows(page)).toBeVisible();
  expect(await screenText(page)).not.toContain("answer line");
});
