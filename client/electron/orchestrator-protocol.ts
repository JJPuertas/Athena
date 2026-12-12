import { isAgentEffort, type AgentEffort } from "./terminal-launch.js";
import type { OrchestratorAgentKind } from "./orchestrator.js";

const TASK_FILE_PATTERN = /^(\d{2,})-(codex|claude|gemini)-([a-z0-9][a-z0-9-]{0,39})\.md$/i;
export const WORKER_KEY_PATTERN = /^(codex|claude|gemini)-([a-z0-9][a-z0-9-]{0,39})$/i;
export const MAILBOX_ID_PATTERN = /^[0-9a-f]{8}$/;
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const HEADER_LINE_PATTERN = /^([A-Za-z-]+)\s*:\s*(.*)$/;
const HEADER_KEYS: ReadonlySet<string> = new Set(["model", "effort", "fresh", "context-from", "depends-on", "protocol", "objective", "edits", "stop"]);
export const DEFAULT_MODEL = "default";
export const AMBIGUOUS_STOP = "Ambiguous stop. Publish stop: true alone in a separate numbered file.";
export const REPLY_CHANGED = "Reply changed. Review a new task.";

export type ParsedTaskFile = {
  file: string;
  number: number;
  agent: OrchestratorAgentKind;
  name: string;
};

/** A task file name `NN-<agent>-<name>.md`; case is normalized, nothing else is guessed. */
export function parseTaskFileName(fileName: string): ParsedTaskFile | null {
  const match = TASK_FILE_PATTERN.exec(fileName);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return null;
  return {
    file: fileName,
    number: Number(match[1]),
    agent: match[2].toLowerCase() as OrchestratorAgentKind,
    name: match[3].toLowerCase(),
  };
}

export type TaskContent =
  | { kind: "work"; model: string; effort: AgentEffort; fresh: boolean; contextFrom: string[]; protocol?: 2; dependencies?: string[]; objective?: string; edits?: string[]; prompt: string }
  | { kind: "stop" };

export type TaskContentResult = { content: TaskContent; errors?: undefined } | { content?: undefined; errors: string[] };

const NO_SEPARATOR = "there is no line that is exactly --- after the header: start the file with the model: and effort: lines, then a line ---, then the prompt";

/**
 * A task file's content: header lines `key: value` (model, effort, and optionally fresh, context-from, stop), a line
 * that is exactly `---`, then the prompt. Keys are case-insensitive; CRLF line ends and a UTF-8 BOM are accepted. A
 * stop task needs only `stop: true`. Anything else that does not fit is an error, never a guess.
 */
export function parseTaskContent(text: string): TaskContentResult {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const separator = lines.findIndex((line) => line.trimEnd() === "---");
  const errors: string[] = [];
  const fields = new Map<string, string>();
  let malformed = false;
  for (const raw of separator >= 0 ? lines.slice(0, separator) : lines) {
    const line = raw.trim();
    if (!line) continue;
    const match = HEADER_LINE_PATTERN.exec(line);
    if (!match) {
      malformed = true;
      errors.push(`the header line "${clip(line)}" is not "key: value"`);
      continue;
    }
    const key = match[1].toLowerCase();
    if (!HEADER_KEYS.has(key)) errors.push(`"${clip(key)}:" is not a header line ATHENA knows (model, effort, fresh, context-from, depends-on, protocol, objective, edits, stop)`);
    else if (fields.has(key)) errors.push(`the ${key}: line appears twice`);
    else fields.set(key, match[2].trim());
  }
  // Both provisional holds and confirmed closes use this parser. Never quote
  // work (including malformed header text) in a rejected stop's diagnostics.
  const stop = booleanField(fields, "stop", errors);
  const protocol = fields.get("protocol");
  if (stop && protocol === "2" && (errors.length || fields.size !== 2 ||
    (separator >= 0 && lines.slice(separator + 1).some(line => line.trim())))) {
    return { errors: [AMBIGUOUS_STOP] };
  }
  // Without a --- line, text that is not all header lines is a prompt written without its header.
  if (separator < 0 && malformed) return { errors: [NO_SEPARATOR] };

  const fresh = booleanField(fields, "fresh", errors);
  const contextFrom: string[] = [];
  for (const entry of (fields.get("context-from") ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
    if (WORKER_KEY_PATTERN.test(entry)) contextFrom.push(entry.toLowerCase());
    else errors.push(`context-from: "${clip(entry)}" is not <agent>-<name> (agent codex, claude or gemini)`);
  }
  if (protocol && protocol !== "2" && protocol !== "1") errors.push("unsupported protocol version");
  const objective = fields.get("objective");
  const edits: string[] = [];
  if (fields.has("edits") || objective !== undefined) {
    if (stop || protocol !== "2") errors.push("objective and edits require a protocol 2 work task");
    if (objective !== undefined && (!objective || objective.length > 200)) errors.push("objective must be a short nonempty line");
    if (fields.has("edits")) {
      for (const raw of fields.get("edits")!.split(",")) {
        const name = normalizedEdit(raw);
        if (!name || edits.includes(name) || edits.length >= 50) errors.push("edits must list distinct relative project files or folders");
        else edits.push(name);
      }
    }
  }
  const dependencies: string[] = [];
  if (fields.has("depends-on")) {
    for (const reference of fields.get("depends-on")!.split(",").map(value => value.trim())) {
      if (!parseTaskFileName(reference) || dependencies.includes(reference)) errors.push("invalid or duplicate depends-on reference");
      else dependencies.push(reference);
    }
    if (stop) errors.push("a stop cannot have dependencies");
  }
  if (stop) return errors.length > 0 ? { errors } : { content: { kind: "stop" } };

  if (separator < 0) errors.push(NO_SEPARATOR);
  const model = fields.get("model");
  if (model === undefined) errors.push("the model: line is missing");
  else if (model.toLowerCase() !== DEFAULT_MODEL && !MODEL_PATTERN.test(model)) {
    errors.push(`model "${clip(model)}" is not valid: write default or a model id of letters, digits and . _ : / - (up to 80 characters, starting with a letter or digit)`);
  }
  const effort = fields.get("effort")?.toLowerCase();
  if (effort === undefined) errors.push("the effort: line is missing");
  else if (!isAgentEffort(effort)) errors.push(`effort "${clip(effort)}" is not valid: write low, medium, high, xhigh or max`);
  const prompt = separator >= 0 ? lines.slice(separator + 1).join("\n").trim() : "";
  if (separator >= 0 && !prompt) errors.push("the prompt after the --- line is empty");
  if (errors.length > 0 || model === undefined || !isAgentEffort(effort)) return { errors };
  return {
    content: {
      kind: "work",
      model: model.toLowerCase() === DEFAULT_MODEL ? DEFAULT_MODEL : model,
      effort,
      fresh,
      contextFrom,
      ...(protocol === "2" ? { protocol: 2 } : {}),
      ...(objective ? { objective } : {}),
      ...(edits.length ? { edits } : {}),
      ...(dependencies.length ? { dependencies } : {}),
      prompt,
    },
  };
}

// Conservative project-relative edit declarations. Claims are for scheduling,
// never instructions to access the given paths or grant a provider permission.
export function normalizedEdit(value: string): string | null {
  const relative = value.trim().replaceAll("\\", "/").normalize("NFC").toLowerCase();
  if (!relative || relative.length > 240 || /[<>:"|?*,\u0000-\u001f]/.test(relative)) return null;
  const parts = relative.split("/");
  if (parts.some(part => !part || /[ .]$/.test(part) || /^\s/.test(part) ||
    /^(?:\.athena|\.git)$|^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/.test(part))) return null;
  return relative;
}

export function editsOverlap(left: string[], right: string[]): boolean {
  return left.some(a => right.some(b => a === b || a.startsWith(b + "/") || b.startsWith(a + "/")));
}

function booleanField(fields: Map<string, string>, key: string, errors: string[]): boolean {
  const value = fields.get(key);
  if (value === undefined) return false;
  if (/^true$/i.test(value)) return true;
  if (/^false$/i.test(value)) return false;
  errors.push(`${key}: must be true or false, not "${clip(value)}"`);
  return false;
}

function clip(text: string): string {
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}


export function completionMarker(file: string, attempt: string): string {
  return `<!-- athena:complete ${file} ${attempt} -->`;
}

export function completeBody(text: string, file: string, attempt: string): string | null {
  const marker = completionMarker(file, attempt);
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.pop() !== marker) return null;
  const body = lines.join("\n").trim();
  return body && !body.includes("<!-- athena:complete ") ? body : null;
}

// A v1 file has no commit record. Debounce an open line longer than a closed
// sentence to avoid noisy progress notices. This is only a provisional
// receipt: it can never satisfy a dependency or count as verified.
export function legacyReceipt(text: string, stablePasses: number): boolean {
  if (!text.trim() || text.includes("<!-- athena:complete")) return false;
  return stablePasses >= 3 || (stablePasses > 0 && /[.!?。！？\n]\s*$/u.test(text));
}

// Iterative traversal also handles a long chain of work without consuming the call stack.
export function cyclicTasks(edges: Map<string, string[]>): Set<string> {
  const cycles = new Set<string>();
  const done = new Set<string>();
  for (const start of edges.keys()) {
    if (done.has(start)) continue;
    const stack = [{ file: start, offset: 0 }];
    const active = new Map([[start, 0]]);
    while (stack.length) {
      const current = stack[stack.length - 1];
      const next = edges.get(current.file)?.[current.offset++];
      if (!next) {
        done.add(current.file);
        active.delete(current.file);
        stack.pop();
      } else if (active.has(next)) {
        for (let i = active.get(next)!; i < stack.length; ++i) cycles.add(stack[i].file);
      } else if (!done.has(next) && edges.has(next)) {
        active.set(next, stack.length);
        stack.push({ file: next, offset: 0 });
      }
    }
  }
  return cycles;
}
