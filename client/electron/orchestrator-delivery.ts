import { randomUUID } from "node:crypto";
import type { OrchestratorHost } from "./orchestrator.js";

import type { OrchestratorStage } from "./orchestrator-view-types.js";

export type DeliveryStage = OrchestratorStage;
export type Delivery = {
  key: string;
  target: string;
  stage: DeliveryStage;
  id: string | null;
  attempts: number;
  lastAt: number;
};
export const SEND_LIMIT = 3;

export function newDelivery(target: string): Delivery {
  return { target, key: randomUUID(), id: null, stage: "failed", attempts: 0, lastAt: 0 };
}

// A pending message is the only one that can fail with proof that nothing
// reached the PTY. Lost acknowledgements must not type a second copy.
export function reconcileDelivery(host: OrchestratorHost, entry: Delivery): void {
  if (entry.stage === "intent") entry.stage = "uncertain";
  if (!entry.id || !["queued", "writing"].includes(entry.stage)) return;
  const status = host.messageState(entry.id);
  if (status === "pending") entry.stage = "queued";
  else if (status === "writing") entry.stage = "writing";
  else if (status === "delivered") entry.stage = "written";
  else if (status === "failed" && entry.stage === "queued") entry.stage = "failed";
  else entry.stage = "uncertain";
}

export class DeadlineError extends Error {}

export async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DeadlineError("Operation timed out.")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export async function advanceDelivery(
  host: OrchestratorHost, entry: Delivery, target: string, text: string, save: () => Promise<void>,
  stillAddressed: () => Promise<boolean>,
): Promise<void> {
  reconcileDelivery(host, entry);
  if (entry.stage !== "failed" || entry.attempts >= SEND_LIMIT) return;
  const elapsed = host.now() - entry.lastAt;
  if (entry.attempts && elapsed >= 0 && elapsed < entry.attempts * 1500) return;
  entry.attempts++;
  entry.lastAt = host.now();
  entry.id = null;
  entry.target = target;
  entry.stage = "intent";
  await save();
  // The checkpoint may have yielded to a quit, a reassignment or a user prompt.
  // No call to the transport means we can safely try when the pane is ready.
  if (!await stillAddressed()) {
    entry.stage = "failed";
    entry.attempts--;
    await save();
    return;
  }
  try {
    entry.id = await bounded(host.sendMessage(target, text, entry.key), 5000);
    entry.stage = entry.id ? "queued" : "uncertain";
  } catch (error) {
    // The host rejects only before queue admission. A timeout is not a rejection.
    entry.stage = error instanceof DeadlineError ? "uncertain" : "failed";
  }
  reconcileDelivery(host, entry);
  await save();
}

// Preserve ordering inside each mailbox. A slow provider only occupies one of
// the slots, and repeated timer ticks cannot accumulate an unbounded backlog.
export class MailboxQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit = 4) {}

  busy(id: string): boolean { return this.tails.has(id); }

  run<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = async () => {
      if (this.running >= this.limit) await new Promise<void>(ready => this.waiters.push(ready));
      else this.running++;
      try { return await work(); }
      finally {
        const next = this.waiters.shift();
        if (next) next();
        else this.running--;
      }
    };
    const previous = this.tails.get(id) ?? Promise.resolve();
    const job = previous.then(run, run);
    this.tails.set(id, job);
    const clear = () => { if (this.tails.get(id) === job) this.tails.delete(id); };
    void job.then(clear, clear);
    return job;
  }
}
