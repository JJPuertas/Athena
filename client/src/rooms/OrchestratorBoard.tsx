import "./orchestrator-board.css";
import { useEffect, useRef, useState } from "react";
import {
  AlertCircle, ArrowRight, Check, ChevronDown, ChevronRight, CircleHelp, FileText, History, Network,
  Pause, Play, RotateCcw, Square, SquareArrowOutUpRight,
} from "lucide-react";
import { desktop, type EmbeddedTerminalKind, type EmbeddedTerminalSession } from "../electron";
import type {
  OrchestratorAction, OrchestratorSnapshot as Snapshot, OrchestratorTaskView as Task, OrchestratorWorkerView as Worker,
} from "../../electron/orchestrator-view-types";
import { AgentGlyph } from "../components/AgentGlyph";
import { orchestratorModeOn, orchestratorPermissions } from "../orchestrator-mode";

type Props = {
  panes: EmbeddedTerminalSession[];
  reveal: (paneId: string) => void;
};
type Payload<T> = T extends OrchestratorAction ? Omit<T, "revision" | "paneId" | "mailboxId"> : never;
type Run = (action: Payload<OrchestratorAction>) => void;

function time(value: string | null) {
  return value ? <time dateTime={value} title={new Date(value).toLocaleString()}>
    {new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
  </time> : "—";
}

// A subscription can beat the initial request or an action's response.
// Always keep the latest main-process snapshot for this visible coordinator.
function useMailbox(id: string, { panes, reveal }: Props) {
  const [view, setView] = useState<Snapshot | null>();
  const [error, setError] = useState(false);
  const [load, setLoad] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const latest = useRef({ panes, reveal });
  latest.current = { panes, reveal };
  const receive = (next: Snapshot) => {
    if (next.paneId === id) setView(current => !current || current.revision < next.revision ? next : current);
  };
  useEffect(() => {
    let active = true;
    mounted.current = true;
    const unsubscribe = desktop.onOrchestratorSnapshot(next => { if (active) receive(next); });
    const unavailable = () => { if (active) setView(current => current ?? null); };
    void desktop.orchestratorSnapshot(id).then(next => {
      if (active && next) receive(next);
      else unavailable();
    }, unavailable);
    return () => { mounted.current = active = false; unsubscribe(); };
  }, [id, load]);

  const reload = () => { setView(undefined); setError(false); setLoad(value => value + 1); };
  const run: Run = async action => {
    if (pending.current || !view || view.recovery) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try {
      const next = await desktop.orchestratorAction({
        ...action, paneId: id, mailboxId: view.mailboxId, revision: view.revision,
      });
      if (!mounted.current || next.paneId !== id || next.mailboxId !== view.mailboxId) return;
      receive(next);
      if (action.kind === "inspect") {
        const pane = latest.current.panes.find(p => p.id === action.workerPaneId && p.status === "running");
        if (!pane || !next.workers.some(w => w.paneId === pane.id && w.attempt === action.attempt)) throw new Error();
        latest.current.reveal(pane.id);
      }
    } catch {
      if (mounted.current) setError(true);
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return { view, busy, error, reload, run };
}

export function OrchestratorBoard(props: Props) {
  const coordinators = props.panes.filter(p => p.status === "running" && orchestratorModeOn(p));
  const [selection, select] = useState("");
  const [expanded, expand] = useState(false);
  const coordinator = coordinators.find(p => p.id === selection) ?? coordinators[0];
  if (!coordinator) return null;
  return <Mailbox key={coordinator.id} {...props} id={coordinator.id} expanded={expanded} expand={expand}>
    {coordinators.length > 1 && <select aria-label="Coordinator mailbox" value={coordinator.id}
      onChange={event => select(event.target.value)}>
      {coordinators.map((pane, index) => <option key={pane.id} value={pane.id}>{index + 1} · {pane.title}</option>)}
    </select>}
  </Mailbox>;
}

function Mailbox({ id, expanded, expand, children, ...props }: Props & {
  id: string; expanded: boolean; expand: (value: boolean) => void; children: React.ReactNode;
}) {
  const { view, busy, error, reload, run } = useMailbox(id, props);
  const toggle = useRef<HTMLButtonElement>(null);
  const pending = busy || !!view?.recovery;
  const [file, select] = useState("");
  const current = view?.tasks.filter(t => t.publication !== "legacy") ?? [];
  const history = view?.tasks.filter(t => t.publication === "legacy") ?? [];
  const selected = view?.tasks.find(t => t.file === file) ?? view?.tasks.find(t => t.question)
    ?? current.find(t => t.delivery === "uncertain" || t.canRestore || t.canAbandon)
    ?? view?.tasks.find(t => t.fileIssue)
    ?? current.find(t => t.state === "dispatched") ?? current.find(t => t.state === "waiting") ?? current[0] ?? history[0];
  const worker = view?.workers.find(w => w.role === selected?.role && w.attempt === selected.attempt);
  const live = worker && props.panes.some(p => p.id === worker.paneId && p.status === "running");
  const needsReview = view?.deliveries.some(d => d.stage === "uncertain" || d.canRetry);
  return (
    <section className="orchestratorBoard" aria-label="Orchestrator board"
      onKeyDown={event => {
        if (event.key !== "Escape" || !expanded || event.defaultPrevented) return;
        event.stopPropagation();
        expand(false);
        toggle.current?.focus();
      }}>
      <div className="boardHeader">
        <button ref={toggle} type="button" className="boardToggle" aria-label="Orchestrator board"
          aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Network size={15} className="boardMark" />
          <strong>Orchestrator</strong>
          {view && <span className="boardCoordinator">{view.coordinator} · <code>{view.mailboxId}</code></span>}
        </button>
        {children}
        {view && <>
          <div className="boardStats">
            {view.total > 0 || !history.length
              ? <span title="Protocol 2 verification excludes legacy replies"><b>{view.verified}/{view.total}</b> verified</span>
              : <span>Legacy v1 · {history.length} unverified</span>}
            <span title={`${view.occupied} occupied or reserved`}><b>{view.workers.length}/{view.limit}</b> workers</span>
            {view.occupied > view.workers.length && <span>{view.occupied - view.workers.length} reserved</span>}
            <span><b>{view.waiting}</b> waiting</span>
            {view.questions > 0 && <span className="boardWarning"><CircleHelp size={13} /> {view.questions} question{view.questions === 1 ? "" : "s"}</span>}
            {(view.recovery || view.paused) && <span className="boardWarning">Paused</span>}
            {needsReview && <span className="boardWarning">Check delivery</span>}
          </div>
          {expanded && <button type="button" aria-disabled={pending}
            onClick={event => { if (!pending && event.detail < 2) run({ kind: view.paused ? "resume" : "pause" }); }}
            title="Pause new assignments while keeping workers and reply tracking active">
            {view.paused ? <Play size={12} /> : <Pause size={12} />}
            {view.paused ? "Resume dispatch" : "Pause dispatch"}
          </button>}
        </>}
      </div>
      {expanded && <div className="boardBody" aria-busy={busy}>
        {view === undefined && <div className="boardNotice" role="status">Reading mailbox…</div>}
        {(error || view === null) && <div className="boardNotice boardWarning" role="alert">
          <AlertCircle size={14} />{error ? "Action unavailable. Check the current pane and mailbox." : "Mailbox unavailable."}
          <button type="button" onClick={reload}>Reload board</button>
        </div>}
        {view && <>
          <div className="boardGoal">
            <div>
              <strong>{view.objective || "Waiting for a coordinator objective"}</strong>
              {view.limits && <p>Limits · {view.limits}</p>}
              {view.acceptance && <p>Acceptance · {view.acceptance}</p>}
            </div>
            <div className="boardContext">
              <span>Last signal {time(view.lastSignal)}</span>
              <details>
                <summary>Worker permissions</summary>
                <p>{orchestratorPermissions}</p>
              </details>
            </div>
          </div>
          {view.recovery ? <div className="boardNotice boardWarning" role="alert">{view.recovery}</div>
            : view.paused && <div className="boardNotice">
              Dispatch paused. Workers continue and replies are collected. Switching the mode off stops tracking.
            </div>}
          {view.workers.filter(w => w.question && !view.tasks.some(t => t.attempt === w.attempt && t.question)).map(w =>
            <div className="boardNotice boardWarning" role="status" key={w.paneId}>
              <CircleHelp size={14} /> {w.role} · Waiting for user ({w.question})
              <button type="button" className="boardQuestion" disabled={pending ||
                !props.panes.some(p => p.id === w.paneId && p.status === "running")}
                onClick={() => run({ kind: "inspect", workerPaneId: w.paneId, role: w.role, attempt: w.attempt })}>
                <SquareArrowOutUpRight size={12} />Open question
              </button>
            </div>)}
          {view.deliveries.filter(d => d.stage === "failed" || d.stage === "uncertain").map(d =>
            <div key={d.key} className="boardNotice boardWarning" role="status">
              <AlertCircle size={14} /> {d.key === "activation" ? "Instructions" : d.key}
              {d.stage === "uncertain" ? " · Delivery uncertain. Check the pane before sending anything." : " · Failed before writing"}
              {d.canRetry && <button type="button" disabled={pending} onClick={() => run({ kind: "retry", key: d.key })}>
                <RotateCcw size={12} /> Retry delivery
              </button>}
            </div>)}
          {!selected ? <div className="boardEmpty"><FileText size={18} />
            <strong>No tasks yet</strong>Assignments will appear here as the coordinator publishes them.
          </div> : <div className="boardWork">
            <div className="boardTasks" role="group" aria-label="Mailbox tasks">
              {current.map(task => <TaskItem key={task.file} task={task} selected={task.file === selected.file} select={select} />)}
              {history.length > 0 && <details className="boardLegacy" open={!view.total || selected.publication === "legacy"}>
                <summary>Legacy v1 · {history.length} unverified</summary>
                {history.map(task => <TaskItem key={task.file} task={task} selected={task.file === selected.file} select={select} />)}
              </details>}
            </div>
            <TaskDetail key={selected.file} view={view} task={selected} worker={live ? worker : undefined} disabled={pending} run={run} />
          </div>}
        </>}
      </div>}
    </section>
  );
}

function TaskItem({ task, selected, select }: { task: Task; selected: boolean; select: (file: string) => void }) {
  const attention = !!task.question || !!task.fileIssue || task.delivery === "uncertain" || task.state === "replacement-failed";
  return <button type="button" className="boardTask" aria-pressed={selected} aria-label={"Select " + task.file}
    onClick={() => select(task.file)}>
    <code>{task.file.split("-")[0]}</code>
    <AgentGlyph kind={task.role.split("-")[0] as EmbeddedTerminalKind} size="small" />
    <span><strong>{task.worker}</strong>
      <span className={attention ? "boardWarning" : task.verified ? "boardOk" : ""}>{task.label}</span>
    </span>
    {attention ? <CircleHelp className="boardWarning" size={15} /> :
      task.verified ? <Check className="boardOk" size={15} /> : <ChevronRight size={13} />}
  </button>;
}

function TaskDetail({ view, task, worker, disabled, run }: {
  view: Snapshot; task: Task; worker?: Worker; disabled: boolean; run: Run;
}) {
  const [history, showHistory] = useState(false);
  const [confirm, setConfirm] = useState<Worker | number | null>(null);
  const stop = useRef<HTMLButtonElement>(null);
  const workerAction = (kind: "stop" | "inspect") => {
    if (worker) run({ kind, workerPaneId: worker.paneId, role: worker.role, attempt: worker.attempt });
  };
  const cancel = () => { setConfirm(null); requestAnimationFrame(() => stop.current?.focus()); };
  const currentTask = task.state === "dispatched" ||
    !view.tasks.some(t => t.attempt === task.attempt && t.state === "dispatched");
  const abandon = task.canAbandon && !!task.attempt;
  const releasing = abandon && confirm === view.revision;
  const stopping = confirm && typeof confirm !== "number" && worker && currentTask && worker.canStop && confirm.paneId === worker.paneId &&
    confirm.attempt === worker.attempt && confirm.affected === worker.affected && confirm.question === worker.question;
  useEffect(() => {
    if (confirm && !stopping && !releasing) setConfirm(null);
  }, [confirm, stopping, releasing]);
  return <div className="boardDetail">
    <div className="boardRelation"><span>{view.coordinator}</span><ArrowRight size={13} />
      <strong>{task.worker}</strong><code>{task.file}</code>
    </div>
    {task.objective && <p>{task.objective}</p>}
    <div className={task.question || task.fileIssue ? "boardWarning" : task.verified ? "boardOk" : "boardState"}
      role={task.fileIssue ? "status" : undefined}>{task.label}</div>
    <dl>
      <dt>Requested</dt><dd>{task.model ?? "—"}{task.effort && " · " + task.effort}</dd>
      <dt>Provider</dt><dd>{task.provider} · {task.confirmedModel ?? "Unconfirmed"}</dd>
      <dt>Attempt</dt><dd><code title={task.attempt ?? undefined}>{task.attempt?.slice(0, 8) ?? "—"}</code> · {time(task.lastSignal)}</dd>
      {task.delivery && <><dt>Delivery</dt><dd>{task.delivery}</dd></>}
      {task.dependencies.length > 0 && <><dt>Depends on</dt><dd>{task.dependencies.join(", ")}</dd></>}
      {task.edits.length > 0 && <><dt>Edit scope</dt><dd>{task.edits.join(", ")}</dd></>}
      {task.conclusion && <><dt>Conclusion</dt><dd>{task.conclusion}</dd></>}
      <dt>Evidence</dt><dd>{task.evidence || (task.publication === "engine" ? "ATHENA notice" : "None recorded")}</dd>
      {task.files && <><dt>Files</dt><dd>{task.files}</dd></>}
      {task.tests && <><dt>Tests</dt><dd>{task.tests}</dd></>}
      {task.blockers && <><dt>Blockers</dt><dd>{task.blockers}</dd></>}
      {task.verification && <><dt>Verification</dt><dd>{task.verification}</dd></>}
      {task.discriminatingTest && <><dt>Contrast</dt><dd>{task.discriminatingTest}</dd></>}
      {task.decision && <><dt>Decision</dt><dd>{task.decision}</dd></>}
      {task.handover && <><dt>Handover</dt><dd><code>{task.handover}</code></dd></>}
    </dl>
    {stopping || releasing ? <div className="boardConfirm" role="group" aria-label="Confirm worker stop"
      onMouseDown={event => { if (event.detail > 1) event.preventDefault(); }}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); }
      }}>
      {releasing ? <p>Cancel the failed replacement and all unfinished work for {task.worker}, including queued tasks?
        The previous worker exited. Existing files are kept.</p> :
        worker && <p>Close {task.worker} and cancel {worker.affected} unfinished task{worker.affected === 1 ? "" : "s"}?
          This includes work waiting on disk. Existing replies are kept.</p>}
      <button type="button" className="boardStop" disabled={disabled || (!releasing && !worker?.canStop)}
        onClick={event => {
          if (event.detail > 1) return;
          setConfirm(null);
          if (releasing && task.attempt) run({ kind: "abandon", file: task.file, attempt: task.attempt });
          else workerAction("stop");
        }}>Confirm stop</button>
      <button type="button" autoFocus onClick={event => { if (event.detail < 2) cancel(); }}>Cancel</button>
    </div> : <div className="boardActions">
      <button type="button" className={task.question ? "boardQuestion" : ""} disabled={disabled || !worker}
        onClick={() => workerAction("inspect")}><SquareArrowOutUpRight size={12} />{task.question ? "Open question" : "Open worker"}</button>
      <button type="button" disabled={disabled || !task.attempt}
        onClick={() => run({ kind: "prepare", file: task.file })}><FileText size={13} />Prepare handover</button>
      {task.canRestore && <button type="button" disabled={disabled} onClick={() => run({ kind: "restore", file: task.file })}>
        <RotateCcw size={12} /> Restore attempt
      </button>}
      <button type="button" className="boardStop" ref={stop} disabled={disabled || (!abandon && (!worker?.canStop || !currentTask))}
        onClick={() => setConfirm(abandon ? view.revision : worker ?? null)}><Square size={11} />
        {abandon ? "Stop failed attempt" : "Stop worker"}</button>
    </div>}
    <button type="button" className="boardHistory" aria-expanded={history} onClick={() => showHistory(!history)}>
      <History size={13} />Event history {history ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}
    </button>
    {history && <ol>{[...view.events].reverse().map((entry, index) =>
      <li key={index}>{time(entry.at)}<span>{entry.file && <code>{entry.file} · </code>}{entry.text}</span></li>)}</ol>}
  </div>;
}
