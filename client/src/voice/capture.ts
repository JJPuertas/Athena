export type CaptureErrorCode = "blocked" | "no-device" | "busy" | "failed";

export const CAPTURE_ERROR_TEXT: Record<CaptureErrorCode | "ended", string> = {
  blocked: "Windows is blocking the microphone for desktop apps. Turn it on in Settings › Privacy & security › Microphone.",
  "no-device": "No microphone found.",
  busy: "The microphone is in use by another app.",
  failed: "The microphone could not be opened.",
  ended: "The microphone stopped.",
};

export class CaptureError extends Error {
  readonly code: CaptureErrorCode;
  constructor(code: CaptureErrorCode) {
    super(CAPTURE_ERROR_TEXT[code]);
    this.name = "CaptureError";
    this.code = code;
  }
}

// getUserMedia failures by DOMException name. AbortError here comes from the device (the browser gave up opening
// it), so it counts as busy; our own cancellation is thrown separately by startCapture and never passes through here.
export function captureErrorFrom(error: unknown): CaptureError {
  if (error instanceof CaptureError) return error;
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return new CaptureError("blocked");
    case "NotFoundError":
    case "OverconstrainedError":
      return new CaptureError("no-device");
    case "NotReadableError":
    case "AbortError":
      return new CaptureError("busy");
    default:
      return new CaptureError("failed");
  }
}

export type CaptureHandle = { stop(): Promise<void> };

export type CaptureOptions = {
  deviceId: string | null;
  signal: AbortSignal;
  onPcm(chunk: Int16Array<ArrayBuffer>): void;
  onLevel(level: number): void;
  onEnded(): void;
};

type GraphPort = { onmessage: ((event: { data: unknown }) => void) | null; postMessage(message: unknown): void };
type CaptureGraph = { port: GraphPort; close(): Promise<void> };

// Injection points, so the abort and stop paths can be tested without a browser.
export type CaptureDeps = {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  openGraph(stream: MediaStream, signal: AbortSignal): Promise<CaptureGraph>;
  flushTimeoutMs: number;
};

const SAMPLE_RATE = 16000;

function abortError(): DOMException {
  return new DOMException("Microphone capture was cancelled.", "AbortError");
}

async function openWebAudioGraph(stream: MediaStream, signal: AbortSignal): Promise<CaptureGraph> {
  const { default: workletUrl } = await import("./capture-worklet.ts?worker&url");
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    if (context.sampleRate !== SAMPLE_RATE) throw new CaptureError("failed");
    await context.resume();
    await context.audioWorklet.addModule(workletUrl);
    if (signal.aborted) throw abortError();
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "athena-capture", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    // The node has to reach the destination to be pulled; a zero gain keeps the microphone out of the speakers.
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(context.destination);
    return {
      port: node.port as unknown as GraphPort,
      close: async () => {
        source.disconnect();
        node.disconnect();
        mute.disconnect();
        await context.close().catch(() => undefined);
      },
    };
  } catch (error) {
    void context.close().catch(() => undefined);
    throw error;
  }
}

const browserDeps: CaptureDeps = {
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  openGraph: openWebAudioGraph,
  flushTimeoutMs: 2000,
};

export async function startCapture(options: CaptureOptions, deps: Partial<CaptureDeps> = {}): Promise<CaptureHandle> {
  const { getUserMedia, openGraph, flushTimeoutMs } = { ...browserDeps, ...deps };
  const { signal } = options;
  if (signal.aborted) throw abortError();

  // A permission prompt can stay open indefinitely. Never hold a handoff behind it.
  const release = (stream: MediaStream) => { for (const track of stream.getTracks()) track.stop(); };
  let stream: MediaStream;
  try {
    const request = getUserMedia({
      audio: {
        ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(abortError()); });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      stream = await Promise.race([request, cancelled]);
    } catch (error) {
      if (signal.aborted) void request.then(release, () => undefined);
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } catch (error) {
    if (signal.aborted) throw abortError();
    throw captureErrorFrom(error);
  }
  const stopTracks = () => release(stream);
  // The user gave up while the permission prompt or the device was opening: the track that arrives late is stopped at once.
  if (signal.aborted) {
    stopTracks();
    throw abortError();
  }

  // Watch the device while resume/addModule are pending. A stop must release the tracks even if
  // the graph never opens, and a graph that arrives later still belongs to this cancelled start.
  let stopping = false;
  let opening = true;
  let interrupted = false;
  let rejectOpening!: (error: DOMException) => void;
  const interruption = new Promise<never>((_, reject) => { rejectOpening = reject; });
  const unwatch = () => {
    signal.removeEventListener("abort", interrupt);
    for (const track of stream.getAudioTracks()) track.removeEventListener("ended", ended);
  };
  const interrupt = () => {
    if (!opening || interrupted) return;
    interrupted = true;
    unwatch();
    stopTracks();
    rejectOpening(abortError());
  };
  const ended = () => {
    if (stopping || interrupted) return;
    interrupt();
    options.onEnded();
  };
  signal.addEventListener("abort", interrupt, { once: true });
  for (const track of stream.getAudioTracks()) track.addEventListener("ended", ended);

  let pending: Promise<CaptureGraph> | undefined;
  let graph: CaptureGraph;
  try {
    if (stream.getAudioTracks().some((track) => track.readyState === "ended")) ended();
    if (interrupted) return await interruption;
    pending = openGraph(stream, signal);
    graph = await Promise.race([pending, interruption]);
    if (interrupted) throw abortError();
  } catch (error) {
    unwatch();
    if (interrupted) {
      void pending?.then((opened) => opened.close()).catch(() => undefined);
      throw abortError();
    }
    stopTracks();
    throw error instanceof CaptureError ? error : new CaptureError("failed");
  } finally {
    opening = false;
    signal.removeEventListener("abort", interrupt);
  }

  let onFlushed: (() => void) | null = null;
  graph.port.onmessage = (event) => {
    const data = event.data;
    if (data === "flushed") {
      onFlushed?.();
      return;
    }
    const message = data as { pcm?: Int16Array<ArrayBuffer>; level?: number };
    if (message.pcm) options.onPcm(message.pcm);
    if (typeof message.level === "number") options.onLevel(message.level);
  };

  let stopped: Promise<void> | null = null;
  const stop = () => {
    stopped ??= (async () => {
      stopping = true;
      // Everything the worklet still holds is posted before "flushed", so the last onPcm happens before this resolves.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, flushTimeoutMs);
        onFlushed = () => { clearTimeout(timer); resolve(); };
        try { graph.port.postMessage("flush"); } catch { onFlushed(); }
      });
      graph.port.onmessage = null;
      unwatch();
      stopTracks();
      await graph.close();
    })();
    return stopped;
  };
  return { stop };
}
