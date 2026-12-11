import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { backendPathEnv, mergePythonPath, resolveBackendParent } from "./backend.js";
import { defaultPythonExecutable } from "./platform.js";

/** The voice process is stopped after this long without a dictation session. */
export const VOICE_IDLE_MS = 600_000;
/** 30 s of PCM16 at 16 kHz: more than this waiting to be written means dictation fell behind. */
export const VOICE_MAX_QUEUED_BYTES = 960_000;

export type VoiceEvent =
  | { event: "status"; state: "loading" | "ready" | "stopped"; device?: "cuda" | "cpu" | "fake" }
  | { event: "provisional" | "final"; session: string; text: string }
  | { event: "finished"; session: string }
  | { event: "error"; session: string | null; message: string };

export type VoiceLaunch = { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string };

const FRAME_COMMAND = 1;
const FRAME_AUDIO = 2;
const FELL_BEHIND_MESSAGE = "Dictation fell behind and stopped.";

/** One frame for the worker's stdin: 1 byte type, 4 bytes little-endian length, then the data. */
export function encodeVoiceFrame(kind: 1 | 2, payload: Uint8Array): Buffer {
  const frame = Buffer.alloc(5 + payload.length);
  frame.writeUInt8(kind, 0);
  frame.writeUInt32LE(payload.length, 1);
  frame.set(payload, 5);
  return frame;
}

/** Turns the child's stdout into JSON objects, one per line; raw UTF-8 and ASCII-escaped JSON both decode. */
export class JsonLineDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";

  push(chunk: Buffer): unknown[] {
    this.pending += this.decoder.write(chunk);
    const values: unknown[] = [];
    let newline = this.pending.indexOf("\n");
    while (newline >= 0) {
      const line = this.pending.slice(0, newline).trim();
      this.pending = this.pending.slice(newline + 1);
      if (line) {
        try {
          values.push(JSON.parse(line));
        } catch {
          // A line that is not JSON is library noise, not an event. Its text is never kept.
        }
      }
      newline = this.pending.indexOf("\n");
    }
    return values;
  }
}

export class VoiceLineDecoder {
  private readonly lines = new JsonLineDecoder();

  push(chunk: Buffer): VoiceEvent[] {
    return this.lines.push(chunk).filter(isVoiceEvent);
  }
}

function isVoiceEvent(value: unknown): value is VoiceEvent {
  return typeof value === "object" && value !== null && typeof (value as { event?: unknown }).event === "string";
}

/** How to start the voice worker or the component installer, in the packaged app and in development. */
export function resolveVoiceLaunch(appRoot: string, voiceDir: string, mode: "worker" | "install"): VoiceLaunch {
  const flag = mode === "worker" ? "--voice-worker" : "--voice-install";
  const env: NodeJS.ProcessEnv = { ...process.env, ...backendPathEnv(), HF_HUB_OFFLINE: "1" };
  if (appRoot.includes(".asar")) {
    const parent = path.dirname(appRoot);
    const executable = process.platform === "win32" ? "athena-backend.exe" : "athena-backend";
    return {
      command: path.join(parent, "backend-runtime", "athena-backend", executable),
      args: [flag, "--voice-dir", voiceDir],
      // The frozen runtime holds the backend package: keep host modules from shadowing it.
      env: { ...env, PYTHONPATH: "" },
      cwd: parent,
    };
  }
  const python =
    process.env.CONTEXT_WORKSPACE_VOICE_PYTHON?.trim() ||
    process.env.CONTEXT_WORKSPACE_PYTHON?.trim() ||
    defaultPythonExecutable();
  const backendParent = resolveBackendParent(appRoot);
  return {
    command: python,
    args: ["-m", mode === "worker" ? "backend.voice.worker" : "backend.voice.install", "--voice-dir", voiceDir],
    env: { ...env, PYTHONPATH: mergePythonPath(backendParent, process.env.PYTHONPATH) },
    cwd: backendParent,
  };
}

type VoiceWorkerOptions = {
  launch: () => VoiceLaunch;
  onEvent: (event: VoiceEvent) => void;
  idleMs?: number;
  /** How long stop() waits for the process to exit before it kills it outright. */
  stopTimeoutMs?: number;
  spawnImpl?: typeof nodeSpawn;
};

type Running = { child: ChildProcess; decoder: VoiceLineDecoder; queue: { session: string; frame: Buffer }[]; queuedBytes: number; blocked: boolean };

/**
 * Owns the voice process: starts it with the first session, writes frames with backpressure, reports an
 * unexpected exit once, stops it after a quiet spell, and kills it on dispose. Dictated text only travels
 * through onEvent; nothing is logged.
 */
export class VoiceWorkerHost {
  private readonly options: VoiceWorkerOptions;
  private running: Running | null = null;
  private active: string | null = null;
  private stopping: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private refusal: string | null = null;

  constructor(options: VoiceWorkerOptions) {
    this.options = options;
  }

  /** While a reason is set, start() refuses with that message instead of launching the process. */
  refuseStarts(reason: string | null): void {
    this.refusal = reason;
  }

  start(session: string, corrections: [string, string][]): void {
    if (this.refusal !== null || this.stopping) {
      this.options.onEvent({ event: "error", session, message: this.refusal ?? "The voice process is stopping. Try again in a moment." });
      return;
    }
    this.clearIdleTimer();
    const running = this.running ?? this.spawnWorker();
    if (!running) return;
    this.active = session;
    this.writeCommand(running, { cmd: "start", session, corrections });
  }

  audio(session: string, pcm: Uint8Array): void {
    const running = this.running;
    if (!running || session !== this.active || pcm.length === 0) return;
    this.write(running, session, encodeVoiceFrame(FRAME_AUDIO, pcm));
    if (this.running === running && this.waitingBytes(running) > VOICE_MAX_QUEUED_BYTES) {
      this.options.onEvent({ event: "error", session, message: FELL_BEHIND_MESSAGE });
      this.cancel(session);
    }
  }

  finish(session: string): void {
    const running = this.running;
    if (!running || session !== this.active) return;
    this.writeCommand(running, { cmd: "finish", session });
  }

  cancel(session: string): void {
    const running = this.running;
    if (!running || session !== this.active) return;
    // A previous pane may still have its last PCM and finish waiting for this same drain.
    running.queue = running.queue.filter((entry) => entry.session !== session);
    running.queuedBytes = running.queue.reduce((sum, entry) => sum + entry.frame.length, 0);
    this.writeCommand(running, { cmd: "cancel", session });
    this.active = null;
    this.armIdleTimer();
  }

  /** Cancels whatever session is active, e.g. because the window that was dictating went away. */
  cancelActive(): void {
    if (this.active !== null) this.cancel(this.active);
  }

  /** Quit: ask the process to shut down and kill it. */
  dispose(): void {
    void this.stop().catch(() => undefined);
  }

  /** Stops the process for good reason and tells the renderer: an error for the active session, then stopped. */
  async stopAndReport(message: string): Promise<void> {
    const session = this.active;
    const hadProcess = this.running !== null;
    await this.stop();
    if (!hadProcess) return;
    if (session !== null) this.options.onEvent({ event: "error", session, message });
    this.options.onEvent({ event: "status", state: "stopped" });
  }

  /** A timed-out kill is not proof of exit. Keep refusing removal and new starts until close. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.clearIdleTimer();
    const running = this.running;
    this.running = null;
    this.active = null;
    if (!running) return Promise.resolve();
    const { child } = running;
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const limit = this.options.stopTimeoutMs ?? 5_000;
    const stopping = new Promise<void>((resolve, reject) => {
      let timer = setTimeout(() => {
        timer = setTimeout(() => reject(new Error("The voice process did not exit. Try again later.")), limit);
        try { child.kill("SIGKILL"); } catch { /* Wait for close even if kill fails. */ }
      }, limit);
      child.once("close", () => {
        clearTimeout(timer);
        this.stopping = null;
        resolve();
      });
    });
    this.stopping = stopping;
    try {
      child.stdin?.write(encodeVoiceFrame(FRAME_COMMAND, Buffer.from('{"cmd":"shutdown"}')));
    } catch { /* Broken pipe. Still wait for close. */ }
    try { child.kill(); } catch { /* Escalate on timeout. */ }
    return stopping;
  }

  private spawnWorker(): Running | null {
    const spawnImpl = this.options.spawnImpl ?? nodeSpawn;
    let child: ChildProcess;
    try {
      const launch = this.options.launch();
      // Node's default 'pipe' stdio, never 'overlapped': the worker polls its stdin pipe.
      child = spawnImpl(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true });
    } catch {
      this.options.onEvent({ event: "error", session: null, message: "Dictation could not start: the voice process did not launch." });
      this.options.onEvent({ event: "status", state: "stopped" });
      return null;
    }
    const running: Running = { child, decoder: new VoiceLineDecoder(), queue: [], queuedBytes: 0, blocked: false };
    this.running = running;
    child.stdout?.on("data", (chunk: Buffer) => this.handleOutput(running, chunk));
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("data", () => undefined); // read and thrown away: it can carry library noise
    child.stderr?.on("error", () => undefined);
    // A broken pipe only means the process is going: kill it and let its end report the real exit code.
    child.stdin?.on("error", () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    });
    let spawned = false;
    child.once("spawn", () => { spawned = true; });
    child.on("error", () => {
      if (this.running !== running) return;
      if (!spawned) {
        this.handleDeath(running, "Dictation could not start: the voice process failed to launch.");
        return;
      }
      // A failed signal is also an error. It does not mean the process released the model or the DLLs.
      const session = this.active;
      void this.stop().catch(() => undefined);
      this.options.onEvent({ event: "error", session, message: "Dictation stopped: the voice process failed." });
      this.options.onEvent({ event: "status", state: "stopped" });
    });
    // "close", not "exit": by then everything the process wrote has been read.
    child.once("close", (code: number | null, signal: string | null) =>
      this.handleDeath(running, `Dictation stopped: the voice process exited (code ${code ?? signal ?? "unknown"}).`));
    return running;
  }

  private handleOutput(running: Running, chunk: Buffer): void {
    if (this.running !== running) return;
    for (const event of running.decoder.push(chunk)) {
      const session = "session" in event ? event.session : null;
      if (session !== null && session === this.active && (event.event === "finished" || event.event === "error")) {
        this.active = null;
        this.armIdleTimer();
      }
      this.options.onEvent(event);
    }
  }

  /** The process died or its pipe broke. Several signals can say so; only the first one counts. */
  private handleDeath(running: Running, message: string): void {
    if (this.running !== running) return;
    this.running = null;
    this.clearIdleTimer();
    const session = this.active;
    this.active = null;
    try {
      running.child.kill();
    } catch {
      // Already gone.
    }
    this.options.onEvent({ event: "error", session, message });
    this.options.onEvent({ event: "status", state: "stopped" });
  }

  private writeCommand(running: Running, command: { session: string } & Record<string, unknown>): void {
    this.write(running, command.session, encodeVoiceFrame(FRAME_COMMAND, Buffer.from(JSON.stringify(command), "utf8")));
  }

  private write(running: Running, session: string, frame: Buffer): void {
    if (running.blocked) {
      running.queue.push({ session, frame });
      running.queuedBytes += frame.length;
      return;
    }
    this.writeNow(running, frame);
  }

  private writeNow(running: Running, frame: Buffer): void {
    const stdin = running.child.stdin;
    if (!stdin) return;
    let accepted = true;
    try {
      accepted = stdin.write(frame);
    } catch {
      try {
        running.child.kill();
      } catch {
        // Already gone.
      }
      return;
    }
    if (!accepted) {
      running.blocked = true;
      stdin.once("drain", () => this.flush(running));
    }
  }

  private flush(running: Running): void {
    running.blocked = false;
    while (this.running === running && !running.blocked && running.queue.length > 0) {
      const { frame } = running.queue.shift()!;
      running.queuedBytes -= frame.length;
      this.writeNow(running, frame);
    }
  }

  private waitingBytes(running: Running): number {
    return running.queuedBytes + (running.blocked ? (running.child.stdin?.writableLength ?? 0) : 0);
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (!this.running) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active !== null) return;
      void this.stop().catch(() => undefined);
      this.options.onEvent({ event: "status", state: "stopped" });
    }, this.options.idleMs ?? VOICE_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
