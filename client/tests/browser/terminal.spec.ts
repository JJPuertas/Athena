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

test("Gemini keeps the current reply when maximizing and restoring a pane", async ({ page }) => {
  await page.getByRole("button", { name: "Open client-portal" }).click();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Gemini/ }).click();
  // Three panes make both the width and height change when one is maximized.
  await page.getByRole("button", { name: "New Shell" }).click();
  await page.getByRole("button", { name: "New Shell" }).click();
  const pane = page.locator('[aria-label="Gemini Builder terminal pane"]');
  const id = (await pane.getAttribute("data-pane-id"))!;
  const screen = pane.locator(".xterm-rows");
  const visibleRows = screen.locator(":scope > div");
  const first = visibleRows.first();
  await expect(first).toBeVisible();
  const compact = await visibleRows.count();
  const toggle = async (maximize: boolean) => {
    await pane.getByRole("button", { name: (maximize ? "Maximize" : "Restore") + " Gemini Builder" }).click();
    const count = () => visibleRows.count();
    if (maximize) await expect.poll(count).toBeGreaterThan(compact);
    else await expect.poll(count).toBe(compact);
  };
  const lines = Array.from({ length: 180 }, (_, i) =>
    `Answer ${1001 + i} | ` + (i < 10 ? "short" : "This response wraps in the smaller pane. ".repeat(2)));
  await emit(page, id, lines.join("\r\n") + "\r\nLatest reply\r\n");
  await expect(screen).toContainText("Latest reply");
  // A small scroll offset used to snap to zero. A larger one lost its place as text rewrapped.
  for (const index of [0, 5, 87]) {
    const reply = `Answer ${1001 + index}`;
    await page.evaluate(({ id, reply }) => {
      const term = (window as any).__athenaLiveTerminals.get(id).terminal;
      const buffer = term.buffer.active;
      for (let i = 0; i < buffer.length; i++) {
        if (buffer.getLine(i).translateToString(true).startsWith(reply)) return term.scrollToLine(i);
      }
      throw new Error("Missing test reply");
    }, { id, reply });
    await expect(first).toContainText(reply);
    await toggle(true);
    await expect(first).toContainText(reply);
    await toggle(false);
    await expect(first).toContainText(reply);
  }
  await pane.getByRole("button", { name: "Scroll to bottom" }).click();
  await toggle(true);
  await emit(page, id, "New output\r\n");
  await expect(screen).toContainText("New output");
  await toggle(false);
  await expect(screen).toContainText("New output");
  // A full-screen program owns its alternate buffer.
  await emit(page, id, "\x1b[?1049h\x1b[Halternate screen");
  await expect(screen).toContainText("alternate screen");
  await toggle(true);
  await expect(screen).toContainText("alternate screen");
  await emit(page, id, "\x1b[?1049l");
  await expect(screen).toContainText("New output");
  expect((await io(page)).written).toEqual([]);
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

// Copy and paste, the way every Windows program does it.
const io = (page: Page) => page.evaluate(() => {
  const state = (window as any).appTest.terminalIo;
  return { clipboard: state.clipboard as string, written: state.written.map((write: any) => write.data as string), menus: state.menus as any[] };
});
const setIo = (page: Page, changes: Record<string, unknown>) =>
  page.evaluate((next) => Object.assign((window as any).appTest.terminalIo, next), changes);

// Where a piece of text sits on the terminal's screen, in page coordinates.
async function locate(page: Page, text: string) {
  const box = await page.evaluate((needle) => {
    // A row's text may be split over several elements (a link is drawn apart from what surrounds it).
    for (const row of Array.from(document.querySelectorAll(".terminalPane .xterm-rows > div"))) {
      // Spaces are drawn as non-breaking spaces; they are the same length, so positions still hold.
      const at = (row.textContent ?? "").replace(/\u00a0/g, " ").indexOf(needle);
      if (at < 0) continue;
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let seen = 0;
      let started = false;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = (node.textContent ?? "").length;
        if (!started && at < seen + length) {
          range.setStart(node, at - seen);
          started = true;
        }
        if (started && at + needle.length <= seen + length) {
          range.setEnd(node, at + needle.length - seen);
          const rect = range.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
        seen += length;
      }
    }
    return null;
  }, text);
  if (!box) throw new Error(`"${text}" is not on the terminal's screen`);
  return box;
}

async function selectWithMouse(page: Page, text: string): Promise<void> {
  const box = await locate(page, text);
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  await page.mouse.move(box.x + box.width - 1, y, { steps: 4 });
  await page.mouse.up();
}

test("Ctrl+C copies what is selected instead of interrupting the agent; with nothing selected it interrupts", async ({ page }) => {
  const id = await openShell(page);
  await emit(page, id, "The answer is forty-two today.\r\n$ ");
  await expect.poll(() => screenText(page)).toContain("forty-two");

  await selectWithMouse(page, "forty-two");
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).clipboard).toBe("forty-two");
  expect((await io(page)).written.join("")).not.toContain("\x03");

  // Copying drops the selection, so the next Ctrl+C reaches the program.
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).written.join("")).toContain("\x03");

  await selectWithMouse(page, "answer");
  await page.keyboard.press("Control+Shift+c");
  await expect.poll(async () => (await io(page)).clipboard).toBe("answer");
});

test("Ctrl+V pastes the clipboard, wrapped as a paste when the agent asked for that", async ({ page }) => {
  const id = await openShell(page);
  await emit(page, id, "$ ");
  await page.locator(".terminalPane .xterm-helper-textarea").focus();

  await setIo(page, { clipboard: "first line\nsecond line" });
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("first line\rsecond line");

  // An agent turns bracketed paste on, so a pasted line break is text and not Enter.
  await setIo(page, { written: [] });
  await emit(page, id, "\x1b[?2004h");
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("\x1b[200~first line\rsecond line\x1b[201~");

  await setIo(page, { written: [], clipboard: "third" });
  await page.keyboard.press("Shift+Insert");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("\x1b[200~third\x1b[201~");
  await setIo(page, { written: [] });
  await page.keyboard.press("Control+Shift+v");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("\x1b[200~third\x1b[201~");

  // No text to paste (an image, say): the key goes to the agent, which may read the clipboard itself.
  await setIo(page, { written: [], clipboard: "" });
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("\x16");
});

test("a right click offers Copy and Paste", async ({ page }) => {
  const id = await openShell(page);
  await emit(page, id, "pick this phrase up\r\n$ ");
  await expect.poll(() => screenText(page)).toContain("pick this");

  await selectWithMouse(page, "this phrase");
  await setIo(page, { menuChoice: "copy" });
  const box = await locate(page, "this phrase");
  await page.mouse.click(box.x + 4, box.y + box.height / 2, { button: "right" });
  await expect.poll(async () => (await io(page)).clipboard).toBe("this phrase");
  expect((await io(page)).menus.at(-1)).toMatchObject({ hasSelection: true });

  await setIo(page, { menuChoice: "paste", clipboard: "pasted from the menu", written: [] });
  await page.mouse.click(box.x + 4, box.y + box.height / 2, { button: "right" });
  await expect.poll(async () => (await io(page)).written.join("")).toBe("pasted from the menu");
  // The selection was copied and dropped, so the second menu had nothing to copy.
  expect((await io(page)).menus.at(-1)).toMatchObject({ hasSelection: false });

  await setIo(page, { menuChoice: "selectAll" });
  await page.mouse.click(box.x + 4, box.y + box.height / 2, { button: "right" });
  await setIo(page, { menuChoice: "copy" });
  await page.mouse.click(box.x + 4, box.y + box.height / 2, { button: "right" });
  await expect.poll(async () => (await io(page)).clipboard).toContain("pick this phrase up");
});

// Links: the ones agents embed in their output (OSC 8, where the text shown need not be the address) and plain
// addresses printed as text.
const opened = (page: Page) => page.evaluate(() => {
  const state = (window as any).appTest.terminalIo;
  return { web: state.opened as string[], files: state.openedFiles as string[] };
});
const embedded = (address: string, text: string) => `\x1b]8;;${address}\x1b\\${text}\x1b]8;;\x1b\\`;

async function clickText(page: Page, text: string, button: "left" | "right" = "left"): Promise<void> {
  const box = await locate(page, text);
  const x = box.x + Math.min(box.width / 2, 12);
  const y = box.y + box.height / 2;
  // The terminal only looks for a link under the pointer once it has moved there.
  await page.mouse.move(x - 2, y);
  await page.mouse.move(x, y, { steps: 3 });
  await page.waitForTimeout(250);
  await page.mouse.click(x, y, { button });
}

test("a link an agent embeds in its output opens with one click, whatever its text says", async ({ page }) => {
  const id = await openShell(page);
  const address = "https://example.com/pull/128?tab=files#diff-9f2c";
  await emit(page, id, `Opened ${embedded(address, "the pull request")} for you.\r\n`);
  await expect.poll(() => screenText(page)).toContain("the pull request");
  let dialogs = 0;
  page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });

  await clickText(page, "the pull request");
  await expect.poll(async () => (await opened(page)).web).toEqual([address]);
  expect(dialogs).toBe(0);
});

test("an embedded link to a file is shown in its folder; any other kind of address is not opened", async ({ page }) => {
  const id = await openShell(page);
  await emit(page, id, `Wrote ${embedded("file:///srv/work/client-portal/notes/plan.md", "plan.md")} and `
    + `${embedded("javascript:alert(1)", "a script")} and ${embedded("vscode://file/srv/x", "an editor link")}.\r\n`);
  await expect.poll(() => screenText(page)).toContain("an editor link");

  await clickText(page, "plan.md");
  await expect.poll(async () => (await opened(page)).files).toEqual(["file:///srv/work/client-portal/notes/plan.md"]);
  await clickText(page, "a script");
  await clickText(page, "an editor link");
  await page.waitForTimeout(300);
  expect(await opened(page)).toEqual({ web: [], files: ["file:///srv/work/client-portal/notes/plan.md"] });
});

test("an address too long for one row opens whole, from any of its rows", async ({ page }) => {
  const id = await openShell(page);
  const address = `https://example.com/authorize?state=${"a1b2c3d4".repeat(40)}&done=yes`;
  await emit(page, id, `Sign in at ${address} to continue.\r\n`);
  await expect.poll(() => screenText(page)).toContain("to continue.");

  // Its last row holds the end of the address and no "https://" of its own.
  await clickText(page, "&done=yes");
  await expect.poll(async () => (await opened(page)).web).toEqual([address]);
  await clickText(page, "https://example.com/authorize");
  await expect.poll(async () => (await opened(page)).web).toEqual([address, address]);
});

test("a right click on a link offers to open it or copy its address", async ({ page }) => {
  const id = await openShell(page);
  const address = "https://example.com/docs/getting-started";
  await emit(page, id, `Read ${embedded(address, "the guide")} or ${address}/faq first.\r\n`);
  await expect.poll(() => screenText(page)).toContain("the guide");

  await setIo(page, { menuChoice: "copyLink" });
  await clickText(page, "the guide", "right");
  await expect.poll(async () => (await io(page)).clipboard).toBe(address);
  expect((await io(page)).menus.at(-1)).toMatchObject({ link: address });

  await setIo(page, { menuChoice: "openLink" });
  await clickText(page, "getting-started/faq", "right");
  await expect.poll(async () => (await opened(page)).web).toEqual([`${address}/faq`]);

  // Away from any link the menu has no link entries.
  await setIo(page, { menuChoice: null });
  await clickText(page, "first", "right");
  await expect.poll(async () => (await io(page)).menus.length).toBe(3);
  expect((await io(page)).menus.at(-1)).toMatchObject({ link: null });
});

test("a program that copies through the terminal (OSC 52) reaches the clipboard; it can never read it", async ({ page }) => {
  const id = await openShell(page);
  // OpenCode copies what the user selects inside it this way.
  const text = "copied by the program: año ✓";
  const encoded = Buffer.from(text, "utf8").toString("base64");
  await emit(page, id, `\x1b]52;c;${encoded}\x07done`);
  await expect.poll(async () => (await io(page)).clipboard).toBe(text);

  // A request to read the clipboard is not answered: what the user copied elsewhere is none of the program's business.
  await setIo(page, { clipboard: "a password", written: [] });
  await emit(page, id, "\x1b]52;c;?\x07\x1b]52;c;not base64!\x07");
  await emit(page, id, "after");
  await expect.poll(() => screenText(page)).toContain("after");
  expect(await io(page)).toMatchObject({ clipboard: "a password", written: [] });
});

test("dragging selects text even in a program that captures the mouse, which still gets the clicks", async ({ page }) => {
  const id = await openShell(page);
  // Codex and OpenCode ask for every mouse event. A terminal then selects only with Shift held.
  await emit(page, id, "\x1b[?1003h\x1b[?1006hdrag across this sentence to copy it\r\nsecond row   \r\n");
  await expect.poll(() => screenText(page)).toContain("second row");
  const reports = async (pattern: RegExp) => ((await io(page)).written.join("").match(pattern) ?? []).length;

  await selectWithMouse(page, "across this sentence");
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).clipboard).toBe("across this sentence");
  // The program saw the button go down and up where the drag began, and nothing of the drag itself.
  expect(await reports(/\x1b\[<0;\d+;\d+M/g)).toBe(1);
  expect(await reports(/\x1b\[<0;\d+;\d+m/g)).toBe(1);
  expect(await reports(/\x1b\[<32;/g)).toBe(0);

  // A click without a drag is the program's, and drops what was selected.
  await selectWithMouse(page, "second row");
  await setIo(page, { written: [] });
  const box = await locate(page, "copy it");
  await page.mouse.click(box.x + 5, box.y + box.height / 2);
  expect(await reports(/\x1b\[<0;\d+;\d+M/g)).toBe(1);
  expect(await reports(/\x1b\[<0;\d+;\d+m/g)).toBe(1);
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).written.join("")).toContain("\x03");
  expect((await io(page)).clipboard).toBe("across this sentence");
});

async function newCodexPane(page: Page) {
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Codex/ }).click();
  const pane = page.locator('[data-pane-id][aria-label="Codex Builder terminal pane"]');
  await expect(pane.locator(".xterm-rows")).toBeVisible();
  return (await pane.getAttribute("data-pane-id"))!;
}

// Codex paints its own screen and asks for mouse motion even with no buttons down.
async function openCodexScreen(page: Page, text: string) {
  await page.getByRole("button", { name: "Open client-portal" }).click();
  const id = await newCodexPane(page);
  await emit(page, id, "\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[H" + text);
  return id;
}

// Read the actual SGR mouse reports delivered to the agent, ignoring hover reports.
const wheelWrites = async (page: Page) =>
  (await io(page)).written.filter((data) => /\x1b\[<6[45];/.test(data));

test("Codex sends three wheel steps per notch in one write, in either direction", async ({ page }) => {
  const id = await openCodexScreen(page, "wheel ready");
  await expect.poll(() => screenText(page)).toContain("wheel ready");
  await page.locator(".terminalPane .xterm-screen").hover();
  await page.mouse.wheel(0, -100);
  await expect.poll(() => wheelWrites(page)).toHaveLength(1);
  await page.mouse.wheel(0, 100);
  await expect.poll(() => wheelWrites(page)).toHaveLength(2);
  const [up, down] = await wheelWrites(page);
  expect(up).toMatch(/^(\x1b\[<64;\d+;\d+M)\1\1$/);
  expect(down).toBe(up.replaceAll("<64;", "<65;"));

  // Even an identical string pasted without brackets is input, not a wheel event.
  await emit(page, id, "\x1b[?2004lready to paste");
  await expect.poll(() => screenText(page)).toContain("ready to paste");
  const text = "\x1b[<64;10;5M";
  await setIo(page, { written: [], clipboard: text });
  await page.keyboard.press("Control+v");
  await expect.poll(() => wheelWrites(page)).toEqual([text]);
});

test("Codex keeps fine wheel movement precise and reserves Ctrl+wheel for zoom", async ({ page }) => {
  await openCodexScreen(page, "fine wheel");
  await expect.poll(() => screenText(page)).toContain("fine wheel");
  await page.locator(".terminalPane .xterm-screen").hover();
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -24);
  await expect.poll(async () => (await wheelWrites(page)).length).toBeGreaterThan(0);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("context-workspace:terminalFontSize"))).toBe("13");
  for (const data of await wheelWrites(page)) expect(data).toMatch(/^\x1b\[<64;\d+;\d+M$/);
  expect((await io(page)).written.join("")).not.toMatch(/\x1b\[<8[01];/);
});

test("a shell running a mouse-aware program keeps its original wheel speed", async ({ page }) => {
  const id = await openShell(page);
  await emit(page, id, "\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[Hshell wheel");
  await expect.poll(() => screenText(page)).toContain("shell wheel");
  await page.locator(".terminalPane .xterm-screen").hover();
  await page.mouse.wheel(0, -100);
  await expect.poll(() => wheelWrites(page)).toHaveLength(1);
  expect((await wheelWrites(page))[0]).toMatch(/^\x1b\[<64;\d+;\d+M$/);
});

test("Codex scrolls regular history faster and leaves the shell speed unchanged", async ({ page }) => {
  async function rowsPerNotch(id: string) {
    await printConversation(page, id, 300);
    const top = async () => Number((await screenText(page)).match(/answer line (\d+)/)?.[1]);
    await page.locator(".terminalPane .xterm-screen").hover();
    const before = await top();
    await page.mouse.wheel(0, -100);
    await expect.poll(top).toBeLessThan(before);
    return before - await top();
  }
  const shellRows = await rowsPerNotch(await openShell(page));
  await page.getByRole("button", { name: "Close Shell" }).click();
  await page.getByRole("button", { name: "Confirm closing Shell" }).click();
  await expect(rows(page)).toHaveCount(0);
  const codexRows = await rowsPerNotch(await newCodexPane(page));
  expect(codexRows).toBeGreaterThanOrEqual(shellRows * 2);
  expect(await wheelWrites(page)).toEqual([]);
});

test("Codex keeps a multi-line drag through pointer motion, copy and paste", async ({ page }) => {
  await openCodexScreen(page, "before alpha bravo   \r\nmiddle row   \r\ncharlie delta after");
  await expect.poll(() => screenText(page)).toContain("charlie delta");
  const start = await locate(page, "pha bravo");
  const end = await locate(page, "charlie del");
  await page.mouse.move(start.x + 1, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width - 1, end.y + end.height / 2, { steps: 8 });
  await page.mouse.up();
  // A small motion after releasing the button used to turn Ctrl+C into an interrupt.
  await page.mouse.move(start.x + 20, start.y + start.height / 2, { steps: 3 });
  await page.keyboard.press("Control+c");
  const copied = "pha bravo\nmiddle row\ncharlie del";
  await expect.poll(async () => (await io(page)).clipboard.replace(/\r\n/g, "\n")).toBe(copied);
  expect((await io(page)).written.join("")).not.toContain("\x03");
  await setIo(page, { written: [] });
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("\x1b[200~pha bravo\rmiddle row\rcharlie del\x1b[201~");
});

test("Codex lets the context menu copy a backwards selection", async ({ page }) => {
  await openCodexScreen(page, "left pick this text right");
  await expect.poll(() => screenText(page)).toContain("pick this text");
  const box = await locate(page, "pick this text");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width - 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + 1, y, { steps: 6 });
  await page.mouse.up();
  await setIo(page, { menuChoice: "copy" });
  await page.mouse.click(box.x + 15, y, { button: "right" });
  await expect.poll(async () => (await io(page)).clipboard).toBe("pick this text");
  expect((await io(page)).menus.at(-1)).toMatchObject({ hasSelection: true });
});

test("Codex can select a word and keep it when the same mouse mode is requested again", async ({ page }) => {
  const id = await openCodexScreen(page, "left middle right");
  await expect.poll(() => screenText(page)).toContain("left middle right");
  const box = await locate(page, "middle");
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await emit(page, id, "\x1b[?1003h\r\nready");
  await expect.poll(() => screenText(page)).toContain("ready");
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).clipboard).toBe("middle");
});

test("a fast Codex drag can end outside the pane on its first move", async ({ page }) => {
  await openCodexScreen(page, "prefix rest of line\r\nnext line");
  await expect.poll(() => screenText(page)).toContain("next line");
  const start = await locate(page, "rest of line");
  const next = await locate(page, "next line");
  const pane = await page.locator(".terminalPane").boundingBox();
  await page.mouse.move(start.x + 1, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(pane!.x - 5, next.y + next.height / 2);
  await page.mouse.up();
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).clipboard.trimEnd()).toBe("rest of line");
});

test("a drag across a Codex link copies text without following the link", async ({ page }) => {
  const address = "https://example.com/guide";
  await openCodexScreen(page, embedded(address, "read the full guide here"));
  await expect.poll(() => screenText(page)).toContain("the full guide");
  const start = await locate(page, "the full guide");
  await page.mouse.move(start.x + 1, start.y + start.height / 2);
  await expect(page.locator(".embeddedTerminalHost")).toHaveAttribute("title", address);
  await selectWithMouse(page, "the full guide");
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).clipboard).toBe("the full guide");
  expect((await opened(page)).web).toEqual([]);
  await clickText(page, "the full guide");
  await expect.poll(async () => (await opened(page)).web).toEqual([address]);
});

test("text copied from a program that pads its rows comes without the padding", async ({ page }) => {
  const id = await openShell(page);
  // Gemini and Codex paint every row to the pane's edge with spaces.
  await emit(page, id, `first row${" ".repeat(40)}\r\nsecond row${" ".repeat(40)}\r\n`);
  await expect.poll(() => screenText(page)).toContain("second row");
  await setIo(page, { menuChoice: "selectAll" });
  const box = await locate(page, "first row");
  await page.mouse.click(box.x + 4, box.y + box.height / 2, { button: "right" });
  await page.keyboard.press("Control+c");
  await expect.poll(async () => (await io(page)).clipboard).toContain("second row");
  expect((await io(page)).clipboard.split(/\r?\n/).slice(0, 2)).toEqual(["first row", "second row"]);
});

// Finding one's way in a long conversation.
const findBar = (page: Page) => page.getByRole("search", { name: "Find in terminal" });

test("Ctrl+F finds text anywhere in the conversation and walks through the matches", async ({ page }) => {
  const id = await openShell(page);
  let text = "";
  for (let line = 1; line <= 400; line += 1) {
    text += `answer line ${String(line).padStart(4, "0")}${[20, 200, 380].includes(line) ? " has the NEEDLE" : ""}\r\n`;
  }
  await emit(page, id, text);
  await expect.poll(() => screenText(page)).toContain("answer line 0400");

  await page.locator(".terminalPane .xterm-helper-textarea").focus();
  await page.keyboard.press("Control+f");
  await expect(findBar(page)).toBeVisible();
  await expect(findBar(page).getByRole("searchbox")).toBeFocused();
  // Case does not matter.
  await page.keyboard.type("needle");
  await expect(findBar(page)).toContainText("of 3");
  const seen = new Set<string>();
  for (let step = 0; step < 3; step += 1) {
    const shown = (await screenText(page)).match(/answer line (\d+) has the NEEDLE/);
    expect(shown, "the match is scrolled into view").not.toBeNull();
    seen.add(shown![1]);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
  }
  expect([...seen].sort()).toEqual(["0020", "0200", "0380"]);
  await page.keyboard.press("Shift+Enter");
  await expect(findBar(page)).toContainText("of 3");

  await page.keyboard.type(" that is nowhere");
  await expect(findBar(page)).toContainText("No results");
  // Escape closes it and typing goes to the program again.
  await page.keyboard.press("Escape");
  await expect(findBar(page)).toHaveCount(0);
  await setIo(page, { written: [] });
  await page.keyboard.type("x");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("x");

  // Typing right after the shortcut loses nothing, and the last search is there to be replaced.
  await page.keyboard.press("Control+f");
  await page.keyboard.type("line 0200");
  await expect(findBar(page).getByRole("searchbox")).toHaveValue("line 0200");
  await expect(findBar(page)).toContainText("1 of 1");
  await page.keyboard.press("Control+f");
  await page.keyboard.type("0380");
  await expect(findBar(page).getByRole("searchbox")).toHaveValue("0380");
});

test("buttons and Ctrl+Home / Ctrl+End jump to the start and the end of the conversation", async ({ page }) => {
  const id = await openShell(page);
  const top = page.getByRole("button", { name: "Scroll to top" });
  const bottom = page.getByRole("button", { name: "Scroll to bottom" });
  // Nothing to scroll yet: no buttons.
  await emit(page, id, "$ ");
  await expect(top).toHaveCount(0);
  await expect(bottom).toHaveCount(0);

  await printConversation(page, id, 600);
  await expect(bottom).toHaveCount(0);
  await top.click();
  await expect.poll(() => screenText(page)).toContain("answer line 0001");
  await expect(top).toHaveCount(0);
  await bottom.click();
  await expect.poll(() => screenText(page)).toContain("answer line 0600");

  await page.locator(".terminalPane .xterm-helper-textarea").focus();
  await page.keyboard.press("Control+Home");
  await expect.poll(() => screenText(page)).toContain("answer line 0001");
  await page.keyboard.press("Control+End");
  await expect.poll(() => screenText(page)).toContain("answer line 0600");
  expect((await io(page)).written).toEqual([]);

  // A full-screen program has no conversation above it in the terminal: the keys are its own, and no buttons.
  await emit(page, id, "\x1b[?1049hfull screen");
  await expect.poll(() => screenText(page)).toContain("full screen");
  await expect(top).toHaveCount(0);
  await page.keyboard.press("Control+Home");
  await expect.poll(async () => (await io(page)).written.join("")).toContain("\x1b[1;5H");
});

test("Ctrl and the wheel, or Ctrl+Plus and Ctrl+Minus, change the size of the text; Ctrl+0 puts it back", async ({ page }) => {
  const id = await openShell(page);
  await emit(page, id, "some text\r\n$ ");
  await expect.poll(() => screenText(page)).toContain("some text");
  const size = () => page.evaluate(() => Number(localStorage.getItem("context-workspace:terminalFontSize") ?? "12"));
  const rowHeight = async () => (await page.locator(".terminalPane .xterm-rows > div").first().boundingBox())!.height;
  const before = await rowHeight();

  await page.locator(".terminalPane .xterm-screen").hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect.poll(size).toBe(14);
  await expect.poll(rowHeight).toBeGreaterThan(before);
  // The wheel with Ctrl is not sent on as scrolling.
  expect((await io(page)).written).toEqual([]);

  await page.locator(".terminalPane .xterm-helper-textarea").focus();
  await page.keyboard.press("Control+Minus");
  await expect.poll(size).toBe(13);
  await page.keyboard.press("Control+Equal");
  await expect.poll(size).toBe(14);
  await page.keyboard.press("Control+0");
  await expect.poll(size).toBe(12);
  await expect.poll(rowHeight).toBe(before);
});

const more = (page: Page) => page.evaluate(() => {
  const state = (window as any).appTest.terminalIo;
  return { pasteQuestions: state.pasteQuestions as any[], revealed: state.revealed as string[] };
});

test("pasting several lines into a shell asks first, because each line would run; an agent takes them as text", async ({ page }) => {
  const id = await openShell(page);
  await emit(page, id, "$ ");
  await page.locator(".terminalPane .xterm-helper-textarea").focus();
  const commands = "git stash" + "\n" + "git checkout main" + "\n" + "git clean -fd";

  await setIo(page, { clipboard: commands, pasteAnswer: false });
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await more(page)).pasteQuestions.length).toBe(1);
  expect((await more(page)).pasteQuestions[0]).toMatchObject({ lines: 3 });
  expect((await io(page)).written).toEqual([]);

  await setIo(page, { pasteAnswer: true });
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await io(page)).written.join("")).toBe(commands.replace(/\n/g, "\r"));

  // One line never asks, and neither does a program that takes a paste as one piece of text.
  await setIo(page, { clipboard: "git status", written: [] });
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await io(page)).written.join("")).toBe("git status");
  await emit(page, id, "\x1b[?2004h");
  await setIo(page, { clipboard: commands, written: [] });
  await page.keyboard.press("Control+v");
  await expect.poll(async () => (await io(page)).written.join("")).toContain("git clean -fd");
  expect((await more(page)).pasteQuestions.length).toBe(2);
});

test("a file an agent names can be clicked to show it in its folder, if it exists", async ({ page }) => {
  await page.evaluate(() => {
    Object.assign((window as any).appTest.terminalIo.existingPaths, {
      "src/components/App.tsx": "/srv/work/client-portal/src/components/App.tsx",
      "D:\\work\\notes.md": "D:\\work\\notes.md",
    });
  });
  const id = await openShell(page);
  await emit(page, id, "Edited src/components/App.tsx:42 and D:\\work\\notes.md, but not gone/away.txt or and/or.\r\n");
  await expect.poll(() => screenText(page)).toContain("gone/away.txt");

  await clickText(page, "components/App.tsx");
  await expect.poll(async () => (await more(page)).revealed).toEqual(["/srv/work/client-portal/src/components/App.tsx"]);
  await clickText(page, "notes.md");
  await expect.poll(async () => (await more(page)).revealed.length).toBe(2);
  expect((await more(page)).revealed[1]).toBe("D:\\work\\notes.md");
  await clickText(page, "gone/away.txt");
  await clickText(page, "and/or");
  await page.waitForTimeout(300);
  expect((await more(page)).revealed.length).toBe(2);
});

test("Settings: how many lines a pane keeps, and screen reader support", async ({ page }) => {
  await page.getByRole("button", { name: "Settings" }).first().click();
  const history = page.getByRole("group", { name: "History" });
  await expect(history.getByRole("button", { name: "10,000" })).toHaveAttribute("aria-pressed", "true");
  await history.getByRole("button", { name: "2,000" }).click();
  await page.getByRole("group", { name: "Screen reader support" }).getByRole("button", { name: "On" }).click();
  expect(await page.evaluate(() => [
    localStorage.getItem("context-workspace:terminalScrollback"),
    localStorage.getItem("context-workspace:terminalScreenReader"),
  ])).toEqual(["2000", "1"]);

  await page.getByRole("button", { name: "Command Room" }).first().click();
  const id = await openShell(page);
  await printConversation(page, id, 3000);
  await scrollToTop(page);
  // With 2,000 lines kept, the first thousand of 3,000 are gone.
  expect(await screenText(page)).not.toContain("answer line 0001");
  expect(await screenText(page)).toMatch(/answer line 1\d\d\d/);
  // Screen readers get the terminal's text as a live region.
  await expect(page.locator(".terminalPane .xterm-accessibility")).toHaveCount(1);
});
