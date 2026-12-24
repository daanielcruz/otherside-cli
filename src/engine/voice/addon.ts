let loaded: { addon: unknown } | null = null;

/** The native audio addon (the Opus codec) or null when it is not present. Loaded once. */
export function loadAudioAddon(): unknown {
  if (!loaded) {
    try {
      loaded = { addon: require("./native/audio-capture.node") };
    } catch {
      loaded = { addon: null };
    }
  }
  return loaded.addon;
}

export function hasFunctions<Name extends string>(
  value: unknown,
  names: readonly Name[],
): value is Record<Name, (...args: never[]) => unknown> {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return names.every((name) => typeof record[name] === "function");
}

/** Float samples viewing a native buffer of 32-bit little-endian floats, copied when unaligned. */
export function floatSamples(data: Uint8Array): Float32Array {
  const aligned =
    data.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0
      ? { buffer: data.buffer, byteOffset: data.byteOffset }
      : { buffer: Uint8Array.from(data).buffer, byteOffset: 0 };
  return new Float32Array(
    aligned.buffer,
    aligned.byteOffset,
    Math.floor(data.byteLength / Float32Array.BYTES_PER_ELEMENT),
  );
}

export function floatBytes(samples: Float32Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}
