export type SessionDiscoverySteps = {
  /** The pane is running, and has no conversation. */
  isSearching: () => boolean;
  probe: () => Promise<string | null>;
  /** Binds the id; false when another pane bound it first or the pane stopped. */
  attach: (sessionId: string) => boolean;
  wait: (ms: number) => Promise<void>;
  /** Return null after the last probe for providers with a bounded search. */
  delayMs: (attempt: number) => number | null;
};

/**
 * Probes until the pane has its conversation or stops looking. A probe that
 * finishes after the pane stopped binds nothing, and losing a race for an id
 * to another pane only means probing again.
 */
export async function runSessionDiscovery(steps: SessionDiscoverySteps): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    if (!steps.isSearching()) return null;
    const sessionId = await steps.probe();
    if (sessionId && steps.isSearching() && steps.attach(sessionId)) return sessionId;
    const delay = steps.delayMs(attempt);
    if (delay == null) return null;
    await steps.wait(delay);
  }
}
