// Real engine, clock-controlled providers. No agent, profile or terminal is opened.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrchestratorEngine, orchestratorMailboxPaths } from "../dist-electron/orchestrator.js";

export const first = "01-codex-review.md";
export const second = "02-codex-review.md";
export const third = "03-codex-review.md";
export const work = (header = "", prompt = "Review the interval calculation.") =>
  "model: default\neffort: medium\n" + header + "---\n" + prompt + "\n";

export async function laboratory(t, options = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-test-"));
  const id = options.mailboxId ?? "acf10102";
  const paths = orchestratorMailboxPaths(workspace, id);
  const launches = [], closed = [], sent = [], cancelled = [], logs = [], states = new Map();
  let time = Date.UTC(2026, 3, 10);
  const pane = (id, kind, title, workerOf = null) => ({
    id, kind, title, workerOf, workspace, providerSessionId: "session-" + id,
    createdAt: new Date(time - 30_000).toISOString(),
  });
  const chief = pane(options.chiefId ?? "coordinator", options.kind ?? "gemini", "Coordinator");
  const panes = [chief];
  let serial = 0;
  const host = {
    listPanes: () => panes.map(p => ({ ...p })),
    agentInstalled: async () => true,
    listAgentModels: async () => null,
    now: () => time,
    spawnWorker: async (folder, request) => {
      launches.push(request);
      const worker = pane(options.workerIds?.[launches.length - 1] ?? "worker-" + launches.length, request.kind, request.title, request.repliesPath.split("/")[2]);
      Object.assign(worker, {
        workspace: folder, createdAt: new Date(time).toISOString(),
        providerSessionId: request.resumeSessionId ?? worker.providerSessionId,
        binding: request.binding,
      });
      panes.push(worker);
      return { ...worker };
    },
    closeWorker: async id => {
      const index = panes.findIndex(p => p.id === id);
      if (index < 0) throw new Error("Missing pane");
      panes.splice(index, 1);
      closed.push(id);
    },
    sendMessage: async (to, text, key) => {
      const id = "message-" + ++serial;
      sent.push({ id, to, text, key });
      states.set(id, host.nextState ?? "delivered");
      return id;
    },
    messageState: id => states.get(id) ?? "unknown",
    cancelMessage: (id, target) => {
      if (states.get(id) !== "pending" || !sent.some(message => message.id === id && message.to === target)) return false;
      states.set(id, "failed");
      cancelled.push(id);
      return true;
    },
    ...options.host,
  };
  const makeEngine = () => new OrchestratorEngine(host, {
    setTimer: () => 1, clearTimer: () => {}, log: (...args) => logs.push(args), ...options.engine,
  });
  let engine = makeEngine();
  t.after(() => {
    engine.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  await engine.enable(chief, id);
  sent.length = 0;
  const task = (file = first, text = work()) => fs.writeFileSync(path.join(paths.tasksDir, file), text);
  const reply = (file = first, text = "Reviewed.") => fs.writeFileSync(path.join(paths.repliesDir, file), text);
  const tick = async (count = 2, interval = 1500) => {
    for (let i = 0; i < count; ++i) {
      time += interval;
      await engine.scan();
    }
  };
  const restore = async () => {
    engine.shutdown();
    engine = makeEngine();
    await engine.enable(chief, id, { restored: true });
  };
  const state = () => JSON.parse(fs.readFileSync(paths.statePath, "utf8"));
  return {
    workspace, paths, chief, id, host, get engine() { return engine; },
    launches, closed, sent, cancelled, states, logs, panes, pane,
    task, reply, tick, restore, state,
    row: (file = first) => state().tasks[file],
    to: id => sent.filter(m => m.to === id),
    wait: ms => { time += ms; },
    start: async (body, file = first) => { task(file, body); await tick(); },
    answer: async (body, file = first) => { reply(file, body); await tick(); time += 12_000; },
  };
}
