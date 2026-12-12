import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { parseTaskFileName } from "./orchestrator-protocol.js";
import type { OrchestratorMailboxPaths } from "./orchestrator.js";

const INPUT_LIMIT = 1_048_576;
export const METADATA_LIMIT = 16_384;
const CHECKPOINT_LIMIT = 32 << 20;

// Only a regular file can have this local error. Never downgrade a link,
// directory, missing mount or I/O error to a bad assignment.
export class OversizedMailboxFile extends Error {
  constructor(readonly file: string, limit: number) {
    super("Mailbox file exceeds " + (limit === INPUT_LIMIT ? "1 MiB" : limit / 1024 + " KiB"));
  }
}

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

// Mailbox input comes from the workspace. A link is not a task, a result or a
// place to store state. Check each component below the selected project.
export async function ensureDirectory(parent: string, name: string): Promise<string> {
  const dir = path.join(parent, name);
  try { await fs.mkdir(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe mailbox directory.");
  return dir;
}

// A mounted project may disappear, or a subdirectory may have been swapped
// for a link since activation. Polls and exits must never recreate that path.
export async function checkMailbox(dir: string): Promise<void> {
  const parent = path.dirname(dir);
  const folders = [path.dirname(parent), parent, dir, path.join(dir, "tasks"), path.join(dir, "replies"),
    path.join(dir, "reviews"), path.join(dir, "handoffs")];
  await Promise.all(folders.map(async folder => {
    try {
      const stat = await fs.lstat(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe mailbox directory.");
    } catch (error) {
      if (absent(error) && folder === path.join(dir, "handoffs")) return;
      throw error;
    }
  }));
}

export async function regularStat(file: string, maxBytes = Infinity) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe mailbox file.");
    if (stat.size > maxBytes) throw new OversizedMailboxFile(file, maxBytes);
    return stat;
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}

export async function regularText(file: string, maxBytes = INPUT_LIMIT): Promise<string | null> {
  const stat = await regularStat(file, maxBytes);
  if (!stat) return null;
  // Bound the actual read too. A writer can still append after lstat.
  const handle = await fs.open(file, "r").catch(error => {
    if (absent(error)) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("Mailbox file changed during open.");
    if (opened.size > maxBytes) throw new OversizedMailboxFile(file, maxBytes);
    const data = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await handle.read(data, length, data.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new OversizedMailboxFile(file, maxBytes);
    if (length !== opened.size) throw new Error("Mailbox file changed during read.");
    return data.toString("utf8", 0, length);
  } finally { await handle.close(); }
}

export function rememberOversize(issues: Map<string, string>, error: unknown): string {
  if (!(error instanceof OversizedMailboxFile)) throw error;
  const folder = path.basename(path.dirname(error.file));
  const file = path.basename(error.file, folder === "reviews" ? ".json" : "");
  const label = folder === "tasks" ? "Task" : folder === "replies" ? "Reply" : folder === "reviews" ? "Review" : null;
  if (!label || !parseTaskFileName(file)) throw error;
  const issue = error.message.replace("Mailbox file", label) + ". File kept. Check the original before continuing.";
  issues.set(file, issue);
  return issue;
}

// Inspect all protocol paths before the first effect of a poll. Rebuild the
// local diagnostics each time, so restoring the original bytes is enough.
export async function inspectInputs(paths: OrchestratorMailboxPaths): Promise<Map<string, string>> {
  const issues = new Map<string, string>();
  for (const dir of [paths.tasksDir, paths.repliesDir, path.join(paths.dir, "reviews")]) {
    const review = path.basename(dir) === "reviews";
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) throw new Error("Unsafe mailbox entry.");
      if (review && !entry.name.endsWith(".json")) continue;
      if (!parseTaskFileName(review ? entry.name.slice(0, -5) : entry.name)) continue;
      try { await regularStat(path.join(dir, entry.name), review ? METADATA_LIMIT : INPUT_LIMIT); }
      catch (error) { rememberOversize(issues, error); }
    }
  }
  return issues;
}

export async function checkCheckpoint(file: string, expected?: string): Promise<void> {
  if (!expected) return;
  const raw = await regularText(file, CHECKPOINT_LIMIT);
  if (!raw || digest(raw) !== expected) throw new Error("Mailbox checkpoint changed outside the active coordinator.");
}

// Never truncate a known-good checkpoint to get around a transient rename failure.
export async function atomicText(file: string, text: string, durable = false): Promise<void> {
  await regularStat(file);
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  try {
    await fs.writeFile(temp, text, { flag: "wx", mode: 0o600, flush: durable });
    for (let retry = 0; ; retry++) {
      try { await fs.rename(temp, file); return; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (retry >= 3 || !["EACCES", "EBUSY", "EPERM"].includes(code ?? "")) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (2 ** retry)));
      }
    }
  } finally { await fs.rm(temp, { force: true }).catch(() => undefined); }
}

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export async function preserveOnce(file: string, text: string): Promise<void> {
  try { await fs.writeFile(file, text, { flag: "wx", mode: 0o600, flush: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await regularText(file, 32 << 20) !== text) throw error;
  }
}

export type Loaded<T> = { state: T; recovery?: string; recovered?: boolean; checkpoint?: string };

export async function readCheckpoint<T>(
  file: string, id: string, fresh: T, decode: (data: unknown) => T | null,
): Promise<Loaded<T>> {
  const raw = await regularText(file, CHECKPOINT_LIMIT);
  let incompatible = false;
  if (raw !== null) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { /* use the durable mirror below */ }
    if (parsed && (parsed.id !== id || ![1, 2].includes(parsed.version))) incompatible = true;
    const state = decode(parsed);
    if (state) {
      if (parsed.version === 1) await preserveOnce(file + ".v1", raw);
      return { state, checkpoint: digest(raw) };
    }
    await preserveOnce(path.join(path.dirname(file), "state.rejected-" + digest(raw).slice(0, 16) + ".json"), raw);
  }
  const backup = await regularText(file + ".bak", CHECKPOINT_LIMIT);
  if (raw === null && backup === null) {
    // A previous status but no inventory must not be interpreted as a fresh mailbox.
    if (await regularText(path.join(path.dirname(file), "status.md"), 32 << 20) === null) return { state: fresh };
  }
  let saved: T | null = null;
  if (backup) {
    try { saved = decode(JSON.parse(backup)); } catch { /* no verified mirror */ }
  }
  if (saved && !incompatible) return { state: saved, recovered: true };
  return {
    state: saved ?? fresh,
    recovery: incompatible ? "Recovery paused. Unknown state version or mailbox owner." : "Recovery paused. No valid checkpoint.",
  };
}

export async function saveCheckpoint(file: string, state: unknown, primaryCommitted: (hash: string) => void): Promise<void> {
  const json = JSON.stringify(state, null, 2) + "\n";
  if (Buffer.byteLength(json) > CHECKPOINT_LIMIT) throw new Error("Mailbox checkpoint is too large.");
  await atomicText(file, json, true);
  // The primary has changed even if the mirror fails. Retain its identity so
  // the next poll can repair the backup while still rejecting outside writes.
  primaryCommitted(digest(json));
  await atomicText(file + ".bak", json, true);
}
