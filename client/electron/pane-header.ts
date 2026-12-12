import * as os from "node:os";
import * as path from "node:path";
import { readFile } from "node:fs/promises";
import type { EmbeddedTerminalSession } from "./embedded-terminal.js";
import { geminiCliHome, readGeminiFirstMessages, readGeminiSummaries } from "./gemini-sessions.js";
import { querySqlite } from "./sqlite.js";
import { claudeProjectPathCandidates, discoveredCodexRollout, openCodeDatabaseCandidates, readLeadingLines, readTrailingLines } from "./terminal-restore-policy.js";
import { taskTitle, type PaneHeader } from "./terminal-titles.js";

// Only inspect this pane's bound conversation. File modification, selection and launch times
// are not turn completions. Never send the text to a model or put the transcript in pane state.
type Pane = Pick<EmbeddedTerminalSession, "kind" | "providerSessionId" | "workspace" | "header">;
// Cancellation clears the live dot without advancing the last successful turn.
export type NativeHeader = PaneHeader & { interruptedAt?: number };

function timestamp(value: unknown): number | undefined {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return ms > 0 && Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

function record(line: string) {
  try { return JSON.parse(line); } catch { return null; } // Includes partial writes.
}

async function fromLog(file: string, kind: Pane["kind"], needTitle: boolean): Promise<NativeHeader> {
  const header: NativeHeader = {};
  let tail = await readTrailingLines(file, 64 * 1024);
  // A long final answer can put the start of the entire task_complete record
  // outside the normal window. Enlarge it once only when no full line fit.
  if (!tail.fromStart && !tail.lines.length) tail = await readTrailingLines(file, 512 * 1024);
  if (needTitle) {
    const first = tail.fromStart ? tail : await readLeadingLines(file, {
      maxBytes: 96 * 1024, maxLines: 48, separator: /\r?\n/, dropEmpty: true,
    });
    for (const line of first.lines) {
      const row = record(line);
      if (!row || row.isMeta || row.isSidechain || row.synthetic_reason || row.origin?.kind === "task-notification") continue;
      if (kind === "codex") {
        if (row.type === "event_msg" && row.payload?.type === "user_message") header.title = taskTitle(row.payload.message);
        if (header.title) break;
        continue;
      }
      const message = row.message ?? row;
      if ((message.role ?? message.type) !== "user") continue;
      const content = message.content;
      header.title = taskTitle(Array.isArray(content) ? content.find((part: { type?: string }) => part?.type === "text")?.text : content);
      if (header.title) break;
    }
  }
  for (const line of tail.lines.reverse()) {
    const row = record(line);
    if (!row || row.isSidechain || row.isMeta || row.synthetic_reason) continue;
    if (kind === "codex" && row.type === "event_msg" && row.payload?.type === "turn_aborted") {
      header.interruptedAt ??= timestamp(row.timestamp);
      continue;
    }
    if (kind === "codex" && !(row.type === "event_msg" && row.payload?.type === "task_complete")) continue;
    if (kind === "claude" && row.message?.stop_reason !== "end_turn"
      && !(row.type === "system" && row.subtype === "turn_duration")) continue;
    if (kind === "grok" && (row.type !== "assistant" || row.tool_calls?.length
      || (Array.isArray(row.content) && row.content.some((part: { type?: string }) => part?.type === "tool_use")))) continue;
    const end = timestamp(row.timestamp);
    if (end) {
      header.completedAt = end;
      break;
    }
  }
  return header;
}

export async function nativeHeader(pane: Pane, home = os.homedir()): Promise<NativeHeader> {
  const { kind, providerSessionId: id, workspace } = pane;
  if (!id || !/^[\w-]+$/.test(id)) return {};
  const needTitle = !pane.header?.title && !pane.header?.renamed;
  if (kind === "gemini" && needTitle) {
    const cli = geminiCliHome(home);
    const summary = (await readGeminiSummaries(cli, [id])).get(id);
    return { title: taskTitle(summary?.title) ?? taskTitle((await readGeminiFirstMessages(cli, [id])).get(id)) };
  }
  if (kind === "opencode") {
    for (const db of openCodeDatabaseCandidates(path.join(home, ".local", "share", "opencode"))) {
      const [[title] = []] = await querySqlite(db, "select title from session where id = ?", [id]);
      if (title == null) continue;
      const [[end] = []] = await querySqlite(db,
        "select json_extract(data, '$.time.completed') from message where session_id = ? " +
        "and json_extract(data, '$.role') = 'assistant' and json_extract(data, '$.finish') = 'stop' order by time_created desc limit 1", [id]);
      return { title: taskTitle(title), completedAt: timestamp(end) };
    }
  }
  if (kind === "codex") {
    const dir = path.join(home, ".codex");
    const [[indexedFile, title, prompt] = []] = await querySqlite(path.join(dir, "state_5.sqlite"),
      "select rollout_path, title, first_user_message from threads where id = ?", [id]);
    const heading = needTitle ? taskTitle(title) ?? taskTitle(prompt) : undefined;
    const file = typeof indexedFile === "string" && indexedFile ? indexedFile : discoveredCodexRollout(workspace, id);
    if (file && (path.basename(file) === id + ".jsonl" || path.basename(file).endsWith("-" + id + ".jsonl"))
      && path.toNamespacedPath(path.resolve(file)).startsWith(path.toNamespacedPath(path.join(dir, "sessions")) + path.sep)) {
      const log = await fromLog(file, kind, needTitle && !heading).catch((): PaneHeader => ({}));
      return { ...log, title: heading ?? log.title };
    }
    return { title: heading };
  }
  if (kind === "claude") {
    for (const dir of claudeProjectPathCandidates(path.join(home, ".claude", "projects"), workspace)) {
      try { return await fromLog(path.join(dir, id + ".jsonl"), kind, needTitle); }
      catch { /* Try the older workspace encoding. */ }
    }
  }
  if (kind === "grok") {
    const dir = path.join(home, ".grok", "sessions", encodeURIComponent(path.resolve(workspace)), id);
    const summary = needTitle ? record(await readFile(path.join(dir, "summary.json"), "utf8").catch(() => "")) : null;
    const title = taskTitle(summary?.session_summary);
    const log = await fromLog(path.join(dir, "chat_history.jsonl"), kind, needTitle && !title);
    return { ...log, title: title ?? log.title };
  }
  return {};
}

// Resolve late reads against the current header, so a rename always wins and older turns
// can never replace a newer completion. A terminal-only completion is used for CLIs without a timestamp.
export function mergeHeader(current: PaneHeader | undefined, incoming: PaneHeader, endedAt?: number): PaneHeader | undefined {
  const title = current?.renamed ? undefined : current?.title ?? incoming.title;
  const completedAt = Math.max(current?.completedAt ?? 0, incoming.completedAt ?? endedAt ?? 0) || undefined;
  if (title === current?.title && completedAt === current?.completedAt) return current;
  return { ...current, title, completedAt };
}
