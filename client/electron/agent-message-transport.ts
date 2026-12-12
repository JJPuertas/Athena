import { terminalInputWritesForKind, type TerminalInputWrite } from "./input-sequencing.js";
import { runDictationWrites, type DictationWritesResult } from "./dictation-submit.js";
import { chunkPtyWrite, PTY_WRITE_CHUNK_DELAY_MS } from "./pty-write.js";

export type EnvelopeResult = "queued" | "written" | "failed" | "uncertain";
type Transport = {
  current(): boolean;
  asking(): boolean;
  write(data: string): Promise<void>;
  delay(ms: number): Promise<void>;
};

// Don't retry a rejected write: a PTY can consume bytes before the host loses its acknowledgement.
// Only an envelope held before the first byte can safely return to the queue.
export async function writeAgentEnvelope(
  kind: string, text: string, platform: string, transport: Transport,
): Promise<EnvelopeResult> {
  let started = false;
  try {
    for (const step of terminalInputWritesForKind(kind, text, platform)) {
      // Split above the Windows PTY host so that a prompt arriving while the
      // console drains can stop the next chunk as well as the final Enter.
      const chunks = platform === "win32" ? chunkPtyWrite(step.data) : [step.data];
      for (let index = 0; index < chunks.length; index++) {
        if (index) await transport.delay(PTY_WRITE_CHUNK_DELAY_MS);
        if (!transport.current()) return started ? "uncertain" : "failed";
        if (transport.asking()) return started ? "uncertain" : "queued";
        started = true;
        await transport.write(chunks[index]);
      }
      if (step.delayAfterMs) await transport.delay(step.delayAfterMs);
    }
    return "written";
  } catch {
    return started ? "uncertain" : "failed";
  }
}

// A dictation and an automated envelope must never submit one another's
// text. The keyboard remains available and interrupts either sequence.
export class PaneInputGate {
  private writing = false;
  private review = false;
  private revision = 0;

  get hold(): "busy" | "awaiting-user" | null {
    return this.writing ? "busy" : this.review ? "awaiting-user" : null;
  }

  externalInput(human: boolean): void {
    this.revision++;
    if (human) this.review = false;
  }

  async send(kind: string, text: string, platform: string, transport: Transport): Promise<EnvelopeResult> {
    if (this.hold) return "queued";
    this.writing = true;
    const before = this.revision;
    try {
      const result = await writeAgentEnvelope(kind, text, platform, {
        ...transport, current: () => before === this.revision && transport.current(),
      });
      if (result === "uncertain") this.review = true;
      return result;
    } finally { this.writing = false; }
  }

  async dictate(writes: TerminalInputWrite[], transport: Transport): Promise<DictationWritesResult | "busy"> {
    if (this.hold) return "busy";
    this.writing = true;
    const before = this.revision;
    try {
      const result = await runDictationWrites(writes, {
        ...transport, write: data => {
          if (before !== this.revision || !transport.current()) throw new Error("Pane changed.");
          return transport.write(data);
        },
      });
      if (result === "held-before-enter" || result === "failed-after-paste") this.review = true;
      return result;
    } finally { this.writing = false; }
  }
}
