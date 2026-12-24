/** Bytes before a read position checked on every read, which tell growth from a rewrite. */
export const TRANSCRIPT_SEAM_BYTES = 256;

/** The seam a read leaves behind: the last bytes of what it consumed. */
export function transcriptSeam(consumed: Uint8Array): Uint8Array {
  return consumed.slice(Math.max(0, consumed.length - TRANSCRIPT_SEAM_BYTES));
}

/**
 * Whether bytes read from `position - seam.length` still begin with the seam, so
 * the file only grew past the position instead of being rewritten under it.
 */
export function continuesSeam(bytes: Uint8Array, seam: Uint8Array): boolean {
  if (bytes.length < seam.length) return false;
  for (let index = 0; index < seam.length; index++) {
    if (bytes[index] !== seam[index]) return false;
  }
  return true;
}
