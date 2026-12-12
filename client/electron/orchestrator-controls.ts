import fs from "node:fs/promises";
import path from "node:path";
import type { OrchestratorMailboxPaths } from "./orchestrator.js";
import type { OrchestratorSnapshot } from "./orchestrator-view-types.js";
import { parseTaskFileName, WORKER_KEY_PATTERN } from "./orchestrator-protocol.js";
import { atomicText, ensureDirectory } from "./orchestrator-store.js";

// A board stop leaves the very same durable fence as an instruction in
// tasks/. Exclusive creation protects concurrent coordinator writes.
export async function publishStop(paths: OrchestratorMailboxPaths, view: OrchestratorSnapshot, role: string) {
  if (!WORKER_KEY_PATTERN.test(role)) throw new Error("Invalid worker.");
  const tasks = await fs.readdir(paths.tasksDir);
  const known = new Set(view.tasks.map(t => t.file));
  for (const file of tasks) {
    const parsed = parseTaskFileName(file);
    if (parsed && parsed.agent + "-" + parsed.name === role && !known.has(file)) {
      throw new Error("New work arrived. Check the updated consequences before stopping.");
    }
  }
  const files = [...tasks, ...await fs.readdir(paths.repliesDir), ...known];
  let highest = 0;
  for (const file of files) highest = Math.max(highest, parseTaskFileName(file)?.number ?? 0);
  const name = String(highest + 1).padStart(2, "0") + "-" + role + ".md";
  const parsed = parseTaskFileName(name);
  if (!parsed) throw new Error("No task number available.");
  await fs.writeFile(path.join(paths.tasksDir, name), "stop: true\n", { flag: "wx", flush: true, mode: 0o600 });
  return parsed;
}

function handoverDocument(view: OrchestratorSnapshot, file: string): string {
  const task = view.tasks.find(t => t.file === file);
  if (!task || !parseTaskFileName(file) || !task.attempt) throw new Error("Task unavailable.");
  const lines = [
    "# Handover for " + task.role, "",
    view.objective, view.limits, view.acceptance,
    "Resume from tasks/" + file + " only when the coordinator assigns a new task.",
    "Use these notes as evidence. Keep human decisions pending and check the current files before editing.",
  ];
  for (const row of view.tasks) {
    if (row.role !== task.role && !task.dependencies.includes(row.file)) continue;
    lines.push("", "## " + row.file, row.label);
    if (row.attempt) lines.push("Attempt " + row.attempt);
    if (row.objective) lines.push(row.objective);
    if (row.evidence) lines.push("Evidence: " + row.evidence);
    if (row.decision) lines.push("Decision: " + row.decision);
    if (row.verification) lines.push("Verification: " + row.verification);
    if (row.discriminatingTest) lines.push("Discriminating test: " + row.discriminatingTest);
    if (row.files) lines.push("Files: " + row.files);
    if (row.tests) lines.push("Tests: " + row.tests);
    if (row.blockers) lines.push("Blockers: " + row.blockers);
    if (row.publication === "complete") lines.push("See replies/" + row.file);
    if (row.dependencies.length) lines.push("Depends on: " + row.dependencies.join(", "));
    if (!row.verified) lines.push("Unverified. Check independently.");
  }
  return lines.join("\n") + "\n";
}

export async function prepareHandover(
  paths: OrchestratorMailboxPaths, view: OrchestratorSnapshot, file: string, current: OrchestratorSnapshot,
) {
  const document = handoverDocument(current, file);
  // Ignore unrelated changes, including live activity timestamps.
  if (current !== view && document !== handoverDocument(view, file)) {
    throw new Error("The mailbox changed. Review the current board.");
  }
  const dir = await ensureDirectory(paths.dir, "handoffs");
  await atomicText(path.join(dir, file), document, true);
}
