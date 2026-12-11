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

// Injection points, so the abort path can be tested without a browser.
export type CaptureDeps = {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
};

const SAMPLE_RATE = 16000;
const FLUSH_TIMEOUT_MS = 2000;

function abortError(): DOMException {
  return new DOMException("Microphone capture was cancelled.", "AbortError");
}

const browserDeps: CaptureDeps = {
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
};

export async function startCapture(options: CaptureOptions, deps: CaptureDeps = browserDeps): Promise<CaptureHandle> {
  const { signal } = options;
  if (signal.aborted) throw abortError();

  let stream: MediaStream;
  try {
    stream = await deps.getUserMedia({
      audio: {
        ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (error) {
    throw captureErrorFrom(error);
  }
  const stopTracks = () => { for (const track of stream.getTracks()) track.stop(); };
  // The user gave up while the permission prompt or the device was opening: the track that arrives late is stopped at once.
  if (signal.aborted) {
    stopTracks();
    throw abortError();
  }

  let context: AudioContext | null = null;
  try {
    const { default: workletUrl } = await import("./capture-worklet.ts?worker&url");
    context = new AudioContext({ sampleRate: SAMPLE_RATE });
    if (context.sampleRate !== SAMPLE_RATE) throw new CaptureError("failed");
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

    let stopping = false;
    let onFlushed: (() => void) | null = null;
    node.port.onmessage = (event: MessageEvent) => {
      const data = event.data as unknown;
      if (data === "flushed") {
        onFlushed?.();
        return;
      }
      const message = data as { pcm?: Int16Array<ArrayBuffer>; level?: number };
      if (message.pcm) options.onPcm(message.pcm);
      if (typeof message.level === "number") options.onLevel(message.level);
    };
    const ended = () => { if (!stopping) options.onEnded(); };
    for (const track of stream.getAudioTracks()) track.addEventListener("ended", ended);

    const liveContext = context;
    let stopped: Promise<void> | null = null;
    const stop = () => {
      stopped ??= (async () => {
        stopping = true;
        // Everything the worklet still holds is posted before "flushed", so the last onPcm happens before this resolves.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
          onFlushed = () => { clearTimeout(timer); resolve(); };
          node.port.postMessage("flush");
        });
        node.port.onmessage = null;
        for (const track of stream.getAudioTracks()) track.removeEventListener("ended", ended);
        source.disconnect();
        node.disconnect();
        mute.disconnect();
        stopTracks();
        await liveContext.close().catch(() => undefined);
      })();
      return stopped;
    };
    return { stop };
  } catch (error) {
    stopTracks();
    if (context) void context.close().catch(() => undefined);
    if (error instanceof DOMException && error.name === "AbortError" && signal.aborted) throw error;
    throw captureErrorFrom(error);
  }
}
