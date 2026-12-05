import fs from "node:fs";
import path from "node:path";

// Since Electron 43 a file dialog opened without `defaultPath` starts in Downloads every time, instead of where
// the system last left it. Athena remembers the folder itself, so the workspace dialogs keep reopening where the
// user last picked.
export const WORKSPACE_DIALOG_DIRECTORY_KEY = "athena.workspaceDialogDirectory";

/** Where the next workspace dialog should open; undefined leaves the choice to the dialog. */
export function workspaceDialogDefaultPath(preferences: Record<string, string>): string | undefined {
  const remembered = preferences[WORKSPACE_DIALOG_DIRECTORY_KEY];
  return remembered && isDirectory(remembered) ? remembered : undefined;
}

/** The folder to reopen in after `selected` was picked or created: the one that contains it. */
export function workspaceDialogDirectoryFor(selected: string): string {
  return path.dirname(selected);
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}
