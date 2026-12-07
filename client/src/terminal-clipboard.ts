// Which keys copy and paste in a pane's terminal. Kept apart from the terminal itself so it can be tested
// without a browser.

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);

/**
 * What a key press means for the clipboard, if anything. On macOS the Edit menu owns Cmd+C and Cmd+V and
 * Ctrl+C stays the interrupt, so nothing is taken there.
 */
export function terminalClipboardKey(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">,
  hasSelection: boolean,
  mac = isMac,
): "copy" | "paste" | null {
  if (mac || event.altKey || event.metaKey) return null;
  const key = event.key.toLowerCase();
  if (key === "insert" && event.shiftKey && !event.ctrlKey) return "paste";
  if (!event.ctrlKey) return null;
  if (key === "v") return "paste";
  // Ctrl+C interrupts the program unless there is something to copy; with Shift it never interrupts.
  if (key === "c" && (event.shiftKey || hasSelection)) return "copy";
  if (key === "insert" && !event.shiftKey && hasSelection) return "copy";
  return null;
}

// The most a program may put on the clipboard in one go, in base64 characters.
const MAX_OSC52_PAYLOAD = 2_000_000;

/**
 * The text a program asks the terminal to copy (OSC 52: "<targets>;<base64 of the text>"), or null. Programs
 * that draw their own selection, OpenCode among them, copy this way. A request to read the clipboard ("?") gets
 * null too: a program never learns what the user copied elsewhere.
 */
export function clipboardTextFromOsc52(data: string): string | null {
  const separator = data.indexOf(";");
  if (separator < 0) return null;
  const payload = data.slice(separator + 1).trim();
  if (!payload || payload === "?" || payload.length > MAX_OSC52_PAYLOAD) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  try {
    const binary = atob(payload);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes) || null;
  } catch {
    return null;
  }
}

/**
 * What goes on the clipboard for a selection. Programs that paint every row to the pane's edge (Gemini, Codex)
 * leave each copied line with a tail of spaces; nobody selects those on purpose.
 */
export function tidyCopiedText(selection: string): string {
  return selection.replace(/[ \t]+(?=\r?\n|$)/g, "");
}

export type TerminalViewKey = "find" | "top" | "bottom" | "zoomIn" | "zoomOut" | "zoomReset";

/**
 * What a key press means for the view of a pane, if anything: finding text, jumping to the start or the end of
 * the conversation, and the size of the text. Ctrl+Home and Ctrl+End are only taken while the terminal holds a
 * conversation to move in; a full-screen program (an editor, Codex) gets them.
 */
export function terminalViewKey(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">,
  hasScrollback: boolean,
  mac = isMac,
): TerminalViewKey | null {
  if (event.altKey) return null;
  const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!command) return null;
  const key = event.key.toLowerCase();
  if (key === "f") return "find";
  if (event.shiftKey && key !== "+" && key !== "=") return null;
  if (key === "home") return hasScrollback ? "top" : null;
  if (key === "end") return hasScrollback ? "bottom" : null;
  if (key === "+" || key === "=") return "zoomIn";
  if (key === "-") return "zoomOut";
  if (key === "0") return "zoomReset";
  return null;
}

/**
 * How many lines a paste would run, when it should be confirmed first; 0 when it can go straight in. A program
 * that asked for bracketed paste (every agent) takes the whole paste as text. A plain shell runs each line as it
 * arrives, so anything with a line break in it asks: even one line that ends in one runs without Enter.
 */
export function pasteNeedsConfirmation(text: string, bracketedPaste: boolean): number {
  if (bracketedPaste) return 0;
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) return 0;
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return Math.max(1, lines.length);
}
