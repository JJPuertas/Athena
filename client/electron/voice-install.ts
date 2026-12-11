import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostStatePath } from "./host-runtime.js";
import { JsonLineDecoder, type VoiceLaunch } from "./voice-worker.js";

export type VoiceComponentsStatus = {
  supported: boolean;
  installed: boolean;
  bytes: number;
  downloadBytes: number;
  directory: string;
};
export type VoiceInstallProgress = { attemptId: string; done: number; total: number; file: string };

/** What the installer fetches: the five model files and the wheel that holds cuBLAS, exactly. */
const DOWNLOAD_BYTES = 3_643_998_598;
const MODEL_REVISION = "edaa852ec7e145841d8ffdb056a99866b5f0a478";
const CUBLAS_VERSION = "12.9.2.10";
const MODEL_FILES = ["config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json"];
const CUDA_FILES = ["cublas64_12.dll", "cublasLt64_12.dll"];
const REQUIRED_PATHS = [...MODEL_FILES.map((name) => `model/${name}`), ...CUDA_FILES.map((name) => `cuda/${name}`)];
const INSTALLED_FILE = "installed.json";

export function voiceDirectory(): string {
  return hostStatePath("voice");
}

export function voiceComponentsStatus(
  voiceDir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): VoiceComponentsStatus {
  const base = { downloadBytes: DOWNLOAD_BYTES, directory: voiceDir };
  if (platform !== "win32") return { ...base, supported: false, installed: false, bytes: 0 };
  const installed = installedManifestIsValid(voiceDir) || overridesAreComplete(env);
  return { ...base, supported: true, installed, bytes: folderBytes(voiceDir) };
}

/** installed.json is written last by the installer, so only a whole, matching install passes. */
function installedManifestIsValid(voiceDir: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(voiceDir, INSTALLED_FILE), "utf8")) as {
      model_revision?: unknown;
      cublas?: unknown;
      files?: unknown;
    };
    if (manifest.model_revision !== MODEL_REVISION || manifest.cublas !== CUBLAS_VERSION) return false;
    if (!Array.isArray(manifest.files) || manifest.files.length !== REQUIRED_PATHS.length) return false;
    const listed = new Set<string>();
    for (const entry of manifest.files) {
      const { path: relative, size } = (entry ?? {}) as { path?: unknown; size?: unknown };
      if (typeof relative !== "string" || typeof size !== "number") return false;
      const target = path.resolve(voiceDir, relative);
      const inside = path.relative(voiceDir, target);
      if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return false;
      const file = fs.statSync(target);
      if (!file.isFile() || size <= 0 || file.size !== size) return false;
      listed.add(relative);
    }
    return REQUIRED_PATHS.every((required) => listed.has(required));
  } catch {
    return false;
  }
}

/** Development and tests point at a model and cuBLAS that already exist on disk. */
function overridesAreComplete(env: NodeJS.ProcessEnv): boolean {
  const modelDir = env.ATHENA_VOICE_MODEL_DIR?.trim();
  const cudaDir = env.ATHENA_VOICE_CUDA_DIR?.trim();
  if (!modelDir || !cudaDir) return false;
  return (
    MODEL_FILES.every((name) => fs.existsSync(path.join(modelDir, name))) &&
    CUDA_FILES.every((name) => fs.existsSync(path.join(cudaDir, name)))
  );
}

function folderBytes(directory: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      total += folderBytes(full);
    } else {
      try {
        total += fs.statSync(full).size;
      } catch {
        // The file went away while it was being counted.
      }
    }
  }
  return total;
}

/** Runs the installer process. Cancelling kills it; what it downloaded stays, so the next run resumes. */
export function installVoiceComponents(
  launch: VoiceLaunch,
  onProgress: (progress: Omit<VoiceInstallProgress, "attemptId">) => void,
): { done: Promise<void>; cancel(): void } {
  const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true });
  const decoder = new JsonLineDecoder();
  let finished = false;
  let failure: string | null = null;
  let cancelled = false;
  let highest = 0;

  child.stdout.on("data", (chunk: Buffer) => {
    for (const value of decoder.push(chunk)) {
      const event = (value ?? {}) as { event?: unknown; done?: unknown; total?: unknown; file?: unknown; message?: unknown };
      if (event.event === "progress" && typeof event.done === "number" && typeof event.total === "number") {
        highest = Math.max(highest, event.done); // the bar never steps back
        onProgress({ done: highest, total: event.total, file: typeof event.file === "string" ? event.file : "" });
      } else if (event.event === "done") {
        finished = true;
      } else if (event.event === "error") {
        failure = typeof event.message === "string" && event.message ? event.message : "The voice download failed.";
      }
    }
  });
  child.stdout.on("error", () => undefined);
  child.stderr.on("data", () => undefined);
  child.stderr.on("error", () => undefined);

  const done = new Promise<void>((resolve, reject) => {
    child.on("error", () => { failure = "The voice installer could not start or stop."; });
    child.once("close", (code) => { // "close": the last lines the installer wrote have been read
      if (cancelled) {
        const error = new Error("The voice download was cancelled.");
        error.name = "VoiceInstallCancelled";
        reject(error);
      } else if (failure !== null) {
        reject(new Error(failure));
      } else if (finished && code === 0) {
        resolve();
      } else {
        reject(new Error(`The voice download stopped unexpectedly (code ${code ?? "unknown"}).`));
      }
    });
  });
  // The caller may only look at the promise much later (or never, after a cancel).
  done.catch(() => undefined);

  return {
    done,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      try { child.kill(); } catch { /* The lock is not free until close. */ }
    },
  };
}

/** The Python installer owns the cross-process lock for both install and removal. */
export async function removeVoiceComponents(launch: VoiceLaunch, stopWorker: () => Promise<void>): Promise<void> {
  await stopWorker();
  await installVoiceComponents({ ...launch, args: [...launch.args, "--remove"] }, () => undefined).done;
}

type Installation = ReturnType<typeof installVoiceComponents>;
type Attempt = { id: string; cancelled: boolean; job?: Installation; closed: Promise<void> };

/** A replacement can queue behind a cancelled process, never overlap it or inherit its callbacks. */
export class VoiceDownloads {
  private current?: Attempt;

  get busy(): boolean { return Boolean(this.current); }

  async start(id: string, launch: () => Installation): Promise<string> {
    const previous = this.current;
    if (previous && !previous.cancelled) throw new Error("The voice components are busy. Try again in a moment.");
    let release!: () => void;
    const closed = new Promise<void>((resolve) => { release = resolve; });
    const attempt: Attempt = { id, cancelled: false, closed };
    this.current = attempt;
    try {
      if (previous) await previous.closed;
      if (attempt.cancelled) throw new Error("The voice download was cancelled.");
      attempt.job = launch();
      await attempt.job.done;
      return id;
    } finally {
      if (this.current === attempt) this.current = undefined;
      release();
    }
  }

  async cancel(id?: string): Promise<void> {
    const attempt = this.current;
    if (!attempt || (id !== undefined && id !== attempt.id)) return;
    if (!attempt.cancelled) {
      attempt.cancelled = true;
      attempt.job?.cancel();
    }
    await attempt.closed;
  }
}
