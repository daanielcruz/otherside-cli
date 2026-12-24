import { isAbsolute, normalize } from "node:path";
import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";

const inflateRawAsync = promisify(inflateRaw);

const END_OF_DIRECTORY_SIGNATURE = 0x06054b50;
const DIRECTORY_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const END_OF_DIRECTORY_SIZE = 22;
const MAX_ARCHIVE_COMMENT = 0xffff;
const DIRECTORY_ENTRY_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;
const UTF8_NAME_FLAG = 0x800;
const ENCRYPTED_FLAG = 0x1;
const UNIX_HOST = 3;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

export const ZIP_LIMITS = {
  maxFileBytes: 512 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxFileCount: 100_000,
  maxCompressionRatio: 50,
};

export interface ZipEntry {
  data: Uint8Array;
  /** Unix st_mode from the central directory, 0 when the archive did not record one. */
  mode: number;
}

function invalidZip(reason: string): Error {
  return new Error(`invalid zip: ${reason}`);
}

function isEntryPathSafe(name: string): boolean {
  if (name.split(/[/\\]/).some((segment) => /^\.\.[ .]*$/.test(segment))) return false;
  return !isAbsolute(normalize(name));
}

function findEndOfDirectory(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - END_OF_DIRECTORY_SIZE - MAX_ARCHIVE_COMMENT);
  for (let offset = view.byteLength - END_OF_DIRECTORY_SIZE; offset >= lowest; offset--) {
    if (view.getUint32(offset, true) === END_OF_DIRECTORY_SIGNATURE) return offset;
  }
  throw invalidZip("central directory not found");
}

async function inflateEntry(input: Uint8Array, declaredBytes: number): Promise<Uint8Array> {
  if (input.byteLength === 0 && declaredBytes === 0) return new Uint8Array(0);
  try {
    const inflated = await inflateRawAsync(input, { maxOutputLength: Math.max(declaredBytes, 1) });
    return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  } catch {
    throw invalidZip("entry larger than declared or corrupt");
  }
}

/**
 * Reads every entry of a zip held in memory. Entry paths that climb out of the
 * archive, and archives whose declared sizes look like a decompression bomb, are
 * refused before anything is inflated.
 */
export async function readZipEntries(archive: Uint8Array): Promise<Map<string, ZipEntry>> {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  if (view.byteLength < END_OF_DIRECTORY_SIZE) throw invalidZip("archive too short");
  const end = findEndOfDirectory(view);
  const count = view.getUint16(end + 10, true);
  let cursor = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  const entries = new Map<string, ZipEntry>();
  let totalBytes = 0;
  for (let index = 0; index < count; index++) {
    if (
      cursor + DIRECTORY_ENTRY_SIZE > view.byteLength ||
      view.getUint32(cursor, true) !== DIRECTORY_ENTRY_SIGNATURE
    )
      throw invalidZip("bad central directory entry");
    const madeBy = view.getUint16(cursor + 4, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const declaredCrc = view.getUint32(cursor + 16, true);
    const compressedBytes = view.getUint32(cursor + 20, true);
    const declaredBytes = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const externalAttributes = view.getUint32(cursor + 38, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + DIRECTORY_ENTRY_SIZE;
    if (nameStart + nameLength > view.byteLength) throw invalidZip("name past end of archive");
    const nameBytes = archive.subarray(nameStart, nameStart + nameLength);
    const name =
      flags & UTF8_NAME_FLAG ? decoder.decode(nameBytes) : String.fromCharCode(...nameBytes);
    cursor = nameStart + nameLength + extraLength + commentLength;

    if (index + 1 > ZIP_LIMITS.maxFileCount) throw invalidZip("too many files");
    if (!isEntryPathSafe(name)) throw invalidZip(`unsafe path ${JSON.stringify(name)}`);
    if (declaredBytes > ZIP_LIMITS.maxFileBytes) throw invalidZip("file too large");
    totalBytes += declaredBytes;
    if (totalBytes > ZIP_LIMITS.maxTotalBytes) throw invalidZip("archive too large");
    if (totalBytes / archive.byteLength > ZIP_LIMITS.maxCompressionRatio)
      throw invalidZip("suspicious compression ratio");
    if (flags & ENCRYPTED_FLAG) throw invalidZip("encrypted entry");

    if (
      localOffset + LOCAL_HEADER_SIZE > view.byteLength ||
      view.getUint32(localOffset, true) !== LOCAL_HEADER_SIGNATURE
    )
      throw invalidZip("bad local header");
    const payload =
      localOffset +
      LOCAL_HEADER_SIZE +
      view.getUint16(localOffset + 26, true) +
      view.getUint16(localOffset + 28, true);
    if (payload + compressedBytes > view.byteLength) throw invalidZip("entry past end of archive");
    const input = archive.subarray(payload, payload + compressedBytes);
    let data: Uint8Array;
    if (method === METHOD_STORED) {
      if (compressedBytes !== declaredBytes) throw invalidZip("stored entry size mismatch");
      data = input.slice();
    } else if (method === METHOD_DEFLATE) {
      data = await inflateEntry(input, declaredBytes);
    } else {
      throw invalidZip(`unsupported compression method ${method}`);
    }
    if (data.byteLength !== declaredBytes) throw invalidZip("entry size mismatch");
    if (crc32(data) >>> 0 !== declaredCrc) throw invalidZip("entry checksum mismatch");
    const mode = madeBy >> 8 === UNIX_HOST ? (externalAttributes >>> 16) & 0xffff : 0;
    entries.set(name, { data, mode });
  }
  return entries;
}
