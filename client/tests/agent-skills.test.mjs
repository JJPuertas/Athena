import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { STATE_DIRECTORY_NAME } from "../dist-electron/host-runtime.js";

const guide = fs.readFileSync(new URL("../../agent-skills/athena-context-workspace/SKILL.md", import.meta.url), "utf8");

test("the bundled guide directs panes to this fork's control server", () => {
  assert.ok(guide.includes("CONTEXT_WORKSPACE_ELECTRON_CONTROL_STATE"));
  assert.ok(guide.includes(`~/${STATE_DIRECTORY_NAME}/electron-control.json`));
  assert.ok(guide.includes("~/.context-workspace-dev/electron-control.json"));
  assert.ok(!guide.includes("~/.context-workspace/electron-control.json"));
});

test("the packaged guide remains available without the retired installer", () => {
  const builder = fs.readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8");
  assert.match(builder, /from: \.\.\/agent-skills\s+to: agent-skills/);
  const main = fs.readFileSync(new URL("../dist-electron/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(main, /installManagedAgentSkills|["']\.\/agent-skills\.js["']/);
});
