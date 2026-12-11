import childProcess from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const runtimeDirectory = process.env.ATHENA_BACKEND_RUNTIME_DIR?.trim()
  || path.join(repositoryRoot, "client", "backend-runtime", "athena-backend");
const executable = path.join(
  runtimeDirectory,
  process.platform === "win32" ? "athena-backend.exe" : "athena-backend",
);

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Unable to allocate backend smoke-test port.")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function waitForHealth(port, child, stderr, childError) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (childError.value) {
      throw new Error(`Bundled backend failed to start: ${childError.value.message}`);
    }
    if (child.exitCode != null || child.signalCode != null) {
      throw new Error(`Bundled backend exited before becoming healthy.\n${stderr.value}`);
    }
    const healthy = await new Promise((resolve) => {
      const request = http.get(`http://127.0.0.1:${port}/health`, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      });
      request.setTimeout(500, () => request.destroy());
      request.once("error", () => resolve(false));
    });
    if (healthy) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Bundled backend did not become healthy.\n${stderr.value}`);
}

async function stopChild(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      child.removeListener("exit", finish);
      resolve();
    };
    const timeout = setTimeout(finish, 5_000);
    child.once("exit", finish);
    child.kill();
  });
  if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
}

function isolatedRuntimeEnvironment() {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (["PATH", "PYTHONHOME", "PYTHONPATH"].includes(key.toUpperCase())) {
      delete environment[key];
    }
  }
  return {
    ...environment,
    CONTEXT_WORKSPACE_PYTHON: "",
    PYTHONPATH: "",
    PATH: runtimeDirectory,
  };
}

async function smokeMcpServer() {
  const stderr = { value: "" };
  const child = childProcess.spawn(executable, ["--mcp-server"], {
    cwd: repositoryRoot,
    env: isolatedRuntimeEnvironment(),
    windowsHide: true,
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr.value = `${stderr.value}${chunk}`.slice(-16_384);
  });

  try {
    const response = await new Promise((resolve, reject) => {
      let stdout = "";
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(value);
      };
      const timeout = setTimeout(
        () => finish(new Error(`Bundled MCP server handshake timed out.\n${stderr.value}`)),
        10_000,
      );
      child.once("error", (error) => finish(error));
      child.once("exit", (code, signal) => {
        if (!settled) {
          finish(new Error(`Bundled MCP server exited before initialize: ${code ?? signal}.\n${stderr.value}`));
        }
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        const newline = stdout.indexOf("\n");
        if (newline < 0) return;
        try {
          finish(null, JSON.parse(stdout.slice(0, newline)));
        } catch (error) {
          finish(error);
        }
      });
      child.stdin.end(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "athena-runtime-smoke", version: "1" },
        },
      })}\n`);
    });
    if (response?.id !== 1 || response?.result?.serverInfo?.name !== "context_workspace") {
      throw new Error(`Bundled MCP server returned an invalid initialize response: ${JSON.stringify(response)}`);
    }
    console.log("Bundled MCP server initialize handshake passed.");
  } finally {
    await stopChild(child);
  }
}

// Spawns the dictation worker with Node's default pipes, as the desktop app does, and collects its JSON lines.
function spawnVoiceWorker(extraArguments, voiceDirectory) {
  const worker = childProcess.spawn(
    executable,
    ["--voice-worker", "--voice-dir", voiceDirectory, ...extraArguments],
    { cwd: repositoryRoot, env: isolatedRuntimeEnvironment(), windowsHide: true },
  );
  const state = { events: [], waiters: [], exited: null, stderr: "" };
  const notify = () => state.waiters.splice(0).forEach((resolve) => resolve());
  let pending = "";
  worker.stdout.setEncoding("utf8");
  worker.stdout.on("data", (chunk) => {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (!line) continue;
      try {
        state.events.push(JSON.parse(line));
      } catch {
        state.events.push({ event: "unparsable" });
      }
    }
    notify();
  });
  worker.stderr.resume(); // the worker's stderr can carry library noise; it is discarded
  worker.once("error", (error) => {
    state.exited = { error };
    notify();
  });
  worker.once("exit", (code, signal) => {
    state.exited = { code, signal };
    notify();
  });
  // Resolves with the first event the predicate accepts, or rejects on exit or timeout.
  state.waitFor = (label, predicate, timeoutMs) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Voice worker: timed out waiting for ${label}.`)), timeoutMs);
      const check = () => {
        const found = state.events.find(predicate);
        const failure = state.events.find((event) => event.event === "error");
        if (found) {
          clearTimeout(deadline);
          resolve(found);
        } else if (failure) {
          clearTimeout(deadline);
          reject(new Error(`Voice worker reported an error while waiting for ${label}: ${failure.message}`));
        } else if (state.exited) {
          clearTimeout(deadline);
          reject(new Error(`Voice worker exited while waiting for ${label}: ${JSON.stringify(state.exited)}`));
        } else {
          state.waiters.push(check);
        }
      };
      check();
    });
  return { worker, state };
}

function voiceFrame(kind, data) {
  const header = Buffer.alloc(5);
  header.writeUInt8(kind, 0);
  header.writeUInt32LE(data.length, 1);
  return Buffer.concat([header, data]);
}

function readPcm16Wav(file) {
  const bytes = fs.readFileSync(file);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === "data") return bytes.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  throw new Error("The voice fixture has no data chunk.");
}

async function smokeVoiceWorker() {
  const voiceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "athena-voice-smoke-"));
  try {
    const { worker, state } = spawnVoiceWorker(["--self-check"], voiceDirectory);
    try {
      const check = await state.waitFor("the self-check", (event) => event.event === "selfcheck", 60_000);
      if (check.ok !== true || check.vad_asset !== true) {
        throw new Error(`Bundled voice worker self-check failed: ${JSON.stringify(check)}`);
      }
      console.log(`Bundled voice worker self-check passed (faster-whisper ${check.faster_whisper}).`);
    } finally {
      await stopChild(worker);
    }

    const modelDirectory = process.env.ATHENA_VOICE_MODEL_DIR?.trim();
    if (!modelDirectory) {
      console.log("Voice session check skipped: ATHENA_VOICE_MODEL_DIR is not set.");
      return;
    }
    const pcm = readPcm16Wav(path.join(repositoryRoot, "tests", "fixtures", "voice-es-synthetic.wav"));
    const session = spawnVoiceWorker([], voiceDirectory);
    try {
      const send = (kind, data) => session.worker.stdin.write(voiceFrame(kind, data));
      send(1, Buffer.from(JSON.stringify({ cmd: "start", session: "smoke", corrections: [] })));
      const ready = await session.state.waitFor(
        "status ready",
        (event) => event.event === "status" && event.state === "ready",
        180_000,
      );
      for (let offset = 0; offset < pcm.length; offset += 3200) {
        send(2, pcm.subarray(offset, offset + 3200));
      }
      const finishedAt = Date.now();
      send(1, Buffer.from(JSON.stringify({ cmd: "finish", session: "smoke" })));
      await session.state.waitFor("finished", (event) => event.event === "finished", 60_000);
      const elapsed = Date.now() - finishedAt;
      const finals = session.state.events.filter((event) => event.event === "final").map((event) => event.text);
      const failure = session.state.events.find((event) => event.event === "error");
      if (failure) throw new Error(`Bundled voice worker reported an error: ${failure.message}`);
      if (!finals.join(" ").toLowerCase().includes("commit")) {
        throw new Error("Bundled voice worker produced no final text containing \"commit\".");
      }
      console.log(`Bundled voice session passed (device ${ready.device}, finish to finished ${elapsed} ms).`);
      send(1, Buffer.from(JSON.stringify({ cmd: "shutdown" })));
    } finally {
      await stopChild(session.worker);
    }
  } finally {
    fs.rmSync(voiceDirectory, { recursive: true, force: true });
  }
}

const port = await findFreePort();
const stderr = { value: "" };
const childError = { value: null };
const child = childProcess.spawn(
  executable,
  ["--host", "127.0.0.1", "--port", String(port), "--no-access-log"],
  {
    cwd: repositoryRoot,
    env: isolatedRuntimeEnvironment(),
    windowsHide: true,
  },
);
child.once("error", (error) => {
  childError.value = error;
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr.value = `${stderr.value}${chunk}`.slice(-16_384);
});

try {
  await waitForHealth(port, child, stderr, childError);
  console.log(`Bundled backend health check passed on port ${port}.`);
  const chat = await fetch(`http://127.0.0.1:${port}/agents/sessions/unsupported/smoke/chat`, { signal: AbortSignal.timeout(5_000) });
  if (chat.status !== 400 || !(await chat.json()).detail?.includes("Unsupported session provider")) {
    throw new Error("Bundled backend is missing the structured chat endpoint.");
  }
  console.log("Bundled chat endpoint check passed.");
} finally {
  await stopChild(child);
}

await smokeMcpServer();
if (process.platform === "win32") await smokeVoiceWorker();
