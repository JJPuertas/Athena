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
