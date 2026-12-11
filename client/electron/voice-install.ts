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
export type VoiceInstallProgress = { done: number; total: number; file: string };

/** What the installer fetches: the five model files and the wheel that holds cuBLAS, exactly. */
const DOWNLOAD_BYTES = 3_643_998_598;
const MODEL_REVISION = "edaa852ec7e145841d8ffdb056a99866b5f0a478";
const CUBLAS_VERSION = "12.9.2.10";
const MODEL_FILES = ["config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json"];
const CUDA_FILES = ["cublas64_12.dll", "cublasLt64_12.dll"];
const REQUIRED_PATHS = [...MODEL_FILES.map((name) => `model/${name}`), ...CUDA_FILES.map((name) => `cuda/${name}`)];
const INSTALLED_FILE = "installed.json";
const COMPONENT_FOLDERS = ["model", "cuda", "downloads"];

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
    if (!Array.isArray(manifest.files)) return false;
    const listed = new Set<string>();
    for (const entry of manifest.files) {
      const { path: relative, size } = (entry ?? {}) as { path?: unknown; size?: unknown };
      if (typeof relative !== "string" || typeof size !== "number") return false;
      const target = path.resolve(voiceDir, relative);
      const inside = path.relative(voiceDir, target);
      if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return false;
      if (fs.statSync(target).size !== size) return false;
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
  onProgress: (progress: VoiceInstallProgress) => void,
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
    child.once("error", () => reject(new Error("The voice download could not start.")));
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
      cancelled = true;
      child.kill();
    },
  };
}

/**
 * Deletes the downloaded components. The worker holds cuBLAS open, so it is stopped first. installed.json
 * goes before anything else: a half-removed folder must never count as installed.
 */
export async function removeVoiceComponents(voiceDir: string, stopWorker?: () => Promise<void>): Promise<void> {
  if (stopWorker) await stopWorker();
  try {
    fs.rmSync(path.join(voiceDir, INSTALLED_FILE), { force: true });
  } catch (error) {
    throw removalError(voiceDir, error, INSTALLED_FILE);
  }
  for (const folder of COMPONENT_FOLDERS) {
    try {
      fs.rmSync(path.join(voiceDir, folder), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      throw removalError(voiceDir, error, folder);
    }
  }
}

function removalError(voiceDir: string, error: unknown, fallback: string): Error {
  const failedPath = (error as { path?: unknown }).path;
  let relative = fallback;
  if (typeof failedPath === "string") {
    const inside = path.relative(voiceDir, failedPath).split(path.sep).join("/");
    if (inside && !inside.startsWith("..") && !path.isAbsolute(inside)) relative = inside;
  }
  const code = (error as { code?: unknown }).code;
  return new Error(`Could not remove ${relative}${typeof code === "string" ? ` (${code})` : ""}. Close any program using it and try again.`);
}
