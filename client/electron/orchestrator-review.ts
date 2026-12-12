import path from "node:path";
import type { OrchestratorMailboxPaths } from "./orchestrator.js";
import { completeBody, parseTaskContent, parseTaskFileName, REPLY_CHANGED } from "./orchestrator-protocol.js";
import type { TaskRecord } from "./orchestrator-state.js";
import { digest, METADATA_LIMIT, OversizedMailboxFile, regularText, rememberOversize } from "./orchestrator-store.js";
import { publicSummary } from "./orchestrator-view.js";

export type Brief = { objective: string; limits: string; acceptance: string; hash: string };
export type Plan = { brief?: Brief; problem?: string };

function object(text: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

function substantive(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 1 && value.length <= 1000 &&
    !/[\u0000-\u001f]/.test(value) && !/^(?:[-?.…]+|ok|pass(?:ed)?|fail(?:ed)?|unknown|none|n\/a)\.?$/i.test(value.trim()) &&
    !/^(?:todo|tbd|pending|not (?:run|tested|verified)|skipped|unverified|no tests)\b/i.test(value.trim());
}

// The coordinator owns integration. The brief is optional for old mailboxes.
// An incomplete explicit brief blocks new work until it can be read safely.
export async function readPlan(paths: OrchestratorMailboxPaths): Promise<Plan> {
  let text: string | null;
  try { text = await regularText(path.join(paths.dir, "brief.json"), METADATA_LIMIT); }
  catch (error) {
    if (error instanceof OversizedMailboxFile) return { problem: "brief.json exceeds 16 KiB. Check the plan before dispatch." };
    throw error;
  }
  if (text === null) return {};
  const data = object(text);
  if (!data || !substantive(data.objective) || !substantive(data.acceptance) ||
    !substantive(data.limits) || data.integrator !== "coordinator") {
    return { problem: "Check brief.json. Provide an objective, limits, acceptance and one coordinator integrator." };
  }
  return { brief: {
    objective: publicSummary(data.objective), limits: publicSummary(data.limits), acceptance: publicSummary(data.acceptance),
    hash: digest(text),
  } };
}

export function receiptFields(body: string) {
  function field(key: string) {
    const hits = [...body.matchAll(new RegExp("^" + key + ":[ \\t]*([^\\r\\n]*)", "gim"))];
    return hits.length === 1 ? hits[0][1].trim() : "";
  }
  return {
    conclusion: publicSummary(field("Conclusion")), evidence: publicSummary(field("Evidence"), 400),
    files: publicSummary(field("Files")), tests: publicSummary(field("Tests"), 400), blockers: publicSummary(field("Blockers")),
  };
}

export function sufficientResult(body: string): boolean {
  const result = receiptFields(body);
  return [result.conclusion, result.evidence, result.tests].every(v => substantive(v) && v !== "Private details hidden") &&
    (/^none\.?$/i.test(result.files) || (substantive(result.files) && result.files !== "Private details hidden")) &&
    /^(?:none|no)\.?$/i.test(result.blockers);
}

type Review = Pick<TaskRecord, "decision" | "verification" | "verdict" | "verifiedAt" | "discriminatingTest" | "reviewIssue" | "requiresContrast">;

async function inspectResult(
  paths: OrchestratorMailboxPaths, plan: Plan, file: string, row: TaskRecord, now: string,
): Promise<Review> {
  const result = await regularText(path.join(paths.repliesDir, file));
  const body = result && row.attempt ? completeBody(result, file, row.attempt) : null;
  if (!result || !body || digest(result) !== row.resultDigest) return { reviewIssue: REPLY_CHANGED };
  // A synthesis may consume a complete result before the coordinator reviews
  // it. Validate the assignment as well as the response at that point.
  const task = await regularText(path.join(paths.tasksDir, file));
  if (!task || digest(task) !== row.taskDigest || plan.problem || row.briefDigest !== plan.brief?.hash) {
    return { reviewIssue: "Task or brief changed. Review a new task." };
  }
  const pathToReview = path.join(paths.dir, "reviews", file + ".json");
  const raw = await regularText(pathToReview, METADATA_LIMIT);
  const data = raw === null ? null : object(raw);
  // An explicit rejection can release the editor even when the worker
  // reported a blocker. It never credits a result or unlocks a synthesis.
  if (data?.verdict !== "reject" && !sufficientResult(body)) return { reviewIssue: "Missing evidence or unresolved blocker" };
  if (raw === null) return row.requiresContrast ? { reviewIssue: "Needs a discriminating test" } : {};
  if (!plan.brief && data?.verdict !== "reject") return { reviewIssue: "Define acceptance in brief.json" };
  if (!data || data.attempt !== row.attempt || data.sha256 !== row.resultDigest || !substantive(data.decision)) {
    return { reviewIssue: "Review does not identify this result and decision" };
  }
  const decision = publicSummary(data.decision);
  if (data.verdict === "conflict" || (row.requiresContrast && !substantive(data.discriminatingTest))) {
    return { decision, requiresContrast: true, verdict: "conflict", reviewIssue: "Needs a discriminating test" };
  }
  if ((data.verdict !== "accept" && data.verdict !== "reject") || !substantive(data.verification)) {
    return { reviewIssue: "Record a decision and independent verification" };
  }
  const verification = publicSummary(data.verification, 400);
  const discriminatingTest = substantive(data.discriminatingTest) ? publicSummary(data.discriminatingTest, 400) : undefined;
  if ([verification, decision, discriminatingTest].includes("Private details hidden")) {
    return { reviewIssue: "Provide non-sensitive review evidence" };
  }
  const same = row.verdict === data.verdict && row.decision === decision && row.verification === verification &&
    row.discriminatingTest === discriminatingTest;
  return { decision, verdict: data.verdict, verification, discriminatingTest,
    verifiedAt: data.verdict === "accept" ? (same && row.verifiedAt ? row.verifiedAt : now) : undefined };
}

// A local file error is repairable. Keep consumers waiting instead of
// permanently refusing a synthesis because a source is temporarily unreadable.
export function blockedSource(tasks: Record<string, TaskRecord>, issues: Map<string, string>, dependencies?: string[]) {
  if (!issues.size) return;
  const pending = new Set(dependencies);
  for (const dep of pending) {
    if (issues.has(dep)) return "Waiting for a valid dependency " + dep;
    for (const parent of tasks[dep]?.dependencies ?? []) pending.add(parent);
  }
}

export function blockedContext(issues: Map<string, string>, roles: string[]): string | undefined {
  for (const file of issues.keys()) {
    const source = parseTaskFileName(file);
    if (source && roles.includes(source.agent + "-" + source.name)) return file;
  }
}

// Check the files again after a slow provider call or a checkpoint. Include
// transitive inputs and never treat a missing v1 digest as confirmed evidence.
export async function assignmentProblem(
  paths: OrchestratorMailboxPaths, tasks: Record<string, TaskRecord>, file: string,
  input: Pick<TaskRecord, "taskDigest" | "briefDigest" | "dependencies">, now: string,
  issues: Map<string, string>,
): Promise<string | undefined> {
  const issue = issues.get(file) ?? blockedSource(tasks, issues, input.dependencies);
  if (issue) return issue;
  try {
    const text = await regularText(path.join(paths.tasksDir, file));
    const plan = await readPlan(paths);
    if (!text || (input.taskDigest && (digest(text) !== input.taskDigest || input.briefDigest !== plan.brief?.hash)) || plan.problem) {
      return "Task or brief changed. Restore the original or publish a new task.";
    }
    if (issues.size) {
      const task = parseTaskContent(text).content;
      const blocked = task?.kind === "work" && blockedContext(issues, task.contextFrom);
      if (blocked) return "Waiting for valid context from " + blocked;
    }
    const pending = new Set(input.dependencies);
    for (const dep of pending) {
      const source = tasks[dep];
      const issue = "Dependency needs review: " + dep;
      if (source?.state !== "replied" || source.protocol !== 2 || source.publication !== "complete" || source.reviewIssue) return issue;
      const review = await inspectResult(paths, plan, dep, source, now);
      if (review.reviewIssue || review.verdict === "reject" || review.verdict === "conflict") return issue;
      for (const parent of source.dependencies ?? []) pending.add(parent);
    }
  } catch (error) {
    return rememberOversize(issues, error);
  }
}

// Process prerequisites first even if a checkpoint reordered its keys.
// Cycles and missing entries cannot provide a usable source.
export function reviewOrder(tasks: Record<string, TaskRecord>): string[] {
  const parents = new Map<string, number>();
  const children = new Map<string, string[]>();
  const ready: string[] = [];
  for (const [file, row] of Object.entries(tasks)) {
    if (!row.dependencies?.length) ready.push(file);
    else parents.set(file, row.dependencies.length);
    for (const dep of row.dependencies ?? []) {
      const users = children.get(dep) ?? [];
      users.push(file);
      children.set(dep, users);
    }
  }
  for (const file of ready) {
    for (const child of children.get(file) ?? []) {
      const remaining = parents.get(child)! - 1;
      if (remaining) parents.set(child, remaining);
      else { parents.delete(child); ready.push(child); }
    }
  }
  return ready.concat([...parents.keys()]);
}

// Never evaluate a test command from a workspace. Verification records the
// coordinator's explicit independent check of one immutable result, not a
// claim that ATHENA executed it. Revalidate it on reopen and on every scan.
export async function reconcileReview(
  paths: OrchestratorMailboxPaths, plan: Plan, file: string, row: TaskRecord, now: string, usable: Set<string>,
  issues: Map<string, string>,
): Promise<boolean> {
  const candidate = row.protocol === 2 && row.state === "replied" && row.publication === "complete";
  if (!candidate && !row.verdict && !row.verifiedAt && !row.reviewIssue) return false;
  let next: Review = {};
  const missing = row.dependencies?.find(dep => !usable.has(dep));
  if (candidate) {
    try { next = issues.has(file) ? { reviewIssue: issues.get(file) } : await inspectResult(paths, plan, file, row, now); }
    catch (error) { next = { reviewIssue: rememberOversize(issues, error) }; }
    if (missing && next.verdict !== "reject" && next.reviewIssue !== REPLY_CHANGED) next = { reviewIssue: "Dependency needs review: " + missing };
    if (!next.reviewIssue && next.verdict !== "reject" && next.verdict !== "conflict") usable.add(file);
  }
  const changed = row.decision !== next.decision || row.verdict !== next.verdict || row.verification !== next.verification ||
    row.verifiedAt !== next.verifiedAt || row.discriminatingTest !== next.discriminatingTest || row.reviewIssue !== next.reviewIssue;
  row.decision = next.decision;
  row.verdict = next.verdict;
  row.verification = next.verification;
  row.verifiedAt = next.verifiedAt;
  row.discriminatingTest = next.discriminatingTest;
  row.reviewIssue = next.reviewIssue;
  if (next.requiresContrast) row.requiresContrast = true;
  return changed;
}
