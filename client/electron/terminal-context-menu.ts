import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";

// The menu a right click opens in a pane's terminal. The terminal is not a text field, so Chromium offers
// nothing there on its own: the pane says what is under the pointer and gets back what the user picked.

export type TerminalContextMenuChoice = "copy" | "paste" | "selectAll" | "find" | "openLink" | "copyLink" | null;
export type TerminalContextMenuRequest = { hasSelection: boolean; link: string | null };
export type TerminalContextMenuItem =
  | { separator: true }
  | { separator?: false; choice: Exclude<TerminalContextMenuChoice, null>; label: string; enabled: boolean; shortcut?: string };

export function normalizeTerminalContextMenuRequest(value: unknown): TerminalContextMenuRequest {
  const request = value && typeof value === "object" ? value as Partial<TerminalContextMenuRequest> : {};
  const link = typeof request.link === "string" && request.link.trim() ? request.link.trim() : null;
  return { hasSelection: request.hasSelection === true, link };
}

/** What the menu offers. Copy stays in it without a selection, greyed out, so the menu does not jump around. */
export function terminalContextMenuItems(request: TerminalContextMenuRequest): TerminalContextMenuItem[] {
  const items: TerminalContextMenuItem[] = [];
  if (request.link) {
    items.push(
      { choice: "openLink", label: "Open Link", enabled: true },
      { choice: "copyLink", label: "Copy Link Address", enabled: true },
      { separator: true },
    );
  }
  items.push(
    { choice: "copy", label: "Copy", enabled: request.hasSelection, shortcut: "Ctrl+C" },
    { choice: "paste", label: "Paste", enabled: true, shortcut: "Ctrl+V" },
    { separator: true },
    { choice: "selectAll", label: "Select All", enabled: true },
    { choice: "find", label: "Find…", enabled: true, shortcut: "Ctrl+F" },
  );
  return items;
}

export function showTerminalContextMenu(window: BrowserWindow | null, value: unknown): Promise<TerminalContextMenuChoice> {
  const request = normalizeTerminalContextMenuRequest(value);
  return new Promise((resolve) => {
    let settled = false;
    const settle = (choice: TerminalContextMenuChoice) => {
      if (settled) return;
      settled = true;
      resolve(choice);
    };
    const template = terminalContextMenuItems(request).map((item): MenuItemConstructorOptions => item.separator
      ? { type: "separator" }
      : {
          label: item.label,
          enabled: item.enabled,
          // Shown beside the label only: the keys themselves are handled by the terminal.
          ...(item.shortcut ? { accelerator: item.shortcut, registerAccelerator: false } : {}),
          click: () => settle(item.choice),
        });
    Menu.buildFromTemplate(template).popup({
      ...(window ? { window } : {}),
      // Closing the menu reports before the click of the picked item on some platforms.
      callback: () => { setTimeout(() => settle(null), 100); },
    });
  });
}
