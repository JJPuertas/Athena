// Float samples (-1..1) to PCM16 little-endian, the format the voice worker expects. The result always owns its
// own buffer, so byteLength is exactly the data length and it can be transferred without copying a larger one.
export function floatToPcm16(input: Float32Array): Int16Array<ArrayBuffer> {
  const out = new Int16Array(new ArrayBuffer(input.length * 2));
  for (let i = 0; i < input.length; i += 1) {
    const sample = input[i];
    if (!(sample === sample)) continue; // NaN stays 0
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    out[i] = Math.round(clamped * 32767);
  }
  return out;
}

// Largest absolute sample, clamped to 0..1, for the level meter.
export function peakLevel(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.abs(samples[i]);
    if (value > peak) peak = value;
  }
  return peak > 1 ? 1 : peak;
}
