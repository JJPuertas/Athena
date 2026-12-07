import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// terminal-context-menu.js imports electron, which plain Node cannot load: the pure half is checked on a copy
// of the compiled module with that import taken out.
async function loadMenuModule() {
  const source = fs.readFileSync(path.join(clientRoot, "dist-electron", "terminal-context-menu.js"), "utf8");
  const withoutElectron = source.replace(/^import \{[^}]*\} from "electron";\r?\n/m, "const Menu = null;\n");
  assert.notEqual(withoutElectron, source, "the electron import was found and removed");
  return import(`data:text/javascript;base64,${Buffer.from(withoutElectron).toString("base64")}`);
}

const labels = (items) => items.map((item) => (item.separator ? "---" : `${item.label}${item.enabled ? "" : " (off)"}`));

test("the terminal menu offers Copy only when there is a selection, and always Paste and Select All", async () => {
  const { terminalContextMenuItems } = await loadMenuModule();
  assert.deepEqual(labels(terminalContextMenuItems({ hasSelection: false, link: null })), ["Copy (off)", "Paste", "---", "Select All", "Find…"]);
  assert.deepEqual(labels(terminalContextMenuItems({ hasSelection: true, link: null })), ["Copy", "Paste", "---", "Select All", "Find…"]);
});

test("over a link the menu leads with opening it and copying its address", async () => {
  const { terminalContextMenuItems } = await loadMenuModule();
  const items = terminalContextMenuItems({ hasSelection: false, link: "https://example.com/docs" });
  assert.deepEqual(labels(items).slice(0, 3), ["Open Link", "Copy Link Address", "---"]);
  assert.deepEqual(items.filter((item) => !item.separator).map((item) => item.choice), ["openLink", "copyLink", "copy", "paste", "selectAll", "find"]);
});

test("a request from the page is taken at face value only where it is well formed", async () => {
  const { normalizeTerminalContextMenuRequest } = await loadMenuModule();
  assert.deepEqual(normalizeTerminalContextMenuRequest(null), { hasSelection: false, link: null });
  assert.deepEqual(normalizeTerminalContextMenuRequest({ hasSelection: "yes", link: 7 }), { hasSelection: false, link: null });
  assert.deepEqual(normalizeTerminalContextMenuRequest({ hasSelection: true, link: "  https://example.com  " }), { hasSelection: true, link: "https://example.com" });
});
