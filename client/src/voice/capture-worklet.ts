// Runs in an AudioWorkletGlobalScope, not in the page. It cuts the microphone into 100 ms blocks of 16 kHz PCM16
// (1600 samples) and posts each one with its own buffer. The context runs at 16 kHz, so no resampling happens here.
import { floatToPcm16, peakLevel } from "./pcm.ts";

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

const BLOCK_SAMPLES = 1600;

class CaptureProcessor extends AudioWorkletProcessor {
  private readonly block = new Float32Array(BLOCK_SAMPLES);
  private filled = 0;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      if (event.data !== "flush") return;
      this.post(this.filled);
      this.filled = 0;
      this.port.postMessage("flushed");
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(BLOCK_SAMPLES - this.filled, channel.length - offset);
      this.block.set(channel.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled === BLOCK_SAMPLES) {
        this.post(BLOCK_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }

  private post(length: number): void {
    if (length === 0) return;
    const samples = this.block.subarray(0, length);
    const pcm = floatToPcm16(samples);
    this.port.postMessage({ pcm, level: peakLevel(samples) }, [pcm.buffer]);
  }
}

registerProcessor("athena-capture", CaptureProcessor);
