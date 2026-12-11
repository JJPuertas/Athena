import { test, expect, type Page } from "@playwright/test";
import os from "node:os";
import path from "node:path";

// Dictation in a pane's terminal view: the mic in the title bar, the tray at the foot of the pane, and when it
// mutes. Over the simulated main process of app-harness.tsx (appTest.voice); Chromium runs with a fake
// microphone (playwright.config.ts), so the real capture path sends real PCM. The tests play the voice worker.
const SHOTS = path.join(os.tmpdir(), "athena-dictado-capturas");
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Workspaces" });
const rooms = (page: Page) => page.getByRole("navigation", { name: "Rooms" });
const paneNamed = (page: Page, title: string) => page.locator(`[data-pane-id][aria-label="${title} terminal pane"]`);
const micOf = (page: Page, title: string) => page.getByRole("button", { name: `Dictation (${title})` });
const trayOf = (page: Page, title: string) => paneNamed(page, title).locator(".dictationTray");
const draftOf = (page: Page, title: string) => trayOf(page, title).getByRole("textbox");
const statusOf = (page: Page, title: string) => trayOf(page, title).locator(".dictationStatus");
const paneIdOf = async (page: Page, title: string) => (await paneNamed(page, title).getAttribute("data-pane-id"))!;

type VoiceRecord = {
  started: string[];
  finished: string[];
  cancelled: string[];
  submitted: Array<{ id: string; text: string }>;
  audio: Record<string, number>;
  audioBytes: number;
  log: string[];
  installCalls: number;
  cancelInstallCalls: number;
  // The corrections each start carried, in order.
  corrections: Array<[string, string][]>;
  removeCalls: number;
};
const voice = (page: Page): Promise<VoiceRecord> => page.evaluate(() => {
  const { voice: v } = (window as any).appTest;
  return JSON.parse(JSON.stringify({
    started: v.started, finished: v.finished, cancelled: v.cancelled, submitted: v.submitted, audio: v.audio,
    audioBytes: v.audioBytes, log: v.log, installCalls: v.installCalls, cancelInstallCalls: v.cancelInstallCalls,
    corrections: v.corrections, removeCalls: v.removeCalls,
  }));
});
const setVoice = (page: Page, changes: Record<string, unknown>) =>
  page.evaluate((values) => { Object.assign((window as any).appTest.voice, values); }, changes);
const emit = (page: Page, event: Record<string, unknown>) =>
  page.evaluate((value) => (window as any).appTest.voice.emit(value), event);
const audioOf = async (page: Page, session: string) => (await voice(page)).audio[session] ?? 0;

const ready = { event: "status", state: "ready", device: "cuda" };
const final = (session: string, text: string) => ({ event: "final", session, text });
const provisional = (session: string, text: string) => ({ event: "provisional", session, text });
const finished = (session: string) => ({ event: "finished", session });

// The page starts from this voice setup on its next load (app-harness reads it).
async function reloadWithVoice(page: Page, setup: { supported?: boolean; installed?: boolean }) {
  await page.evaluate((value) => sessionStorage.setItem("appTest:voiceSetup", JSON.stringify(value)), setup);
  await page.reload();
  await expect(sidebar(page)).toBeVisible();
}

// Opens client-portal and launches one pane per label from the New menu ("Shell" uses New Shell).
async function openAgents(page: Page, labels: string[]) {
  await page.getByRole("button", { name: "Open client-portal" }).click();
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

// Clicks the mic of a muted pane and returns the voice session that click started.
async function startDictation(page: Page, title: string): Promise<string> {
  const before = (await voice(page)).started.length;
  await micOf(page, title).click();
  await expect.poll(async () => (await voice(page)).started.length).toBe(before + 1);
  return (await voice(page)).started[before];
}

// Dictates `text`, stops and lets the worker finish: the pane ends muted with the text in its tray.
async function dictate(page: Page, title: string, text: string): Promise<string> {
  const session = await startDictation(page, title);
  await emit(page, ready);
  await emit(page, final(session, text));
  await micOf(page, title).click();
  await expect.poll(async () => (await voice(page)).finished).toContain(session);
  await emit(page, finished(session));
  await expect(statusOf(page, title)).toHaveText("Dictation · muted");
  return session;
}

// Dictation writes nothing to the console: not the text, not the audio, not a warning. Only the dev server's and
// React's own notices are expected there.
let consoleMessages: string[] = [];
test.beforeEach(async ({ page }) => {
  consoleMessages = [];
  page.on("console", (message) => {
    const text = message.text();
    if (text.startsWith("[vite]") || text.includes("React DevTools")) return;
    consoleMessages.push(`${message.type()}: ${text}`);
  });
  page.on("pageerror", (error) => consoleMessages.push(`pageerror: ${error.message}`));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/tests/browser/app.html");
  await expect(sidebar(page)).toBeVisible();
});

test.afterEach(() => {
  expect(consoleMessages).toEqual([]);
});

test("the mic shows on agent panes only and starts muted", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex", "Gemini", "Shell", "OpenCode", "Grok", "Hermes"]);
  for (const title of ["Claude Builder", "Codex Builder", "Gemini Builder"]) {
    const mic = micOf(page, title);
    await expect(mic).toBeVisible();
    await expect(mic).toBeEnabled();
    await expect(mic).toHaveAttribute("aria-pressed", "false");
    await expect(mic).toHaveAttribute("title", "Start dictation");
    await expect(mic.locator("svg.lucide-mic-off")).toHaveCount(1);
    // Immediately left of the Orchestrator switch; the rest of the row keeps its order.
    const actions = paneNamed(page, title).locator(".paneActions > *");
    await expect(actions).toHaveCount(6);
    await expect(actions.nth(0)).toHaveAttribute("aria-label", `Dictation (${title})`);
    await expect(actions.nth(1)).toHaveAttribute("role", "switch");
    await expect(trayOf(page, title)).toHaveCount(0);
  }
  for (const title of ["Shell", "OpenCode Builder", "Grok Builder", "Hermes"]) {
    await expect(paneNamed(page, title).getByRole("button", { name: `Rename ${title}` })).toBeVisible();
    await expect(micOf(page, title)).toHaveCount(0);
  }
  // It fits the row of icon buttons: an agent pane's title bar stays as tall as a shell's.
  const micBox = await micOf(page, "Claude Builder").boundingBox();
  const renameBox = await page.getByRole("button", { name: "Rename Claude Builder" }).boundingBox();
  expect(micBox!.height).toBeLessThanOrEqual(renameBox!.height);
  const agentBar = await paneNamed(page, "Claude Builder").locator(".terminalChrome").boundingBox();
  const shellBar = await paneNamed(page, "Shell").locator(".terminalChrome").boundingBox();
  expect(agentBar!.height).toBe(shellBar!.height);
  // Muted means nothing was opened: no voice session and no audio.
  expect(await voice(page)).toMatchObject({ started: [], audioBytes: 0 });

  // A pane that is not running cannot dictate.
  const id = await paneIdOf(page, "Codex Builder");
  await page.evaluate((paneId) => (window as any).appTest.emitSession(paneId, { status: "exited", exitCode: 0 }), id);
  await expect(micOf(page, "Codex Builder")).toBeDisabled();

  // Where dictation is not supported (outside Windows) there is no mic at all.
  await reloadWithVoice(page, { supported: false });
  await openAgents(page, ["Claude Code"]);
  await expect(paneNamed(page, "Claude Builder").getByRole("switch")).toBeVisible();
  await expect(micOf(page, "Claude Builder")).toHaveCount(0);
});

test("listening streams audio and shows provisional then final text", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const tray = trayOf(page, "Claude Builder");
  const status = statusOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  await expect(mic).toHaveAttribute("title", "Stop dictation");
  await expect(mic.locator("svg.lucide-mic")).toHaveCount(1);
  await expect(status).toHaveText("Loading voice model…");
  await expect(draftOf(page, "Claude Builder")).toBeFocused();
  // The capture starts with the click: audio already flows while the model loads.
  await expect.poll(() => audioOf(page, session)).toBeGreaterThan(0);

  await emit(page, ready);
  await expect(status).toContainText("Listening");
  await expect(status).toContainText(/\d:\d\d/);
  await expect(tray.locator(".dictationMeter")).toBeVisible();
  await expect(tray.locator(".dictationHint")).toHaveText("Click the mic to stop");
  await expect(tray.getByText("CPU mode (slower)")).toHaveCount(0);

  await emit(page, provisional(session, "hola qué tal"));
  await expect(tray.locator(".dictationProvisional")).toHaveText("hola qué tal");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("");
  await emit(page, final(session, "Hola, ¿qué tal?"));
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola, ¿qué tal?");
  await expect(tray.locator(".dictationProvisional")).toHaveText("");
  await emit(page, final(session, "Esto es una prueba."));
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola, ¿qué tal? Esto es una prueba.");

  // The level meter moves without changing the tray's height.
  const height = (await tray.boundingBox())!.height;
  await page.waitForTimeout(400);
  expect((await tray.boundingBox())!.height).toBe(height);

  // Without a graphics card the worker runs on the processor, and the tray says so.
  await emit(page, { event: "status", state: "ready", device: "cpu" });
  await expect(tray.getByText("CPU mode (slower)")).toBeVisible();

  // Stopping closes the microphone, then asks the worker for the last words.
  await mic.click();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(status).toHaveText("Finishing…");
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  const atFinish = await audioOf(page, session);
  await page.waitForTimeout(400);
  expect(await audioOf(page, session)).toBe(atFinish);
  await emit(page, finished(session));
  await expect(status).toHaveText("Dictation · muted");
  await expect(tray.locator(".dictationHint")).toHaveText("Enter sends to Claude Builder · Shift+Enter new line · Esc hides");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola, ¿qué tal? Esto es una prueba.");
  expect((await voice(page)).submitted).toEqual([]);
});

test("after clicking the mic, Enter goes to the tray, not the button", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const mic = micOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, final(session, "Hola."));
  await mic.click();
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  await emit(page, finished(session));
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await voice(page)).submitted).toEqual([{ id, text: "Hola." }]);
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  // Enter did not start the mic again.
  expect((await voice(page)).started).toEqual([session]);
  // Sent: the tray goes and the keyboard is back in the agent's terminal.
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);
  await expect(paneNamed(page, "Claude Builder").locator(".xterm-helper-textarea")).toBeFocused();

  // Clear does the same.
  await dictate(page, "Claude Builder", "Otra cosa.");
  await trayOf(page, "Claude Builder").getByRole("button", { name: "Clear" }).click();
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);
  await expect(paneNamed(page, "Claude Builder").locator(".xterm-helper-textarea")).toBeFocused();
  await expect(mic).not.toHaveAttribute("data-draft", "true");
  expect((await voice(page)).submitted).toHaveLength(1);
});

test("Enter while listening finishes, then sends once", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const mic = micOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await expect(draftOf(page, "Claude Builder")).toBeFocused();
  await page.keyboard.press("Enter");
  // Enter stops listening and waits for the last words before sending anything.
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(statusOf(page, "Claude Builder")).toHaveText("Finishing…");
  await page.waitForTimeout(300);
  expect((await voice(page)).submitted).toEqual([]);
  await emit(page, final(session, "Adiós."));
  await emit(page, finished(session));
  await expect.poll(async () => (await voice(page)).submitted).toEqual([{ id, text: "Hola. Adiós." }]);
  // Sent: the tray empties and hides.
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);
  await expect(mic).not.toHaveAttribute("data-draft", "true");
  await page.waitForTimeout(300);
  expect((await voice(page)).submitted).toHaveLength(1);
});

test("double Enter with a pending send sends once", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const mic = micOf(page, "Claude Builder");
  await dictate(page, "Claude Builder", "Hola.");
  await setVoice(page, { submitDelayMs: 1500 });
  await expect(draftOf(page, "Claude Builder")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(statusOf(page, "Claude Builder")).toHaveText("Sending…");
  await expect(draftOf(page, "Claude Builder")).toHaveAttribute("readonly", "");
  // While a send is out the mic cannot start, so nothing dictated meanwhile is lost.
  await expect(mic).toBeDisabled();
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0, { timeout: 5_000 });
  expect((await voice(page)).submitted).toEqual([{ id, text: "Hola." }]);
  await expect(mic).toBeEnabled();
});

test("dictated text is never sent without Enter or Send", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex"]);
  const id = await paneIdOf(page, "Claude Builder");
  const mic = micOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await emit(page, provisional(session, "y esto"));
  // Stopping, finishing, hiding, clicking elsewhere and another pane listening send nothing.
  await mic.click();
  await emit(page, finished(session));
  await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
  await page.keyboard.press("Escape");
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);
  await paneNamed(page, "Codex Builder").locator(".paneTitle").click();
  const other = await startDictation(page, "Codex Builder");
  await emit(page, final(other, "Otra cosa."));
  await micOf(page, "Codex Builder").click();
  await emit(page, finished(other));
  await page.waitForTimeout(500);
  expect((await voice(page)).submitted).toEqual([]);
  const written = await page.evaluate(() => (window as any).appTest.terminalIo.written.map((entry: any) => entry.data).join(""));
  expect(written).not.toContain("Hola");
  expect(written).not.toContain("Otra cosa");

  // The mic shows the tray again with its text; Send sends it.
  const again = await startDictation(page, "Claude Builder");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola.");
  await mic.click();
  await emit(page, finished(again));
  await trayOf(page, "Claude Builder").getByRole("button", { name: /^Send/ }).click();
  await expect.poll(async () => (await voice(page)).submitted).toEqual([{ id, text: "Hola." }]);
});

test("Shift+Enter adds a line and Esc hides the tray with a dot on the mic", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const draft = draftOf(page, "Claude Builder");
  await dictate(page, "Claude Builder", "Hola.");
  await expect(draft).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("Segunda línea.");
  await expect(draft).toHaveValue("Hola.\nSegunda línea.");
  expect((await voice(page)).submitted).toEqual([]);

  await page.keyboard.press("Escape");
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);
  await expect(mic).toHaveAttribute("data-draft", "true");
  // The keyboard goes back to the agent's terminal.
  await expect(paneNamed(page, "Claude Builder").locator(".xterm-helper-textarea")).toBeFocused();

  // The mic does what it always does, and the tray comes back with its text.
  await startDictation(page, "Claude Builder");
  await expect(draft).toHaveValue("Hola.\nSegunda línea.");
  await expect(mic).not.toHaveAttribute("data-draft", "true");

  // Esc while listening stops first, then hides.
  await expect(draft).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);
  // The finish follows once the microphone has been emptied.
  await expect.poll(async () => (await voice(page)).finished).toHaveLength(2);
  expect((await voice(page)).submitted).toEqual([]);
});

test("handoff A to B keeps A's last words", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex"]);
  const a = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(a, "Primera parte."));
  await expect.poll(() => audioOf(page, a)).toBeGreaterThan(0);

  const b = await startDictation(page, "Codex Builder");
  // Only one pane listens.
  await expect(micOf(page, "Claude Builder")).toHaveAttribute("aria-pressed", "false");
  await expect(micOf(page, "Codex Builder")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => audioOf(page, b)).toBeGreaterThan(0);
  // A's microphone is emptied into A, then A finishes, and only then B starts and sends audio.
  const { log } = await voice(page);
  const finishA = log.indexOf(`finish:${a}`);
  expect(finishA).toBeGreaterThan(-1);
  expect(log.lastIndexOf(`audio:${a}`)).toBe(finishA - 1);
  expect(log.indexOf(`start:${b}`)).toBeGreaterThan(finishA);
  expect(log.indexOf(`audio:${b}`)).toBeGreaterThan(log.indexOf(`start:${b}`));

  // What the worker still had of A lands in A's tray, not in B's.
  await emit(page, final(a, "Última frase."));
  await emit(page, finished(a));
  await emit(page, final(b, "Para Codex."));
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Primera parte. Última frase.");
  await expect(draftOf(page, "Codex Builder")).toHaveValue("Para Codex.");
  await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
  await expect(statusOf(page, "Codex Builder")).toContainText("Listening");
});

test("a pane stopped while its start still waits never opens the microphone", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex"]);
  // The microphone takes a while to open, so A's stop holds the queue and B's start waits behind it.
  await page.evaluate(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) =>
      new Promise((resolve) => setTimeout(resolve, 1200)).then(() => real(constraints));
  });
  const a = await startDictation(page, "Claude Builder");
  // The first click hands the microphone from A to B; the second stops B before its start has had its turn.
  await micOf(page, "Codex Builder").click();
  await micOf(page, "Codex Builder").click();
  await expect(micOf(page, "Codex Builder")).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await voice(page)).started.length, { timeout: 8_000 }).toBe(2);
  const b = (await voice(page)).started[1];
  await expect.poll(async () => (await voice(page)).finished, { timeout: 8_000 }).toEqual([a, b]);
  // Long enough for a late microphone to have opened and sent audio.
  await page.waitForTimeout(2_500);
  const { log } = await voice(page);
  expect(log.indexOf(`start:${b}`)).toBeGreaterThan(log.indexOf(`finish:${a}`));
  expect(log.filter((entry) => entry === `audio:${b}`)).toEqual([]);
  expect(await audioOf(page, b)).toBe(0);
});

test("maximizing another pane, opening Settings or Sessions mutes", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex"]);
  const mic = micOf(page, "Claude Builder");
  const expectMuted = async (session: string) => {
    // A CSS locator: while another pane is maximized this one is out of the accessibility tree.
    await expect(paneNamed(page, "Claude Builder").locator(".dictationButton")).toHaveAttribute("aria-pressed", "false");
    await expect.poll(async () => (await voice(page)).finished).toContain(session);
    await emit(page, finished(session));
  };

  let session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Uno."));
  await page.getByRole("button", { name: "Maximize Codex Builder" }).click();
  await expectMuted(session);
  await page.getByRole("button", { name: "Restore Codex Builder" }).click();

  session = await startDictation(page, "Claude Builder");
  await emit(page, final(session, "Dos."));
  await page.getByRole("button", { name: "Minimize Claude Builder" }).click();
  await expectMuted(session);
  await expect(mic).toHaveAttribute("data-draft", "true");

  // The mic of a minimized pane brings the pane back and listens, with the keyboard in its tray.
  session = await startDictation(page, "Claude Builder");
  await expect(paneNamed(page, "Claude Builder")).not.toHaveClass(/\bcollapsed\b/);
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  await expect(draftOf(page, "Claude Builder")).toBeFocused();
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Uno. Dos.");
  await page.waitForTimeout(300);
  expect((await voice(page)).finished).not.toContain(session);
  await emit(page, final(session, "Tres."));
  await rooms(page).getByRole("button", { name: "Settings" }).click();
  await expect.poll(async () => (await voice(page)).finished).toContain(session);
  await emit(page, finished(session));
  await rooms(page).getByRole("button", { name: "Command Room" }).click();
  await expect(mic).toHaveAttribute("aria-pressed", "false");

  session = await startDictation(page, "Claude Builder");
  await emit(page, final(session, "Cuatro."));
  await page.getByRole("tab", { name: /Sessions/ }).click();
  await expect.poll(async () => (await voice(page)).finished).toContain(session);
  await emit(page, finished(session));
  await page.getByRole("tab", { name: /Terminals/ }).click();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  // Hiding never clears the draft.
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Uno. Dos. Tres. Cuatro.");
  expect((await voice(page)).submitted).toEqual([]);
});

test("switching project and back keeps the draft", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await sidebar(page).locator(".sidebarWorkspaceMain", { hasText: "athena-fork" }).click();
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  await emit(page, finished(session));
  await sidebar(page).locator(".sidebarWorkspaceMain", { hasText: "client-portal" }).click();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola.");

  // The projects screen hides the room as well.
  const next = await startDictation(page, "Claude Builder");
  await emit(page, final(next, "Adiós."));
  await sidebar(page).getByRole("button", { name: "Projects" }).click();
  await expect.poll(async () => (await voice(page)).finished).toEqual([session, next]);
  await emit(page, finished(next));
  await sidebar(page).getByRole("list", { name: "Panes in client-portal" }).getByRole("button").click();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola. Adiós.");
  expect((await voice(page)).submitted).toEqual([]);
});

test("first use asks before downloading 3.6 GB and shows progress", async ({ page }) => {
  await reloadWithVoice(page, { installed: false });
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const tray = trayOf(page, "Claude Builder");
  const consent = "Dictation needs a one-time download of about 3.6 GB (speech model and NVIDIA libraries). "
    + "It is saved in C:\\Users\\athena\\.athena-fork\\voice and never leaves this computer.";

  await mic.click();
  await expect(tray.locator(".dictationNotice p")).toHaveText(consent);
  await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  expect(await voice(page)).toMatchObject({ installCalls: 0, started: [], audioBytes: 0 });
  // Cancel downloads nothing, and an empty tray goes with the question, handing the keyboard back (Ruling 47).
  await tray.getByRole("button", { name: "Cancel" }).click();
  await expect(tray).toHaveCount(0);
  await expect(paneNamed(page, "Claude Builder").locator(".xterm-helper-textarea")).toBeFocused();
  expect((await voice(page)).installCalls).toBe(0);

  // Download shows its progress, with the keyboard on its Cancel; Cancel stops it.
  await mic.click();
  await tray.getByRole("button", { name: "Download" }).click();
  await expect.poll(async () => (await voice(page)).installCalls).toBe(1);
  await expect(tray.locator(".dictationNotice p")).toHaveText("Downloading voice components… 0% (0 MB of 3.6 GB)");
  await expect(tray.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.evaluate(() => (window as any).appTest.voice.emitProgress({ done: 911_000_000, total: 3_643_998_598, file: "model.bin" }));
  await expect(tray.locator(".dictationNotice p")).toHaveText("Downloading voice components… 25% (911 MB of 3.6 GB)");
  await expect(tray.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
  await tray.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(async () => (await voice(page)).cancelInstallCalls).toBe(1);
  await expect(tray).toHaveCount(0);
  await expect(mic).toHaveAttribute("aria-pressed", "false");

  // Downloaded: the pane stays muted with its tray open, and the mic starts it.
  await mic.click();
  await tray.getByRole("button", { name: "Download" }).click();
  await expect.poll(async () => (await voice(page)).installCalls).toBe(2);
  await page.evaluate(() => (window as any).appTest.voice.emitProgress({ done: 2_400_000_000, total: 3_643_998_598, file: "model.bin" }));
  await expect(tray.locator(".dictationNotice p")).toHaveText("Downloading voice components… 65% (2.4 GB of 3.6 GB)");
  await page.evaluate(() => (window as any).appTest.voice.finishInstall());
  await expect(tray.locator(".dictationNotice")).toHaveCount(0);
  await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  // The tray says what to do next, the mic is ringed, and the keyboard waits in the box (Ruling 47).
  await expect(tray.locator(".dictationReady")).toHaveText("Voice is ready. Click the mic to start.");
  await expect(mic).toHaveAttribute("data-invite", "true");
  await expect(draftOf(page, "Claude Builder")).toBeFocused();
  await page.waitForTimeout(300);
  expect(await voice(page)).toMatchObject({ started: [], audioBytes: 0 });
  await startDictation(page, "Claude Builder");
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  await expect(tray.locator(".dictationReady")).toHaveCount(0);
  await expect(mic).not.toHaveAttribute("data-invite", "true");
});

test("the invite ring and the ready line belong to a finished download only", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  // A stop with nothing heard leaves an open, empty, muted tray: no ring and no ready line there.
  const session = await startDictation(page, "Claude Builder");
  await mic.click();
  await emit(page, finished(session));
  await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("");
  await expect(mic).not.toHaveAttribute("data-invite", "true");
  await expect(trayOf(page, "Claude Builder").locator(".dictationReady")).toHaveCount(0);
});

test("Esc during a download or a send keeps the tray in sight", async ({ page }) => {
  await reloadWithVoice(page, { installed: false });
  await openAgents(page, ["Claude Code"]);
  const tray = trayOf(page, "Claude Builder");
  const terminal = paneNamed(page, "Claude Builder").locator(".xterm-helper-textarea");
  await micOf(page, "Claude Builder").click();
  await tray.getByRole("button", { name: "Download" }).click();
  await expect(tray.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tray.getByRole("progressbar")).toBeVisible();
  await expect(terminal).toBeFocused();
  await page.evaluate(() => (window as any).appTest.voice.finishInstall());
  await expect(tray.locator(".dictationReady")).toBeVisible();

  await dictate(page, "Claude Builder", "Hola.");
  await setVoice(page, { submitDelayMs: 1500 });
  await draftOf(page, "Claude Builder").press("Enter");
  await expect(statusOf(page, "Claude Builder")).toHaveText("Sending…");
  await page.keyboard.press("Escape");
  await expect(statusOf(page, "Claude Builder")).toHaveText("Sending…");
  await expect(terminal).toBeFocused();
  await expect(tray).toHaveCount(0, { timeout: 5_000 });
  await expect(terminal).toBeFocused();
});

test("Esc after Enter while finishing keeps a failed send visible", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const tray = trayOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await page.keyboard.press("Enter"); // finishes, and sends once the last words are in
  await expect(statusOf(page, "Claude Builder")).toHaveText("Finishing…");
  await page.keyboard.press("Escape");
  // The send is still coming: the tray stays where its outcome will show.
  await expect(tray).toHaveCount(1);
  const asking = "Claude Builder is asking you something in its pane. Answer it first; your text stays here.";
  await setVoice(page, { failSubmit: asking });
  await emit(page, finished(session));
  await expect(tray.getByRole("alert")).toHaveText(asking);
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola.");
  await expect(micOf(page, "Claude Builder")).toBeEnabled();
});

test("Enter during an IME composition does not send", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  await dictate(page, "Claude Builder", "Hola.");
  const enter = (composing: boolean) => draftOf(page, "Claude Builder").evaluate((element, isComposing) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing, bubbles: true, cancelable: true }));
  }, composing);
  await enter(true);
  await page.waitForTimeout(300);
  expect((await voice(page)).submitted).toEqual([]);
  await enter(false);
  await expect.poll(async () => (await voice(page)).submitted).toEqual([{ id, text: "Hola." }]);
});

test("a voice process that cannot start says why on the pane that waits", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const tray = trayOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await expect(statusOf(page, "Claude Builder")).toHaveText("Loading voice model…");
  // The host reports a launch failure without a session, then that the process stopped.
  await emit(page, { event: "error", session: null, message: "Dictation could not start: the voice process did not launch." });
  await emit(page, { event: "status", state: "stopped" });
  await expect(tray.getByRole("alert")).toHaveText("Dictation could not start: the voice process did not launch.");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(mic).toBeEnabled();
  await expect.poll(async () => (await voice(page)).cancelled).toEqual([session]);
});

test("the mic waits while the last words are finished", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await mic.click();
  await expect(mic).toBeDisabled();
  await expect(mic).toHaveAttribute("title", "Finishing…");
  await emit(page, finished(session));
  await expect(mic).toBeEnabled();
  await expect(mic).toHaveAttribute("title", "Start dictation");
});

test("an agent asking a question keeps the text", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const mic = micOf(page, "Claude Builder");
  const tray = trayOf(page, "Claude Builder");
  const draft = draftOf(page, "Claude Builder");
  await dictate(page, "Claude Builder", "Hola.");
  const asking = "Claude Builder is asking you something in its pane. Answer it first; your text stays here.";
  await setVoice(page, { failSubmit: asking });
  await page.keyboard.press("Enter");
  await expect(tray.getByRole("alert")).toHaveText(asking);
  await expect(draft).toHaveValue("Hola.");
  await expect(draft).not.toHaveAttribute("readonly", "");
  await expect(mic).toBeEnabled();
  await expect(mic).toHaveAttribute("aria-pressed", "false");

  // A submit that throws outright leaves the pane the same way: the text kept and the mic free.
  await setVoice(page, { failSubmit: null, throwSubmit: "The pane went away." });
  await draft.press("Enter");
  await expect(tray.getByRole("alert")).toHaveText("The pane went away.");
  await expect(draft).toHaveValue("Hola.");
  await expect(mic).toBeEnabled();

  // Once answered, Enter sends it.
  await setVoice(page, { throwSubmit: null });
  await draft.press("Enter");
  await expect(tray).toHaveCount(0);
  expect((await voice(page)).submitted).toEqual([{ id, text: "Hola." }, { id, text: "Hola." }, { id, text: "Hola." }]);
});

test("a voice process error keeps the draft and mutes", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const tray = trayOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await emit(page, provisional(session, "y esto también"));
  await emit(page, { event: "error", session, message: "Dictation fell behind and stopped." });
  await expect(tray.getByRole("alert")).toHaveText("Dictation fell behind and stopped.");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola. y esto también");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  // The microphone closes and the session is dropped.
  await expect.poll(async () => (await voice(page)).cancelled).toEqual([session]);
  const stopped = await audioOf(page, session);
  await page.waitForTimeout(400);
  expect(await audioOf(page, session)).toBe(stopped);

  // The voice process ending stops a pane that is listening the same way.
  const next = await startDictation(page, "Claude Builder");
  await expect(tray.getByRole("alert")).toHaveCount(0);
  await emit(page, final(next, "Otra."));
  await expect.poll(() => audioOf(page, next)).toBeGreaterThan(0);
  await emit(page, { event: "status", state: "stopped" });
  await expect(tray.getByRole("alert")).toHaveText("Dictation stopped: the voice process ended.");
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola. y esto también Otra.");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await voice(page)).cancelled).toEqual([session, next]);
  const after = await audioOf(page, next);
  await page.waitForTimeout(400);
  expect(await audioOf(page, next)).toBe(after);
  expect((await voice(page)).submitted).toEqual([]);
});

test("a blocked microphone says where to turn it on and keeps the draft", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const mic = micOf(page, "Claude Builder");
  const tray = trayOf(page, "Claude Builder");
  await dictate(page, "Claude Builder", "Hola.");
  // Windows refuses the microphone to desktop apps.
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
  });
  const session = await startDictation(page, "Claude Builder");
  await expect(tray.getByRole("alert")).toHaveText(
    "Windows is blocking the microphone for desktop apps. Turn it on in Settings › Privacy & security › Microphone.",
  );
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(mic).toBeEnabled();
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Hola.");
  // The session that was started for it is dropped, and it never got audio.
  await expect.poll(async () => (await voice(page)).cancelled).toEqual([session]);
  expect(await audioOf(page, session)).toBe(0);
});

test("closing a listening pane cancels its dictation", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await expect.poll(() => audioOf(page, session)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Close Claude Builder" }).click();
  await page.getByRole("button", { name: "Confirm closing Claude Builder" }).click();
  await expect(paneNamed(page, "Claude Builder")).toHaveCount(0);
  await expect.poll(async () => (await voice(page)).cancelled).toEqual([session]);
  // Cancelled, not finished: nothing of it is wanted any more.
  expect((await voice(page)).finished).toEqual([]);
  const stopped = await audioOf(page, session);
  await page.waitForTimeout(400);
  expect(await audioOf(page, session)).toBe(stopped);
});

const LONG = "Esta es una frase bastante larga para que el texto dictado ocupe varias líneas dentro de la caja.";
const heightOf = async (page: Page, selector: ReturnType<Page["locator"]>) => (await selector.boundingBox())!.height;

test("the tray holds still while dictating, so the terminal never reflows (Ruling 48)", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const tray = trayOf(page, "Claude Builder");
  const draft = draftOf(page, "Claude Builder");
  const terminal = paneNamed(page, "Claude Builder").locator(".embeddedTerminalMount");
  const line = tray.locator(".dictationProvisional");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await expect(statusOf(page, "Claude Builder")).toContainText("Listening");
  const before = { tray: await heightOf(page, tray), terminal: await heightOf(page, terminal), draft: await heightOf(page, draft) };
  for (let turn = 1; turn <= 14; turn += 1) {
    await emit(page, provisional(session, `${LONG} `.repeat(turn % 3 + 1).trim()));
    await emit(page, final(session, `${turn}. ${LONG}`));
  }
  await expect(draft).toHaveValue(new RegExp(`^1\\. .*14\\. ${LONG}$`));
  expect({ tray: await heightOf(page, tray), terminal: await heightOf(page, terminal), draft: await heightOf(page, draft) }).toEqual(before);
  // The box scrolls to the newest words instead of growing.
  expect(await draft.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2)).toBe(true);
  // A long provisional keeps its two lines and gives up its start.
  await emit(page, provisional(session, `${LONG} `.repeat(6).trim()));
  await expect(line).toHaveText(/^…/);
  await expect(line).toHaveText(/dentro de la caja\.$/);
  expect(await heightOf(page, tray)).toBe(before.tray);
  expect(await heightOf(page, terminal)).toBe(before.terminal);

  // Stopped, the box may grow again, up to six lines.
  await micOf(page, "Claude Builder").click();
  await emit(page, finished(session));
  await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
  await expect.poll(() => heightOf(page, draft)).toBeGreaterThan(before.draft);
  const lines = await draft.evaluate((element) => (element.clientHeight - 12) / parseFloat(getComputedStyle(element).lineHeight));
  expect(Math.round(lines)).toBe(6);
});

test("a crowded grid keeps the tray within half its pane, footer in view (Ruling 48)", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex", "Gemini", "OpenCode", "Grok", "Hermes", "Shell", "Shell"]);
  const pane = paneNamed(page, "Claude Builder");
  const tray = trayOf(page, "Claude Builder");
  const send = tray.getByRole("button", { name: /^Send/ });
  const paneBox = (await pane.boundingBox())!;
  expect(paneBox.height).toBeLessThan(260);
  const fits = async () => {
    const trayBox = (await tray.boundingBox())!;
    const sendBox = (await send.boundingBox())!;
    expect(trayBox.height).toBeLessThanOrEqual(paneBox.height / 2 + 1);
    expect(sendBox.y).toBeGreaterThanOrEqual(trayBox.y);
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(trayBox.y + trayBox.height);
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(paneBox.y + paneBox.height);
    // Nothing covers it: no neighbouring pane slides over this pane's foot.
    expect(await send.evaluate((button) => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
  };
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  for (let turn = 1; turn <= 4; turn += 1) await emit(page, final(session, `${turn}. ${LONG}`));
  await emit(page, provisional(session, `${LONG} ${LONG}`));
  await expect(statusOf(page, "Claude Builder")).toContainText("Listening");
  await expect(send).toBeVisible();
  await fits();
  await micOf(page, "Claude Builder").click();
  await emit(page, finished(session));
  await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
  await fits();
  await setVoice(page, { failSubmit: "Claude Builder is asking you something in its pane. Answer it first; your text stays here." });
  await draftOf(page, "Claude Builder").press("Enter");
  await expect(tray.getByRole("alert")).toBeVisible();
  await fits();
});

test("screenshots: a crowded grid with dictation in classic and daylight", async ({ page }) => {
  for (const theme of ["classic", "daylight"]) {
    await page.evaluate((value) => localStorage.setItem("context-workspace:uiTheme", value), theme);
    await reloadWithVoice(page, { installed: true });
    await openAgents(page, ["Claude Code", "Codex", "Gemini", "OpenCode", "Grok", "Hermes", "Shell", "Shell"]);
    await page.evaluate(() => document.fonts.ready);
    const session = await startDictation(page, "Claude Builder");
    await emit(page, ready);
    for (let turn = 1; turn <= 3; turn += 1) await emit(page, final(session, `${turn}. ${LONG}`));
    await emit(page, provisional(session, `${LONG} ${LONG}`));
    await page.waitForTimeout(600);
    await page.mouse.move(640, 790);
    await page.screenshot({ path: `${SHOTS}/crowded-${theme}.png`, animations: "disabled" });
    await paneNamed(page, "Claude Builder").screenshot({ path: `${SHOTS}/crowded-pane-${theme}.png`, animations: "disabled" });
    await micOf(page, "Claude Builder").click();
    await emit(page, finished(session));
    await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
    await page.mouse.move(640, 790);
    await paneNamed(page, "Claude Builder").screenshot({ path: `${SHOTS}/crowded-muted-pane-${theme}.png`, animations: "disabled" });
  }
});

// Screenshots to look at, not compared: saved outside the repository.
test("screenshots: dictation tray in classic and daylight", async ({ page }) => {
  for (const theme of ["classic", "daylight"]) {
    await page.evaluate((value) => localStorage.setItem("context-workspace:uiTheme", value), theme);
    await reloadWithVoice(page, { installed: true });
    await openAgents(page, ["Claude Code", "Codex"]);
    await page.evaluate(() => document.fonts.ready);
    const claude = paneNamed(page, "Claude Builder");

    await micOf(page, "Claude Builder").click();
    await expect(statusOf(page, "Claude Builder")).toHaveText("Loading voice model…");
    await page.screenshot({ path: `${SHOTS}/loading-${theme}.png`, animations: "disabled" });
    const session = (await voice(page)).started[0];
    await emit(page, ready);
    await emit(page, final(session, "Revisa el componente de la caja de dictado y comprueba que el texto se lee bien en los dos temas."));
    await emit(page, provisional(session, "y después ejecuta las pruebas"));
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${SHOTS}/listening-${theme}.png`, animations: "disabled" });
    await claude.screenshot({ path: `${SHOTS}/listening-pane-${theme}.png`, animations: "disabled" });

    await micOf(page, "Claude Builder").click();
    await emit(page, finished(session));
    await expect(statusOf(page, "Claude Builder")).toHaveText("Dictation · muted");
    await claude.screenshot({ path: `${SHOTS}/muted-pane-${theme}.png`, animations: "disabled" });

    await setVoice(page, { failSubmit: "Claude Builder is asking you something in its pane. Answer it first; your text stays here." });
    await page.keyboard.press("Enter");
    await expect(trayOf(page, "Claude Builder").getByRole("alert")).toBeVisible();
    await claude.screenshot({ path: `${SHOTS}/error-pane-${theme}.png`, animations: "disabled" });

    await page.keyboard.press("Escape");
    await expect(micOf(page, "Claude Builder")).toHaveAttribute("data-draft", "true");
    await page.mouse.move(640, 790);
    await claude.locator(".terminalChrome").screenshot({ path: `${SHOTS}/draft-dot-${theme}.png`, animations: "disabled" });

    await reloadWithVoice(page, { installed: false });
    await openAgents(page, ["Claude Code", "Codex"]);
    await page.evaluate(() => document.fonts.ready);
    await micOf(page, "Claude Builder").click();
    await expect(trayOf(page, "Claude Builder").getByRole("button", { name: "Download" })).toBeVisible();
    await paneNamed(page, "Claude Builder").screenshot({ path: `${SHOTS}/download-pane-${theme}.png`, animations: "disabled" });
    await trayOf(page, "Claude Builder").getByRole("button", { name: "Download" }).click();
    await page.evaluate(() => (window as any).appTest.voice.emitProgress({ done: 1_380_000_000, total: 3_643_998_598, file: "model.bin" }));
    await expect(trayOf(page, "Claude Builder").getByRole("progressbar")).toHaveAttribute("aria-valuenow", "37");
    await page.mouse.move(640, 790);
    await paneNamed(page, "Claude Builder").screenshot({ path: `${SHOTS}/progress-pane-${theme}.png`, animations: "disabled" });
    await page.evaluate(() => (window as any).appTest.voice.finishInstall());
    await expect(trayOf(page, "Claude Builder").locator(".dictationNotice")).toHaveCount(0);
    await paneNamed(page, "Claude Builder").screenshot({ path: `${SHOTS}/installed-pane-${theme}.png`, animations: "disabled" });
  }
});

// ── Chat view ─────────────────────────────────────────────────────────────────────────────────────────────────
// In chat view the dictated text goes into the chat's composer, a strip above the composer says what dictation is
// doing, and a composer that holds dictated text only goes out through the guarded submit, after Enter or Send.
const composerOf = (page: Page, title: string) => paneNamed(page, title).getByRole("textbox", { name: `Message ${title}` });
const chatSendOf = (page: Page, title: string) => paneNamed(page, title).getByRole("button", { name: "Send message" });
const chatFormOf = (page: Page, title: string) => paneNamed(page, title).locator("form.embeddedChatComposer");
const stripOf = (page: Page, title: string) => paneNamed(page, title).locator(".dictationStrip");
const stripStatusOf = (page: Page, title: string) => stripOf(page, title).locator(".dictationStatus");
// What the pane's terminal was sent by the typed path (writePromptSequence and friends).
const writtenTo = (page: Page, id: string) => page.evaluate((paneId) => (window as any).appTest.terminalIo.written
  .filter((entry: { id: string }) => entry.id === paneId).map((entry: { data: string }) => entry.data).join(""), id);
const boxOf = async (locator: ReturnType<Page["locator"]>) => {
  const box = (await locator.boundingBox())!;
  return { x: box.x, y: box.y, width: box.width, height: box.height };
};

// Agent panes show their chat view from the next load on.
async function useChatView(page: Page) {
  await page.evaluate(() => localStorage.setItem("context-workspace:interfaceMode", "chat"));
  await page.reload();
  await expect(sidebar(page)).toBeVisible();
}

test("chat mode sends dictated drafts through the guarded path", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  const strip = stripOf(page, "Claude Builder");
  const status = stripStatusOf(page, "Claude Builder");
  await expect(composer).toBeVisible();
  // Muted, there is no strip; the terminal view's tray is never in the chat view.
  await expect(strip).toHaveCount(0);

  const session = await startDictation(page, "Claude Builder");
  await expect(status).toHaveText("Loading voice model…");
  // The keyboard goes to the composer, so Enter sends instead of pressing the mic again.
  await expect(composer).toBeFocused();
  await emit(page, ready);
  await expect(status).toContainText("Listening");
  await expect(status).toContainText(/\d:\d\d/);
  await expect(strip.locator(".dictationMeter")).toBeVisible();
  await emit(page, provisional(session, "hola qué tal"));
  await expect(strip.locator(".dictationProvisional")).toHaveText("hola qué tal");
  await expect(composer).toHaveValue("");
  await emit(page, final(session, "Hola, ¿qué tal?"));
  await expect(composer).toHaveValue("Hola, ¿qué tal?");
  await expect(strip.locator(".dictationProvisional")).toHaveText("");
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);

  // Enter stops listening and waits for the last words before anything goes out.
  await composer.press("Enter");
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  await expect(micOf(page, "Claude Builder")).toHaveAttribute("aria-pressed", "false");
  await expect(status).toHaveText("Finishing…");
  await page.waitForTimeout(300);
  expect((await voice(page)).submitted).toEqual([]);
  await emit(page, final(session, "Adiós."));
  await emit(page, finished(session));
  await expect.poll(async () => (await voice(page)).submitted).toEqual([{ id, text: "Hola, ¿qué tal? Adiós." }]);
  // Sent: in the conversation like a typed message, the composer empty and the strip gone.
  await expect(paneNamed(page, "Claude Builder").locator(".chatBubble.user pre")).toHaveText("Hola, ¿qué tal? Adiós.");
  await expect(composer).toHaveValue("");
  await expect(strip).toHaveCount(0);
  await expect(composer).toBeFocused();
  // Only through the guarded submit: none of it was typed into the terminal.
  expect(await writtenTo(page, id)).not.toContain("Hola");
  await page.waitForTimeout(300);
  expect((await voice(page)).submitted).toHaveLength(1);
});

test("chat mode Send button also waits and uses the guarded path", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  const send = chatSendOf(page, "Claude Builder");
  await expect(send).toBeDisabled();
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  // While it listens, Send finishes first, even before any text has landed.
  await expect(send).toBeEnabled();
  await emit(page, final(session, "Revisa las pruebas."));
  await expect(composer).toHaveValue("Revisa las pruebas.");
  await send.click();
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  // Waiting for the last words: nothing can be sent twice meanwhile.
  await expect(send).toBeDisabled();
  await page.waitForTimeout(300);
  expect((await voice(page)).submitted).toEqual([]);
  await emit(page, final(session, "Y el build."));
  await emit(page, finished(session));
  await expect.poll(async () => (await voice(page)).submitted).toEqual([{ id, text: "Revisa las pruebas. Y el build." }]);
  await expect(composer).toHaveValue("");
  expect(await writtenTo(page, id)).not.toContain("Revisa");
});

test("a guarded chat send that fails keeps the text and unlocks the composer", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  const alert = paneNamed(page, "Claude Builder").getByRole("alert");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await micOf(page, "Claude Builder").click();
  await emit(page, finished(session));
  await expect(stripOf(page, "Claude Builder")).toHaveCount(0);
  await expect(composer).toHaveValue("Hola.");

  const asking = "Claude Builder is asking you something in its pane. Answer it first; your text stays here.";
  await setVoice(page, { failSubmit: asking });
  await composer.press("Enter");
  await expect(alert).toHaveText(asking);
  await expect(composer).toHaveValue("Hola.");
  await expect(composer).toBeEnabled();
  await expect(composer).toBeFocused();
  await expect(micOf(page, "Claude Builder")).toBeEnabled();
  // A submit that throws outright leaves it the same way.
  await setVoice(page, { failSubmit: null, throwSubmit: "The pane went away." });
  await composer.press("Enter");
  await expect(alert).toHaveText("The pane went away.");
  await expect(composer).toHaveValue("Hola.");
  await expect(composer).toBeEnabled();

  // Corrected by hand it is still dictated text, so it still goes through the guarded submit.
  await composer.press("End");
  await page.keyboard.type(" Gracias.");
  await setVoice(page, { throwSubmit: null });
  await composer.press("Enter");
  await expect.poll(async () => (await voice(page)).submitted).toEqual([
    { id, text: "Hola." }, { id, text: "Hola." }, { id, text: "Hola. Gracias." },
  ]);
  await expect(composer).toHaveValue("");
  await expect(alert).toHaveCount(0);
  expect(await writtenTo(page, id)).not.toContain("Gracias");
});

test("a voice process that never finishes does not keep the chat composer locked", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const composer = composerOf(page, "Claude Builder");
  await page.clock.install();
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await composer.press("Enter");
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  await expect(composer).toBeDisabled();
  // No finished ever comes: past the wait the send is given up, the text kept and the composer free.
  await page.clock.runFor(61_000);
  await expect(paneNamed(page, "Claude Builder").locator(".chatError")).toHaveText("The text was not sent.");
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveValue("Hola.");
  expect((await voice(page)).submitted).toEqual([]);
  // Once the pane does finish, Enter sends it.
  await emit(page, finished(session));
  await expect(stripOf(page, "Claude Builder")).toHaveCount(0);
  await composer.press("Enter");
  await expect.poll(async () => (await voice(page)).submitted).toHaveLength(1);
});

test("two finals in a row both land in the composer", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const pane = paneNamed(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  await composer.fill("Nota:");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  // Two finals in one task, then one more on its own: none of them overwrites another.
  await page.evaluate((id) => {
    const { voice: v } = (window as any).appTest;
    v.emit({ event: "final", session: id, text: "Primera frase." });
    v.emit({ event: "final", session: id, text: "Segunda frase." });
  }, session);
  await emit(page, final(session, "Tercera."));
  await expect(composer).toHaveValue("Nota: Primera frase. Segunda frase. Tercera.");

  // The terminal view has the tray, open while the pane listens, and it never repeats what the composer holds.
  await pane.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect(draftOf(page, "Claude Builder")).toHaveValue("");
  await emit(page, final(session, "Cuarta."));
  await expect(draftOf(page, "Claude Builder")).toHaveValue("Cuarta.");
  // Back in the chat, it moves into the composer and leaves the tray.
  await pane.getByRole("button", { name: "Back to chat" }).click();
  await expect(composer).toHaveValue("Nota: Primera frase. Segunda frase. Tercera. Cuarta.");
  await micOf(page, "Claude Builder").click();
  await emit(page, finished(session));
  await expect(stripOf(page, "Claude Builder")).toHaveCount(0);
  await pane.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect(trayOf(page, "Claude Builder")).toHaveCount(0);
  await expect(micOf(page, "Claude Builder")).not.toHaveAttribute("data-draft", "true");
  await pane.getByRole("button", { name: "Back to chat" }).click();
  await expect(composer).toHaveValue("Nota: Primera frase. Segunda frase. Tercera. Cuarta.");
  expect((await voice(page)).submitted).toEqual([]);
});

test("typed-only chat text keeps the normal path", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  await composer.fill("hola desde el teclado");
  await composer.press("Enter");
  await expect.poll(() => writtenTo(page, id)).toContain("hola desde el teclado");
  await expect(composer).toHaveValue("");
  expect((await voice(page)).submitted).toEqual([]);

  // Dictated text deleted and written again by hand is typed text again.
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Uno."));
  await expect(composer).toHaveValue("Uno.");
  await micOf(page, "Claude Builder").click();
  await emit(page, finished(session));
  await expect(stripOf(page, "Claude Builder")).toHaveCount(0);
  await composer.press("Control+A");
  await composer.press("Backspace");
  await page.keyboard.type("escrito a mano");
  await composer.press("Enter");
  await expect.poll(() => writtenTo(page, id)).toContain("escrito a mano");
  await expect(composer).toHaveValue("");
  expect((await voice(page)).submitted).toEqual([]);
});

test("chat mode keeps the words heard while the pane was hidden", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const composer = composerOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Uno."));
  await expect(composer).toHaveValue("Uno.");
  await page.getByRole("button", { name: "Minimize Claude Builder" }).click();
  await expect.poll(async () => (await voice(page)).finished).toEqual([session]);
  await emit(page, final(session, "Dos."));
  await emit(page, finished(session));
  await page.getByRole("button", { name: "Restore Claude Builder" }).click();
  await expect(composer).toHaveValue("Uno. Dos.");
  await expect(stripOf(page, "Claude Builder")).toHaveCount(0);
  expect((await voice(page)).submitted).toEqual([]);
});

test("a voice process error shows in the strip and the composer keeps the words", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const id = await paneIdOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  const strip = stripOf(page, "Claude Builder");
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  await emit(page, final(session, "Hola."));
  await emit(page, provisional(session, "y esto también"));
  await emit(page, { event: "error", session, message: "Dictation fell behind and stopped." });
  await expect(strip.getByRole("alert")).toHaveText("Dictation fell behind and stopped.");
  await expect(composer).toHaveValue("Hola. y esto también");
  await expect(micOf(page, "Claude Builder")).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await voice(page)).cancelled).toEqual([session]);
  // Sending what was kept clears the error.
  await composer.press("Enter");
  await expect.poll(async () => (await voice(page)).submitted).toEqual([{ id, text: "Hola. y esto también" }]);
  await expect(strip).toHaveCount(0);
  await expect(composer).toHaveValue("");
});

test("chat mode asks before downloading, in the strip", async ({ page }) => {
  await reloadWithVoice(page, { installed: false });
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const strip = stripOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  await micOf(page, "Claude Builder").click();
  await expect(strip.locator(".dictationNotice p")).toHaveText(
    "Dictation needs a one-time download of about 3.6 GB (speech model and NVIDIA libraries). "
      + "It is saved in C:\\Users\\athena\\.athena-fork\\voice and never leaves this computer.",
  );
  // Cancel downloads nothing; the strip goes and the keyboard waits in the composer.
  await strip.getByRole("button", { name: "Cancel" }).click();
  await expect(strip).toHaveCount(0);
  await expect(composer).toBeFocused();
  expect((await voice(page)).installCalls).toBe(0);

  await micOf(page, "Claude Builder").click();
  await strip.getByRole("button", { name: "Download" }).click();
  await expect(strip.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.evaluate(() => (window as any).appTest.voice.emitProgress({ done: 911_000_000, total: 3_643_998_598, file: "model.bin" }));
  await expect(strip.locator(".dictationNotice p")).toHaveText("Downloading voice components… 25% (911 MB of 3.6 GB)");
  await expect(strip.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
  await page.evaluate(() => (window as any).appTest.voice.finishInstall());
  await expect(strip.locator(".dictationReady")).toHaveText("Voice is ready. Click the mic to start.");
  expect((await voice(page)).started).toEqual([]);
  await startDictation(page, "Claude Builder");
  await expect(strip.locator(".dictationReady")).toHaveCount(0);
  await expect(stripStatusOf(page, "Claude Builder")).toHaveText("Loading voice model…");
});

test("the chat strip holds still while dictating, so the form never moves", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const strip = stripOf(page, "Claude Builder");
  const form = chatFormOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  const line = strip.locator(".dictationProvisional");
  const idle = await boxOf(form);
  const session = await startDictation(page, "Claude Builder");
  await expect(stripStatusOf(page, "Claude Builder")).toHaveText("Loading voice model…");
  // At the click the strip opens above the form, and the composer takes room for three lines once; the form's foot
  // stays where it was.
  const formBefore = await boxOf(form);
  expect({ x: formBefore.x, width: formBefore.width, bottom: formBefore.y + formBefore.height })
    .toEqual({ x: idle.x, width: idle.width, bottom: idle.y + idle.height });
  const composerLines = await composer.evaluate((element) =>
    (element.clientHeight - 18) / parseFloat(getComputedStyle(element).lineHeight));
  expect(Math.round(composerLines)).toBe(3);
  const stripBefore = await boxOf(strip);
  await emit(page, ready);
  await expect(stripStatusOf(page, "Claude Builder")).toContainText("Listening");
  for (let turn = 1; turn <= 12; turn += 1) {
    await emit(page, provisional(session, `${LONG} `.repeat(turn % 3 + 1).trim()));
    await emit(page, final(session, `${turn}. ${LONG}`));
  }
  await expect(composer).toHaveValue(new RegExp(`^1\\. .*12\\. ${LONG}$`));
  await emit(page, { event: "status", state: "ready", device: "cpu" });
  await expect(strip.getByText("CPU mode (slower)")).toBeVisible();
  expect({ strip: await boxOf(strip), form: await boxOf(form) }).toEqual({ strip: stripBefore, form: formBefore });
  // The composer scrolls to the newest words instead of growing.
  expect(await composer.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2)).toBe(true);
  // A long provisional keeps its lines and gives up its start.
  await emit(page, provisional(session, `${LONG} `.repeat(6).trim()));
  await expect(line).toHaveText(/^…/);
  await expect(line).toHaveText(/dentro de la caja\.$/);
  expect({ strip: await boxOf(strip), form: await boxOf(form) }).toEqual({ strip: stripBefore, form: formBefore });

  // Stopped: the strip goes and the composer may grow again to show the text, up to its cap.
  const composerDictating = (await boxOf(composer)).height;
  await micOf(page, "Claude Builder").click();
  await expect(stripStatusOf(page, "Claude Builder")).toHaveText("Finishing…");
  expect(await boxOf(form)).toEqual(formBefore);
  await emit(page, finished(session));
  await expect(strip).toHaveCount(0);
  await expect.poll(async () => (await boxOf(composer)).height).toBeGreaterThan(composerDictating);
  expect((await boxOf(composer)).height).toBeLessThanOrEqual(160);
});

test("a crowded grid keeps the chat composer and Send in view while dictating", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code", "Codex", "Gemini", "OpenCode", "Grok", "Hermes", "Shell", "Shell"]);
  const pane = paneNamed(page, "Claude Builder");
  const send = chatSendOf(page, "Claude Builder");
  const composer = composerOf(page, "Claude Builder");
  const paneBox = await boxOf(pane);
  expect(paneBox.height).toBeLessThan(260);
  const inView = async (locator: ReturnType<Page["locator"]>) => {
    const box = await boxOf(locator);
    expect(box.y).toBeGreaterThanOrEqual(paneBox.y);
    expect(box.y + box.height).toBeLessThanOrEqual(paneBox.y + paneBox.height);
    // Nothing covers it.
    expect(await locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  };
  const idle = await boxOf(chatFormOf(page, "Claude Builder"));
  const session = await startDictation(page, "Claude Builder");
  await emit(page, ready);
  for (let turn = 1; turn <= 4; turn += 1) await emit(page, final(session, `${turn}. ${LONG}`));
  await emit(page, provisional(session, `${LONG} ${LONG}`));
  await expect(stripStatusOf(page, "Claude Builder")).toContainText("Listening");
  await page.waitForTimeout(300);
  await page.mouse.move(640, 790);
  await pane.screenshot({ path: `${SHOTS}/chat-crowded-pane.png`, animations: "disabled" });
  await inView(send);
  await inView(composer);
  await inView(stripStatusOf(page, "Claude Builder"));
  // A short pane gives no extra room to the composer: the form stays as it was.
  expect(await boxOf(chatFormOf(page, "Claude Builder"))).toEqual(idle);
  await emit(page, { event: "error", session, message: "Dictation fell behind and stopped." });
  await expect(stripOf(page, "Claude Builder").getByRole("alert")).toBeVisible();
  await pane.screenshot({ path: `${SHOTS}/chat-crowded-error-pane.png`, animations: "disabled" });
  // Muted, the composer fits its text again, within the room left: the error, the composer and Send all show.
  await inView(stripOf(page, "Claude Builder").getByRole("alert"));
  await inView(composer);
  await inView(send);
});

// ── Settings › Dictation ──────────────────────────────────────────────────────────────────────────────────────
const settingsNav = (page: Page) => page.getByRole("navigation", { name: "Settings sections" });
async function openDictationSettings(page: Page) {
  await rooms(page).getByRole("button", { name: "Settings" }).click();
  await settingsNav(page).getByRole("button", { name: "Dictation" }).click();
  await expect(page.getByRole("heading", { name: "Dictation", level: 2 })).toBeVisible();
}

test("settings corrections reach the voice process", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  await openDictationSettings(page);
  await expect(page.getByText("Microphone, corrections and voice components")).toBeVisible();
  const heard = page.getByRole("textbox", { name: "Heard" });
  const write = page.getByRole("textbox", { name: "Write" });
  const add = page.getByRole("main").getByRole("button", { name: "Add", exact: true });
  const list = page.getByRole("list", { name: "Corrections" });
  await expect(add).toBeDisabled();
  await heard.fill("clod");
  await write.fill("Claude");
  await add.click();
  await expect(heard).toHaveValue("");
  await expect(write).toHaveValue("");
  await expect(heard).toBeFocused();
  // Enter in either box adds as well.
  await heard.fill("get hub");
  await write.fill("GitHub");
  await write.press("Enter");
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByRole("listitem").nth(0)).toContainText("clod");
  await expect(list.getByRole("listitem").nth(0)).toContainText("Claude");
  // Nothing of them goes through preferences:set, whose arguments the IPC breadcrumb file previews [C1].
  const breadcrumbs = JSON.stringify(await page.evaluate(() => (window as any).appTest.preferenceBreadcrumbs));
  for (const text of ["clod", "Claude", "get hub", "GitHub", "dictation"]) expect(breadcrumbs).not.toContain(text);

  // The next start carries them to the voice process.
  await rooms(page).getByRole("button", { name: "Command Room" }).click();
  let session = await startDictation(page, "Claude Builder");
  expect((await voice(page)).corrections).toEqual([[["clod", "Claude"], ["get hub", "GitHub"]]]);
  await micOf(page, "Claude Builder").click();
  await emit(page, finished(session));

  // Removing one is seen by the next start too.
  await openDictationSettings(page);
  await list.getByRole("listitem").filter({ hasText: "clod" }).getByRole("button", { name: "Remove" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await rooms(page).getByRole("button", { name: "Command Room" }).click();
  session = await startDictation(page, "Claude Builder");
  expect((await voice(page)).corrections.at(-1)).toEqual([["get hub", "GitHub"]]);
  await micOf(page, "Claude Builder").click();
  await emit(page, finished(session));

  // They are kept with the other settings: a reload still has them.
  await page.reload();
  await expect(sidebar(page)).toBeVisible();
  await openAgents(page, ["Claude Code"]);
  await startDictation(page, "Claude Builder");
  expect((await voice(page)).corrections).toEqual([[["get hub", "GitHub"]]]);
});

test("the microphone chosen in settings is the one dictation opens", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  // One dictation first, so the browser lists its microphones with their ids, as Athena's window does.
  await dictate(page, "Claude Builder", "Hola.");
  await openDictationSettings(page);
  const select = page.getByRole("combobox", { name: "Microphone" });
  await expect(select).toHaveValue("");
  await expect(select.locator("option").first()).toHaveText("System default");
  await expect.poll(() => select.locator("option").count()).toBeGreaterThan(1);
  const deviceId = (await select.locator("option").nth(1).getAttribute("value"))!;
  expect(deviceId).not.toBe("");
  await select.selectOption(deviceId);
  // Kept like the corrections, out of preferences:set and so out of the IPC breadcrumb file.
  expect(JSON.stringify(await page.evaluate(() => (window as any).appTest.preferenceBreadcrumbs))).not.toContain("dictation");
  await rooms(page).getByRole("button", { name: "Command Room" }).click();
  await page.evaluate(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    (window as any).microphones = [];
    navigator.mediaDevices.getUserMedia = (constraints) => {
      const audio = (constraints?.audio ?? {}) as MediaTrackConstraints;
      (window as any).microphones.push((audio.deviceId as ConstrainDOMStringParameters | undefined)?.exact ?? null);
      return real(constraints);
    };
  });
  const session = await startDictation(page, "Claude Builder");
  await expect.poll(() => page.evaluate(() => (window as any).microphones)).toEqual([deviceId]);
  await micOf(page, "Claude Builder").click();
  await expect.poll(async () => (await voice(page)).finished).toContain(session);
  await emit(page, finished(session));

  // Back to the system default: no device is asked for.
  await openDictationSettings(page);
  await page.getByRole("combobox", { name: "Microphone" }).selectOption("");
  await rooms(page).getByRole("button", { name: "Command Room" }).click();
  await startDictation(page, "Claude Builder");
  await expect.poll(() => page.evaluate(() => (window as any).microphones)).toEqual([deviceId, null]);
});

test("settings show the voice components and remove them", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  await openDictationSettings(page);
  const row = page.locator(".settingsRow", { hasText: "Voice components" });
  await expect(row).toContainText("Installed · 3.9 GB");
  await expect(row).toContainText("C:\\Users\\athena\\.athena-fork\\voice");
  // A removal that fails says what is in the way, and nothing changes.
  const refusal = "Could not remove model/model.bin (EBUSY). Close any program using it and try again.";
  await setVoice(page, { failRemove: refusal });
  await row.getByRole("button", { name: "Remove" }).click();
  await expect(row.getByRole("alert")).toHaveText(refusal);
  await expect(row).toContainText("Installed · 3.9 GB");
  await setVoice(page, { failRemove: null });
  await row.getByRole("button", { name: "Remove" }).click();
  await expect(row).toContainText("Not installed");
  await expect(row.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await expect(row.getByRole("alert")).toHaveCount(0);
  expect((await voice(page)).removeCalls).toBe(2);
  // The mic knows at once: it asks for the download again instead of starting.
  await rooms(page).getByRole("button", { name: "Command Room" }).click();
  await micOf(page, "Claude Builder").click();
  await expect(trayOf(page, "Claude Builder").getByRole("button", { name: "Download" })).toBeVisible();
  expect((await voice(page)).started).toEqual([]);

  // Outside Windows there is nothing to set up.
  await reloadWithVoice(page, { supported: false });
  await openAgents(page, ["Claude Code"]);
  await openDictationSettings(page);
  await expect(page.getByText("Dictation is available on Windows only.")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Microphone" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
});

test("screenshots: chat strip and Dictation settings in classic and daylight", async ({ page }) => {
  for (const theme of ["classic", "daylight"]) {
    await page.evaluate((value) => {
      localStorage.setItem("context-workspace:uiTheme", value);
      localStorage.setItem("context-workspace:interfaceMode", "chat");
      localStorage.setItem("context-workspace:dictationCorrections", JSON.stringify([["clod", "Claude"], ["get hub", "GitHub"]]));
    }, theme);
    await reloadWithVoice(page, { installed: true });
    await openAgents(page, ["Claude Code", "Codex"]);
    await page.evaluate(() => document.fonts.ready);
    const pane = paneNamed(page, "Claude Builder");
    const id = await paneIdOf(page, "Claude Builder");
    await page.evaluate((paneId) => (window as any).appTest.emitOutput(paneId,
      "Claude Code\r\n\r\n> Revisa el componente de la caja de dictado.\r\n\r\nHecho: el texto se lee bien en los dos temas.\r\n"), id);

    const session = await startDictation(page, "Claude Builder");
    await emit(page, ready);
    await emit(page, final(session, "Revisa el componente de la franja de dictado y comprueba que no mueve el formulario."));
    await emit(page, provisional(session, "y después ejecuta las pruebas"));
    await page.waitForTimeout(600);
    await page.mouse.move(640, 790);
    await page.screenshot({ path: `${SHOTS}/chat-listening-${theme}.png`, animations: "disabled" });
    await pane.screenshot({ path: `${SHOTS}/chat-listening-pane-${theme}.png`, animations: "disabled" });

    await micOf(page, "Claude Builder").click();
    await expect(stripStatusOf(page, "Claude Builder")).toHaveText("Finishing…");
    await page.mouse.move(640, 790);
    await pane.screenshot({ path: `${SHOTS}/chat-finishing-pane-${theme}.png`, animations: "disabled" });
    await emit(page, finished(session));
    await expect(stripOf(page, "Claude Builder")).toHaveCount(0);
    await pane.screenshot({ path: `${SHOTS}/chat-muted-pane-${theme}.png`, animations: "disabled" });

    const next = await startDictation(page, "Claude Builder");
    await emit(page, final(next, "Y esto también."));
    await emit(page, { event: "error", session: next, message: "Dictation fell behind and stopped." });
    await expect(stripOf(page, "Claude Builder").getByRole("alert")).toBeVisible();
    await page.mouse.move(640, 790);
    await pane.screenshot({ path: `${SHOTS}/chat-error-pane-${theme}.png`, animations: "disabled" });

    await openDictationSettings(page);
    await page.evaluate(() => document.fonts.ready);
    await page.mouse.move(640, 790);
    await page.screenshot({ path: `${SHOTS}/settings-dictation-${theme}.png`, animations: "disabled" });
  }
});

test("a guarded chat delivery belongs to the pane across a terminal round trip", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const title = "Claude Builder";
  const pane = paneNamed(page, title);
  const composer = composerOf(page, title);
  await page.clock.install();
  await setVoice(page, { submitDelayMs: 20_000 });
  const session = await startDictation(page, title);
  await emit(page, ready);
  await emit(page, final(session, "Primera."));
  await composer.press("Enter");
  await emit(page, finished(session));
  await expect.poll(async () => (await voice(page)).submitted).toHaveLength(1);
  await pane.getByRole("button", { name: "Terminal", exact: true }).click();
  await pane.getByRole("button", { name: "Back to chat" }).click();
  await expect(composer).toBeDisabled({ timeout: 1000 });
  await page.clock.fastForward(21_000);
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveValue("");
  await expect(pane.locator(".chatBubble.user pre")).toHaveText("Primera.");
  expect((await voice(page)).submitted).toHaveLength(1);
});

test("an unanswered guarded submit unlocks chat without deleting or resending the draft", async ({ page }) => {
  await useChatView(page);
  await openAgents(page, ["Claude Code"]);
  const title = "Claude Builder";
  const composer = composerOf(page, title);
  await page.clock.install();
  await setVoice(page, { submitDelayMs: 90_000 });
  const session = await startDictation(page, title);
  await emit(page, ready);
  await emit(page, final(session, "Conservar."));
  await composer.press("Enter");
  await emit(page, finished(session));
  await expect.poll(async () => (await voice(page)).submitted).toHaveLength(1);
  await page.clock.fastForward(61_000);
  await expect(composer).toBeEnabled({ timeout: 1000 });
  await expect(composer).toHaveValue("Conservar.");
  await expect(paneNamed(page, title).locator(".chatError")).toContainText("check");
  await composer.fill("Nueva versión.");
  await page.clock.fastForward(31_000);
  await expect(composer).toHaveValue("Nueva versión.");
  expect((await voice(page)).submitted).toHaveLength(1);
});

test("compact tray keeps the end of one long token and locks Clear through the last final", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex", "Gemini", "OpenCode", "Grok", "Hermes", "Shell", "Shell"]);
  const title = "Claude Builder";
  const tray = trayOf(page, title);
  const session = await startDictation(page, title);
  await emit(page, ready);
  await emit(page, final(session, "First"));
  const clear = tray.getByRole("button", { name: "Clear" });
  await expect(clear).toBeDisabled();
  await emit(page, provisional(session, "x".repeat(300) + "tail"));
  await expect.soft(tray.locator(".dictationProvisional")).toHaveText(/^…x+tail$/, { timeout: 1000 });
  await micOf(page, title).click();
  await expect(clear).toBeDisabled();
  await emit(page, final(session, "last"));
  await emit(page, finished(session));
  await expect(draftOf(page, title)).toHaveValue("First last");
});

test("compact tray keeps the download actions and the entire first line of errors in view", async ({ page }) => {
  await reloadWithVoice(page, { installed: false });
  await openAgents(page, ["Claude Code", "Codex", "Gemini", "OpenCode", "Grok", "Hermes", "Shell", "Shell"]);
  const title = "Claude Builder";
  const tray = trayOf(page, title);
  await micOf(page, title).click();
  const download = tray.getByRole("button", { name: "Download", exact: true });
  await expect(download).toBeVisible();
  expect.soft(await download.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.x + 5, rect.bottom - 3));
  })).toBe(true);
  await tray.getByRole("button", { name: "Cancel" }).click();
  await setVoice(page, { installed: true });
  const session = await startDictation(page, title);
  await emit(page, ready);
  await emit(page, final(session, "Keep"));
  await emit(page, { event: "error", session, message: "Dictation stopped." });
  const notice = tray.locator(".dictationNotices");
  await expect(notice).toBeVisible();
  expect(await heightOf(page, notice)).toBeGreaterThanOrEqual(22);
});

test("muted draft refits when the pane gets narrower without another edit", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const title = "Claude Builder";
  await dictate(page, title, "Draft");
  const draft = draftOf(page, title);
  await draft.fill("measuring lines ".repeat(18));
  const wide = await heightOf(page, draft);
  await paneNamed(page, title).evaluate((el) => { el.style.width = "370px"; });
  await expect.poll(() => heightOf(page, draft), { timeout: 2000 }).toBeGreaterThan(wide);
});

test("a minimized window finishes its dictation and keeps the last words", async ({ page }) => {
  await openAgents(page, ["Claude Code"]);
  const title = "Claude Builder";
  const session = await startDictation(page, title);
  await emit(page, ready);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(async () => (await voice(page)).finished, { timeout: 2000 }).toContain(session);
  await emit(page, final(session, "Last words"));
  await emit(page, finished(session));
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(draftOf(page, title)).toHaveValue("Last words");
  await expect(micOf(page, title)).toHaveAttribute("aria-pressed", "false");
});

test("scrolling the live mic out of the grid mutes only that pane", async ({ page }) => {
  await openAgents(page, ["Claude Code", "Codex", "Gemini", "OpenCode", "Grok", "Hermes", "Shell", "Shell", "Shell", "Shell"]);
  const title = "Claude Builder";
  const session = await startDictation(page, title);
  await emit(page, ready);
  await expect(micOf(page, title)).toBeInViewport();
  await page.locator("[data-pane-id]").last().evaluate(el => el.scrollIntoView({ block: "end" }));
  await expect(micOf(page, title)).not.toBeInViewport();
  await expect.poll(async () => (await voice(page)).finished, { timeout: 2000 }).toContain(session);
  await emit(page, final(session, "Still here"));
  await emit(page, finished(session));
  await expect(draftOf(page, title)).toHaveValue("Still here");
});

test("settings follow a download that finishes while the section is open", async ({ page }) => {
  await reloadWithVoice(page, { installed: false });
  await openAgents(page, ["Claude Code"]);
  await micOf(page, "Claude Builder").click();
  await trayOf(page, "Claude Builder").getByRole("button", { name: "Download" }).click();
  await expect.poll(async () => (await voice(page)).installCalls).toBe(1);
  await openDictationSettings(page);
  const row = page.locator(".settingsRow", { hasText: "Voice components" });
  await expect(row).toContainText("Not installed");
  await page.evaluate(() => (window as any).appTest.voice.finishInstall());
  await expect(row).toContainText("Installed · 3.9 GB", { timeout: 2000 });
  await expect(row.getByRole("button", { name: "Remove" })).toBeVisible();
});

for (const held of [false, true]) {
  test("a terminal send waiting for the last words reaches chat intact " + (held ? "when held" : "when sent"), async ({ page }) => {
    await openAgents(page, ["Claude Code"]);
    const title = "Claude Builder";
    const id = await paneIdOf(page, title);
    const session = await startDictation(page, title);
    await emit(page, ready);
    await emit(page, final(session, "Before"));
    if (held) await setVoice(page, { failSubmit: "Please check this pane." });
    await draftOf(page, title).press("Enter");
    await expect.poll(async () => (await voice(page)).finished).toContain(session);
    await page.getByRole("button", { name: "Chat view", exact: true }).click();
    const composer = composerOf(page, title);
    await expect(composer).toBeVisible();
    await expect.soft(chatSendOf(page, title)).toBeDisabled({ timeout: 800 });
    await emit(page, final(session, "after"));
    await emit(page, finished(session));
    const expected = "Before after";
    await expect.poll(async () => (await voice(page)).submitted, { timeout: 2000 }).toEqual([{ id, text: expected }]);
    await expect(composer).toHaveValue(held ? expected : "");
    if (held) await expect(stripOf(page, title).getByRole("alert")).toHaveText("Please check this pane.");
    expect(await writtenTo(page, id)).not.toContain("Before");
  });
}
