import path from "node:path";
import type { OrchestratorMailboxPaths, OrchestratorPane } from "./orchestrator.js";
import { SEND_LIMIT, type Delivery } from "./orchestrator-delivery.js";
import { AMBIGUOUS_STOP, parseTaskFileName, REPLY_CHANGED, type TaskContent } from "./orchestrator-protocol.js";
import type { Plan } from "./orchestrator-review.js";
import type { MailboxState, TaskRecord } from "./orchestrator-state.js";
import type { OrchestratorSnapshot, OrchestratorTaskView, OrchestratorWorkerView } from "./orchestrator-view-types.js";
import { defaultTerminalTitle } from "./terminal-titles.js";

type Source = {
  pane: OrchestratorPane;
  state: MailboxState;
  plan: Plan;
  recovery?: string;
  waiting: Set<string>;
  candidates: Map<string, { content: TaskContent }>;
  waits: Map<string, string>;
  fileIssues: Map<string, string>;
};

// Only short, explicitly named fields can reach the renderer. Do not copy
// launches, errors, prompts, arbitrary pane titles, message IDs or replies.
export function publicSummary(value: string | null | undefined, length = 200): string {
  const line = value?.split(/[\r\n]/, 1)[0].replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069|]/g, " ").trim() ?? "";
  if (/(?:[A-Za-z]:[\\/]|\\\\|(?:^|[\s("'=])(?:\/|~[\\/]|\.{2}[\\/])|:\/\/|[\w.+-]+@[\w.-]+|(?:bearer|password|secret|cookie|api[-_ ]?key|token|authorization|credential|private key)\b|(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-)[\w-]+|[\w+=-]{34,})/i.test(line)) {
    return "Private details hidden";
  }
  return line.length > length ? line.slice(0, length - 1) + "…" : line;
}

function question(value?: string | null): string | null {
  return value && ["trust", "approval", "question", "yes-no"].includes(value) ? value : null;
}

function timestamp(value?: string | number | null): string | null {
  if (value == null || !Number.isFinite(new Date(value).valueOf())) return null;
  return new Date(value).toISOString();
}

function latest(...values: (string | null | undefined)[]): string | null {
  return values.reduce<string | null>((a, b) => b && (!a || a < b) ? b : a, null);
}

function deliveryVisible(key: string, entry: Delivery, state: MailboxState): boolean {
  if (key === "activation") return true;
  const [type, file] = key.split(":");
  const task = state.tasks[file];
  if (!task || !parseTaskFileName(file) || !/^(handoff|resume|reply|question|turn|stall|long)$/.test(type)) return false;
  if (type === "reply") return !task.announcedAt;
  if ((type === "handoff" || type === "resume") && entry.stage === "failed" &&
      (task.inputIssue || (!entry.attempts && state.paused))) return false;
  return task.state === "dispatched" && entry.stage !== "written";
}

function deliveryLabel(stage: Delivery["stage"], paused: boolean): string {
  if (stage === "uncertain") return "Delivery uncertain. Check the pane before taking action.";
  if (stage === "writing") return "Writing to worker";
  if (stage === "queued") return "Queued for worker";
  if (stage === "intent") return "Preparing delivery";
  return paused ? "Dispatch paused" : "Delivery failed before writing";
}

export function projectSnapshot(
  box: Source, coordinator: string, limit: number, occupied: number, live: (role: string) => OrchestratorPane | null,
  mayAbandon: (file: string) => boolean,
): OrchestratorSnapshot {
  const { state } = box;
  const paused = !!state.paused;
  const workers: OrchestratorWorkerView[] = [];
  for (const [role, lease] of Object.entries(state.workers)) {
    const pane = live(role);
    if (!pane) continue;
    workers.push({
      role, paneId: pane.id, attempt: lease.attempt, affected: 0,
      lastSignal: timestamp(pane.lastOutputAt ?? pane.createdAt),
      question: question(pane.question), canStop: !lease.closing && !box.recovery,
    });
  }
  const tasks: OrchestratorTaskView[] = [];
  let total = 0;
  const interrupted = new Set(Object.values(state.tasks)
    .filter(row => row.previous && ["replacement-failed", "launch-pending", "rollback-pending"].includes(row.state))
    .map(row => row.previous!.attempt));
  const files = new Set([...Object.keys(state.tasks), ...box.waiting, ...box.fileIssues.keys()]);
  for (const file of files) {
    const name = parseTaskFileName(file);
    if (!name) continue;
    const role = name.agent + "-" + name.name;
    const current = workers.find(w => w.role === role);
    const task = state.tasks[file] as TaskRecord | undefined;
    const candidate = box.candidates.get(file)?.content;
    const input = candidate?.kind === "work" ? candidate : null;
    const active = task?.state === "dispatched";
    const attempt = task?.attempt ?? null;
    const same = current && attempt === current.attempt;
    const delivery = state.deliveries["resume:" + file] ?? state.deliveries["handoff:" + file];
    const pending = active && delivery && delivery.stage !== "written";
    const asking = active ? question(task.attention) ?? (same ? current.question : null) : null;
    if (current) {
      if (!task || active) current.affected++;
      if (asking && same) current.question = asking;
      if ((pending && ["intent", "writing", "uncertain"].includes(delivery.stage)) ||
        (task && ["launch-pending", "replacement-failed", "rollback-pending", "close-pending"].includes(task.state))) current.canStop = false;
    }
    const model = task?.model ?? input?.model;
    const confirmed = task?.confirmedModel;
    const fileIssue = box.fileIssues.get(file) ?? null;
    // Keep the receipt on disk for revalidation, but never present an older
    // digest or its evidence as the content of an unreadable publication.
    const receipt = fileIssue || box.recovery || task?.reviewIssue === REPLY_CHANGED ? undefined : task;
    // v1 checkpoints predate the publication field. Infer that receipt only
    // in the view so mailboxes already migrated to v2 are covered as well.
    const legacy = receipt?.state === "replied" && receipt.protocol === undefined &&
      (receipt.publication === undefined || receipt.publication === "legacy");
    // Keep an unreadable new assignment visible in the denominator until
    // its protocol can be determined. Do not let a bad file imply 100%.
    const protocol = task?.protocol ?? input?.protocol;
    const unreadable = (!task && !!fileIssue) ||
      (task?.state === "not-dispatched" && task.publication === "engine" && !task.taskDigest);
    if ((protocol === 2 || unreadable) &&
        !["stopped", "obsolete-stop", "close-pending", "superseded", "rolled-back"].includes(task?.state ?? "")) total++;
    const verified = !!(protocol === 2 && !box.recovery && !fileIssue && task?.verdict === "accept" && task.verifiedAt && task.state === "replied" && task.publication === "complete");
    const provider = defaultTerminalTitle(name.agent);
    const wait = box.waits.get(file);
    const canAbandon = !box.recovery && !!task?.replacementAbsent && mayAbandon(file);
    const label = !task ? (wait === "Waiting for role" || !wait ? "waiting to be handed over" : wait)
      : active && attempt && interrupted.has(attempt) ? "Previous worker stopped · awaiting handover resolution"
      : canAbandon ? "Replacement did not start. No saved conversation. Confirm stop or publish stop: true."
      : asking ? "waiting for user (" + asking + ")"
      : active && task.inputIssue && (!pending || delivery.stage === "failed") ? task.inputIssue
      : pending ? deliveryLabel(delivery.stage, paused)
      : legacy ? "Legacy v1 · provisional reply"
      : task.reviewIssue ?? (task.verdict === "reject" ? "Rejected by coordinator"
      : verified ? "Verified" : taskStateLabel(task));
    tasks.push({
      file, role, worker: provider + " · " + name.name, provider,
      state: task?.state ?? "waiting", fileIssue,
      label: fileIssue ? (task?.state === "superseded" ? "Cancelled · " : "") + fileIssue : publicSummary(label),
      objective: publicSummary(task?.objective ?? input?.objective), model: publicSummary(model) || null,
      confirmedModel: publicSummary(confirmed) || null, effort: task?.effort ?? input?.effort ?? null,
      attempt, question: asking, delivery: fileIssue && delivery?.stage === "failed" ? null : delivery?.stage ?? null,
      publication: legacy ? "legacy" : receipt?.publication ?? null,
      dependencies: [...(task?.dependencies ?? input?.dependencies ?? [])],
      lastSignal: latest(timestamp(task?.receivedAt), timestamp(task?.at), timestamp(task?.verifiedAt), active && same ? current.lastSignal : null),
      sha256: receipt?.resultDigest && /^[a-f0-9]{64}$/.test(receipt.resultDigest) ? receipt.resultDigest : null,
      edits: (task?.edits ?? input?.edits ?? []).map(name => publicSummary(name, 240)),
      conclusion: publicSummary(receipt?.conclusion), files: publicSummary(receipt?.files),
      tests: publicSummary(receipt?.tests, 400), blockers: publicSummary(receipt?.blockers),
      verification: publicSummary(receipt?.verification, 400), discriminatingTest: publicSummary(receipt?.discriminatingTest, 400),
      verdict: receipt?.verdict ?? null,
      evidence: publicSummary(receipt?.evidence, 400), decision: publicSummary(receipt?.decision), verified,
      handover: task?.preparedAt ? "handoffs/" + file : null,
      canRestore: !paused && !box.recovery && !current && task?.state === "replacement-failed" && !!task.previous?.sessionId,
      canAbandon,
    });
  }
  tasks.sort((a, b) => parseTaskFileName(a.file)!.number - parseTaskFileName(b.file)!.number || a.file.localeCompare(b.file));
  const events = state.events.slice(-80).map(event => ({
    at: timestamp(event.at) ?? "", text: publicSummary(event.text), file: event.file,
  }));
  const deliveries = Object.entries(state.deliveries)
    .filter(([key, d]) => d.stage !== "written" && deliveryVisible(key, d, state) &&
      !(d.stage === "failed" && box.fileIssues.has(key.split(":")[1])))
    .map(([key, d]) => ({
      key, stage: d.stage, attempts: d.attempts, canRetry: !box.recovery && d.stage === "failed" && d.attempts >= SEND_LIMIT &&
        (!/^(handoff|resume):/.test(key) || (!paused && workers.some(worker => worker.paneId === d.target && !worker.question))),
    }));
  const lastSignal = tasks.reduce<string | null>((last, t) => latest(last, t.lastSignal), latest(
    timestamp(box.pane.lastOutputAt), events.at(-1)?.at, ...workers.map(w => w.lastSignal),
  ));
  return {
    paneId: box.pane.id, coordinator, revision: 0,
    mailboxId: state.id, objective: box.plan.problem ?? box.plan.brief?.objective ?? "",
    limits: box.plan.brief?.limits ?? "", acceptance: box.plan.brief?.acceptance ?? "",
    paused, recovery: box.recovery ?? null, limit, occupied,
    verified: tasks.filter(t => t.verified).length,
    total,
    waiting: tasks.filter(t => t.state === "waiting").length,
    questions: workers.filter(w => w.question).length,
    lastSignal, tasks, workers, deliveries, events,
  };
}

export function statusDocument(view: OrchestratorSnapshot, paths: OrchestratorMailboxPaths, ignored: string[]): string {
  const history = view.tasks.filter(t => t.publication === "legacy");
  const current = view.tasks.filter(t => t.publication !== "legacy");
  const table = (rows: OrchestratorTaskView[]) => [
    "",
    "| Task | Worker | State | Reply |",
    "| --- | --- | --- | --- |",
    ...rows.map(t => `| ${t.file} | ${t.worker} | ${t.label} | ${path.join(paths.repliesDir, t.file)} |`),
  ];
  const lines = [
    "# Orchestrator status",
    view.recovery ?? (view.paused ? "Dispatch paused. Replies are still collected." : "Dispatch enabled."),
    view.coordinator + " · " + view.mailboxId,
    view.objective, view.limits && "Limits: " + view.limits, view.acceptance && "Acceptance: " + view.acceptance,
    `Tasks folder: ${paths.tasksDir}`,
    ...view.deliveries.map(d => `- ${d.key === "activation" ? "Instructions" : d.key}: ${d.stage} (${d.attempts}/${SEND_LIMIT})`),
    `Workers: at most ${view.limit} running at once. ${view.occupied} occupied, ${view.waiting} waiting, ${view.questions} questions.`,
    `Verified: ${view.verified}/${view.total}`,
    ...(history.length ? [`Legacy v1: ${history.length} (provisional, excluded from verification)`] : []),
    ...(current.length ? table(current) : []),
  ];
  if (!view.tasks.length) lines.push("", "No tasks yet.");
  for (const worker of view.workers) {
    if (worker.question) lines.push("", worker.role + " · Waiting for user (" + worker.question + ")");
  }
  for (const task of [...current, ...history]) {
    if (task === history[0]) lines.push("", "## Legacy v1", ...table(history));
    lines.push("", (task.publication === "legacy" ? "### " : "## ") + task.file);
    if (task.objective) lines.push(task.objective);
    if (task.model) lines.push(`Requested ${task.model} · ${task.effort}. Provider: ${task.confirmedModel ?? "unconfirmed"}.`);
    if (task.attempt) lines.push("Attempt: " + task.attempt);
    if (task.dependencies.length) lines.push("Depends on: " + task.dependencies.join(", "));
    if (task.edits.length) lines.push("Edit scope: " + task.edits.join(", "));
    if (task.sha256) lines.push("SHA-256: " + task.sha256);
    if (task.conclusion) lines.push("Conclusion: " + task.conclusion);
    if (task.evidence) lines.push("Evidence: " + task.evidence);
    if (task.files) lines.push("Files: " + task.files);
    if (task.tests) lines.push("Tests: " + task.tests);
    if (task.blockers) lines.push("Blockers: " + task.blockers);
    if (task.verification) lines.push("Verification: " + task.verification);
    if (task.discriminatingTest) lines.push("Discriminating test: " + task.discriminatingTest);
    if (task.decision) lines.push("Decision: " + task.decision);
    if (task.handover) lines.push("Handover: " + task.handover);
  }
  if (ignored.length) lines.push("", "## Ignored task files", "", ...ignored.map(file => "- " + publicSummary(file, 100)));
  return lines.join("\n") + "\n";
}

export function outcomeDocument(view: OrchestratorSnapshot): string {
  const history: string[] = [];
  const work: string[] = [], verified: string[] = [], risks: string[] = [], input: string[] = [];
  if (view.recovery) risks.push(view.recovery);
  if (view.paused) risks.push("Dispatch paused");
  for (const delivery of view.deliveries) {
    if (delivery.stage === "uncertain" || delivery.canRetry) input.push("Inspect " + delivery.key + " · " + delivery.stage);
  }
  for (const worker of view.workers) {
    if (worker.question && !view.tasks.some(t => t.attempt === worker.attempt && t.question)) {
      input.push(worker.role + " · Open the worker pane for " + worker.question);
    }
  }
  for (const task of view.tasks) {
    const prefix = task.file + " · ";
    if (task.publication === "legacy") {
      history.push(prefix + task.label);
      continue;
    }
    if (task.conclusion) work.push(prefix + task.conclusion + " · " + task.files);
    if (task.verified) verified.push(prefix + [task.evidence, task.tests, task.decision, task.verification].filter(Boolean).join(" · "));
    else if (task.state !== "stopped") risks.push(prefix + [task.label, task.decision,
      task.blockers && !/^(?:no|none)\.?$/i.test(task.blockers) ? task.blockers : ""].filter(Boolean).join(" · "));
    if (task.discriminatingTest) (task.verified ? verified : risks).push(prefix + task.discriminatingTest);
    if (task.question) input.push(prefix + "Open the worker pane for " + task.question);
  }
  const section = (heading: string, lines: string[]) =>
    ["", "## " + heading, "", ...(lines.length ? lines.map(line => "- " + line) : ["None recorded."])];
  return ["# Orchestrator outcome", view.objective, view.limits, view.acceptance,
    ...section("Work", work), ...section("Verified by the coordinator", verified),
    ...section("Risks and pending work", risks), ...section("Needs your input", input),
    ...(history.length ? section("Legacy v1 · unverified", history) : []), ""].join("\n");
}

function taskStateLabel(task: TaskRecord): string {
  const settings = task.model && task.effort ? ` (${task.model} · ${task.effort})` : "";
  switch (task.state) {
    case "close-pending": return "Worker exit unconfirmed";
    case "launch-pending":
      if (task.confirmedModel && task.confirmedModel !== task.model) return "Provider reported a different model. Inspect the worker.";
      return "Launch unconfirmed. Restore and reconcile before continuing.";
    case "replacement-failed": return task.previous?.sessionId ? "Replacement failed. Previous conversation reserved."
      : "Replacement unresolved. Check the worker and pending restores.";
    case "rollback-pending": return "Recovering previous attempt.";
    case "rolled-back": return "Previous attempt restored.";
    case "dispatched":
      if (task.publication === "incomplete") return "Waiting for complete publication";
      if (task.longTaskNoticeAt) return "Working for over an hour";
      return `${task.stalledNoticeAt ? "working; nothing moves in its pane" : task.noReplyNoticeAt ? "working; a turn ended without a reply" : "working"}${settings}`;
    case "replied":
      return task.publication === "legacy" ? "Legacy reply · completeness unconfirmed" : "Received · needs review";
    case "not-dispatched":
      if (task.reason === AMBIGUOUS_STOP) return AMBIGUOUS_STOP;
      if (/^(?:Insufficient|Missing dependency|Dependency |Requested model is absent)/.test(task.reason ?? "")) {
        return "not handed over · " + publicSummary(task.reason);
      }
      return task.announcedAt ? "not handed over (ATHENA replied)" : "not handed over";
    case "worker-exited":
      if (task.confirmedModel && task.model !== "default" && task.confirmedModel !== task.model) return "Worker exited after a model mismatch";
      if (task.publication === "late") return "Worker exited · late reply retained";
      if (task.publication === "incomplete") return "Worker exited · incomplete draft preserved";
      return "worker gone (ATHENA replied)";
    case "already-answered":
      return "answered before";
    case "superseded":
      if (task.publication === "late") return "Cancelled · late reply retained";
      if (task.replacementAbsent) return "Failed replacement cancelled by " + task.supersededBy;
      return `dropped, no reply: the worker was closed for ${task.supersededBy ?? "a later task"}`;
    case "obsolete-stop": return "Obsolete stop · newer assignment kept";
    case "stopped":
      if (task.reason?.startsWith("The failed replacement was cancelled.")) return "Failed replacement stopped · files kept";
      return "worker stopped (ATHENA replied)";
  }
}
