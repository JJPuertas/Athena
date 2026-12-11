// The packaged worker accepts raw, mono, little-endian 16 kHz PCM16.
export function pcmFromWav(bytes) {
  const invalid = () => new Error("Expected a complete mono 16 kHz PCM16 WAV fixture.");
  if (bytes.length < 12 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") throw invalid();
  const end = bytes.readUInt32LE(4) + 8;
  if (end > bytes.length) throw new Error("The WAV fixture is truncated.");
  let formatted = false;
  for (let offset = 12; offset + 8 <= end;) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > end) throw new Error("The WAV chunk is truncated.");
    if (id === "fmt ") {
      if (size < 16 || bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 2) !== 1 ||
          bytes.readUInt32LE(start + 4) !== 16000 || bytes.readUInt16LE(start + 12) !== 2 ||
          bytes.readUInt16LE(start + 14) !== 16) throw invalid();
      formatted = true;
    }
    if (id === "data") {
      if (!formatted || !size || size % 2) throw invalid();
      return bytes.subarray(start, start + size);
    }
    offset = start + size + (size % 2);
  }
  throw invalid();
}

// Await each frame instead of building a second queue under backpressure. EPIPE can arrive between writes.
export function voiceInput(stream, failed) {
  let failure;
  function onError() {
    if (!failure) {
      failure = new Error("The voice worker input pipe closed.");
      failed(failure);
    }
    return failure;
  }
  stream.on("error", onError);
  return (frame) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    try {
      stream.write(frame, (error) => error ? reject(onError()) : resolve());
    } catch {
      reject(onError());
    }
  });
}
