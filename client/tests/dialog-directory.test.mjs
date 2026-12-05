import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  WORKSPACE_DIALOG_DIRECTORY_KEY,
  workspaceDialogDefaultPath,
  workspaceDialogDirectoryFor,
} from "../dist-electron/dialog-directory.js";

function temporaryFolder(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "athena-dialog-directory-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test("a workspace dialog reopens in the folder remembered from the last pick", (t) => {
  const folder = temporaryFolder(t);
  assert.equal(workspaceDialogDefaultPath({ [WORKSPACE_DIALOG_DIRECTORY_KEY]: folder }), folder);
});

test("a workspace dialog with no usable folder remembered leaves the starting folder to the dialog", (t) => {
  const folder = temporaryFolder(t);
  const file = path.join(folder, "notes.txt");
  fs.writeFileSync(file, "");

  assert.equal(workspaceDialogDefaultPath({}), undefined);
  assert.equal(workspaceDialogDefaultPath({ [WORKSPACE_DIALOG_DIRECTORY_KEY]: path.join(folder, "gone") }), undefined);
  assert.equal(workspaceDialogDefaultPath({ [WORKSPACE_DIALOG_DIRECTORY_KEY]: file }), undefined);
});

test("the folder remembered after a pick is the one that contains the chosen workspace", (t) => {
  const folder = temporaryFolder(t);
  assert.equal(workspaceDialogDirectoryFor(path.join(folder, "project")), folder);
});
