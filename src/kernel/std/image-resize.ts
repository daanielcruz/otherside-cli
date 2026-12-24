import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { getPlatform } from "@/kernel/std/proc/platform.ts";
import type { ImageMediaType } from "@/kernel/std/types/image.ts";

const DEFAULT_IMAGE_TARGET_RAW_SIZE = 3.75 * 1024 * 1024;
const DEFAULT_IMAGE_MAX_EDGE = 2000;

export interface ResizedImage {
  buffer: Buffer;
  mediaType: ImageMediaType;
  dimensions?: {
    originalWidth: number;
    originalHeight: number;
    width: number;
    height: number;
  };
}

interface ResizeOptions {
  maxWidth?: number;
  maxHeight?: number;
  maxPixels?: number;
  targetRawSize?: number;
}

export function resizeImageIfTooLarge(
  buffer: Buffer,
  mediaType: ImageMediaType,
  opts: ResizeOptions = {},
): ResizedImage {
  const maxW = opts.maxWidth ?? DEFAULT_IMAGE_MAX_EDGE;
  const maxH = opts.maxHeight ?? DEFAULT_IMAGE_MAX_EDGE;
  const maxPixels = opts.maxPixels ?? Number.POSITIVE_INFINITY;
  const targetRaw = opts.targetRawSize ?? DEFAULT_IMAGE_TARGET_RAW_SIZE;
  if (buffer.length === 0) {
    throw new Error("image buffer is empty");
  }
  const dims = readImageDimensions(buffer, mediaType);
  const overSize = buffer.length > targetRaw;
  const overDim =
    dims !== null &&
    (dims.width > maxW || dims.height > maxH || dims.width * dims.height > maxPixels);
  if (!overSize && !overDim) {
    return { buffer, mediaType };
  }
  const scaleW = dims !== null ? maxW / dims.width : 1;
  const scaleH = dims !== null ? maxH / dims.height : 1;
  const scalePixels = dims !== null ? Math.sqrt(maxPixels / (dims.width * dims.height)) : 1;
  const targetScale = Math.min(scaleW, scaleH, scalePixels, 1);
  const targetWidth = dims !== null ? Math.max(1, Math.floor(dims.width * targetScale)) : maxW;
  const targetHeight = dims !== null ? Math.max(1, Math.floor(dims.height * targetScale)) : maxH;

  const onDarwin = getPlatform() === "macos";

  if (mediaType === "image/png") {
    let resizedBuffer: Buffer | null = null;
    if (onDarwin) {
      const dir = mkdtempSync(join(tmpdir(), "otherside-imgresize-"));
      const inPath = join(dir, "in.png");
      const outPath = join(dir, "out.png");
      try {
        writeFileSync(inPath, buffer);
        if (runSips(inPath, outPath, "png", targetWidth, targetHeight)) {
          resizedBuffer = readFileSync(outPath);
        }
      } finally {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
    }
    if (!resizedBuffer) {
      resizedBuffer = resizePngPureJs(buffer, targetWidth, targetHeight);
    }
    return {
      buffer: resizedBuffer,
      mediaType: "image/png",
      dimensions: {
        originalWidth: dims?.width ?? maxW,
        originalHeight: dims?.height ?? maxH,
        width: targetWidth,
        height: targetHeight,
      },
    };
  }

  if (onDarwin) {
    const dir = mkdtempSync(join(tmpdir(), "otherside-imgresize-"));
    const ext = mediaType.split("/")[1] ?? "png";
    const inPath = join(dir, `in.${ext}`);
    const outPath = join(dir, `out.jpeg`);
    try {
      writeFileSync(inPath, buffer);
      if (runSips(inPath, outPath, "jpeg", targetWidth, targetHeight)) {
        let resized = readFileSync(outPath);
        let quality = 80;
        while (resized.length > targetRaw && quality > 30) {
          quality -= 10;
          runSipsQuality(outPath, outPath, quality);
          resized = readFileSync(outPath);
        }
        return {
          buffer: resized,
          mediaType: "image/jpeg",
          dimensions: {
            originalWidth: dims?.width ?? maxW,
            originalHeight: dims?.height ?? maxH,
            width: targetWidth,
            height: targetHeight,
          },
        };
      }
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }

  return { buffer, mediaType };
}

const COMPRESS_SCALING_FACTORS = [1.0, 0.75, 0.5, 0.25] as const;
const COMPRESS_JPEG_MAX_DIM = 600;
const COMPRESS_JPEG_QUALITY = 50;
const COMPRESS_ULTRA_MAX_DIM = 400;
const COMPRESS_ULTRA_QUALITY = 20;

/** An image that cannot be made to fit a request: no retry of the same request sends it. */
export class ImageUnsendableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageUnsendableError";
  }
}

export class ImageCompressError extends ImageUnsendableError {
  constructor(actualBytes: number, maxBytes: number) {
    super(
      `Unable to compress image (${Math.round(actualBytes / 1024)}KB) to fit within ${Math.round(maxBytes / 1024)}KB. Please use a smaller image.`,
    );
    this.name = "ImageCompressError";
  }
}

// Shrinks an image below a hard byte budget through a progressively more
// aggressive ladder. The original format is attempted first; opaque images
// may then use JPEG, while transparency keeps PNG. Missing encoder paths fail
// closed instead of letting an over-budget image reach a provider.
export function compressImageToBudget(
  buffer: Buffer,
  mediaType: ImageMediaType,
  maxBytes: number,
): ResizedImage {
  if (buffer.length <= maxBytes) return { buffer, mediaType };
  const dims = readImageDimensions(buffer, mediaType);
  const preservePng = mediaType === "image/png" && pngHasTransparency(buffer) !== false;

  if (getPlatform() === "macos") {
    const sameFormat: "png" | "jpeg" | null =
      mediaType === "image/png" ? "png" : mediaType === "image/jpeg" ? "jpeg" : null;
    if (sameFormat && dims !== null) {
      for (const scale of COMPRESS_SCALING_FACTORS) {
        const width = Math.max(1, Math.round(dims.width * scale));
        const height = Math.max(1, Math.round(dims.height * scale));
        const out = runSipsToBuffer(buffer, mediaType, sameFormat, width, height, 80);
        if (out !== null && out.length <= maxBytes) {
          return { buffer: out, mediaType: `image/${sameFormat}` as ImageMediaType };
        }
      }
    }
    if (!preservePng) {
      const jpegW = Math.min(COMPRESS_JPEG_MAX_DIM, dims?.width ?? COMPRESS_JPEG_MAX_DIM);
      const jpegH = Math.min(COMPRESS_JPEG_MAX_DIM, dims?.height ?? COMPRESS_JPEG_MAX_DIM);
      const jpeg = runSipsToBuffer(buffer, mediaType, "jpeg", jpegW, jpegH, COMPRESS_JPEG_QUALITY);
      if (jpeg !== null && jpeg.length <= maxBytes) {
        return { buffer: jpeg, mediaType: "image/jpeg" };
      }
      const ultraW = Math.min(COMPRESS_ULTRA_MAX_DIM, dims?.width ?? COMPRESS_ULTRA_MAX_DIM);
      const ultraH = Math.min(COMPRESS_ULTRA_MAX_DIM, dims?.height ?? COMPRESS_ULTRA_MAX_DIM);
      const ultra = runSipsToBuffer(
        buffer,
        mediaType,
        "jpeg",
        ultraW,
        ultraH,
        COMPRESS_ULTRA_QUALITY,
      );
      if (ultra !== null && ultra.length <= maxBytes) {
        return { buffer: ultra, mediaType: "image/jpeg" };
      }
    }
    throw new ImageCompressError(buffer.length, maxBytes);
  }

  if (mediaType === "image/png" && dims !== null) {
    for (const scale of COMPRESS_SCALING_FACTORS) {
      if (scale === 1.0) continue;
      const width = Math.max(1, Math.round(dims.width * scale));
      const height = Math.max(1, Math.round(dims.height * scale));
      const out = resizePngPureJs(buffer, width, height);
      if (out.length <= maxBytes) return { buffer: out, mediaType: "image/png" };
    }
  }

  throw new ImageCompressError(buffer.length, maxBytes);
}

/** A byte budget an image is re-encoded into, and how far it may shrink to fit. */
export interface ReencodeBudget {
  maxBytes: number;
  /** The longest side the first attempt keeps; the image is never enlarged to reach it. */
  maxSide: number;
  /** The longest side below which the image is not shrunk any further. */
  minSide: number;
  /** JPEG qualities tried at each size, best first. */
  jpegQualities: readonly number[];
}

/**
 * Re-encodes an image as PNG or JPEG within a byte budget. At each size the
 * smaller encoding that fits wins; the longest side then drops by a quarter
 * until one fits or the floor is passed. Formats this platform cannot decode
 * fail closed rather than reaching the provider unchanged.
 */
export function reencodeWithinBudget(
  buffer: Buffer,
  mediaType: ImageMediaType,
  budget: ReencodeBudget,
): ResizedImage {
  const onDarwin = getPlatform() === "macos";
  if (!onDarwin && mediaType !== "image/png") {
    throw new ImageUnsendableError(`cannot re-encode ${mediaType} images on this platform`);
  }
  const dims = readImageDimensions(buffer, mediaType);
  if (dims === null) throw new ImageUnsendableError("could not read the image's dimensions");
  const longest = Math.max(dims.width, dims.height);
  let side = Math.min(budget.maxSide, longest);
  while (true) {
    const scale = side / longest;
    const width = Math.max(1, Math.round(dims.width * scale));
    const height = Math.max(1, Math.round(dims.height * scale));
    const smallest = budgetEncodings(buffer, mediaType, { width, height }, budget)
      .filter((candidate) => candidate.buffer.length <= budget.maxBytes)
      .sort((a, b) => a.buffer.length - b.buffer.length)[0];
    if (smallest) {
      return {
        ...smallest,
        dimensions: { originalWidth: dims.width, originalHeight: dims.height, width, height },
      };
    }
    if (side <= budget.minSide) throw new ImageCompressError(buffer.length, budget.maxBytes);
    side = Math.floor((side * 3) / 4);
  }
}

function budgetEncodings(
  buffer: Buffer,
  mediaType: ImageMediaType,
  size: { width: number; height: number },
  budget: ReencodeBudget,
): ResizedImage[] {
  if (getPlatform() !== "macos") {
    return [{ buffer: resizePngPureJs(buffer, size.width, size.height), mediaType: "image/png" }];
  }
  const candidates: ResizedImage[] = [];
  const png = runSipsToBuffer(buffer, mediaType, "png", size.width, size.height, 0);
  if (png !== null) candidates.push({ buffer: png, mediaType: "image/png" });
  for (const quality of budget.jpegQualities) {
    const jpeg = runSipsToBuffer(buffer, mediaType, "jpeg", size.width, size.height, quality);
    if (jpeg === null) break;
    candidates.push({ buffer: jpeg, mediaType: "image/jpeg" });
    if (jpeg.length <= budget.maxBytes) break;
  }
  return candidates;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The format the bytes themselves declare, whatever a file name or label claims. */
export function sniffImageMediaType(buffer: Buffer): ImageMediaType | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  const gifHeader = buffer.subarray(0, 6).toString("ascii");
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") return "image/gif";
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/** Whether any pixel is non-opaque, or null if the PNG could not be decoded. */
export function pngHasTransparency(buffer: Buffer): boolean | null {
  try {
    const png = PNG.sync.read(buffer);
    for (let offset = 3; offset < png.data.length; offset += 4) {
      if (png.data[offset] !== 255) return true;
    }
    return false;
  } catch {
    return null;
  }
}

function runSipsToBuffer(
  buffer: Buffer,
  inputMediaType: ImageMediaType,
  outFormat: "png" | "jpeg",
  width: number,
  height: number,
  quality: number,
): Buffer | null {
  const dir = mkdtempSync(join(tmpdir(), "otherside-imgbudget-"));
  const ext = inputMediaType.split("/")[1] ?? "png";
  const inPath = join(dir, `in.${ext}`);
  const outPath = join(dir, `out.${outFormat}`);
  try {
    writeFileSync(inPath, buffer);
    if (!runSips(inPath, outPath, outFormat, width, height)) return null;
    if (outFormat === "jpeg") runSipsQuality(outPath, outPath, quality);
    return readFileSync(outPath);
  } catch {
    return null;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function resizePngPureJs(buffer: Buffer, targetWidth: number, targetHeight: number): Buffer {
  const png = PNG.sync.read(buffer);
  const dst = new PNG({ width: targetWidth, height: targetHeight });
  const srcW = png.width;
  const srcH = png.height;
  const srcData = png.data;
  const dstData = dst.data;
  for (let y = 0; y < targetHeight; y++) {
    const yNearest = Math.min(srcH - 1, Math.floor((y * srcH) / targetHeight));
    for (let x = 0; x < targetWidth; x++) {
      const xNearest = Math.min(srcW - 1, Math.floor((x * srcW) / targetWidth));
      const srcIdx = (yNearest * srcW + xNearest) * 4;
      const dstIdx = (y * targetWidth + x) * 4;
      dstData[dstIdx] = srcData[srcIdx]!;
      dstData[dstIdx + 1] = srcData[srcIdx + 1]!;
      dstData[dstIdx + 2] = srcData[srcIdx + 2]!;
      dstData[dstIdx + 3] = srcData[srcIdx + 3]!;
    }
  }
  return PNG.sync.write(dst);
}

function runSips(
  input: string,
  output: string,
  format: "png" | "jpeg",
  w: number,
  h: number,
): boolean {
  const r = spawnSync(
    "sips",
    [
      "-s",
      "format",
      format,
      "--resampleHeightWidthMax",
      String(Math.max(w, h)),
      input,
      "--out",
      output,
    ],
    { stdio: "ignore" },
  );
  return r.status === 0;
}

function runSipsQuality(input: string, output: string, q: number): boolean {
  const r = spawnSync("sips", ["-s", "formatOptions", String(q), input, "--out", output], {
    stdio: "ignore",
  });
  return r.status === 0;
}

export function readImageDimensions(
  buf: Buffer,
  mediaType: ImageMediaType,
): { width: number; height: number } | null {
  if (mediaType === "image/png") return readPngDims(buf);
  if (mediaType === "image/jpeg") return readJpegDims(buf);
  if (mediaType === "image/gif") return readGifDims(buf);
  if (mediaType === "image/webp") return readWebpDims(buf);
  return null;
}

function readPngDims(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[12] !== 0x49 ||
    buf[13] !== 0x48 ||
    buf[14] !== 0x44 ||
    buf[15] !== 0x52
  )
    return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function readJpegDims(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i < buf.length - 8) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    i += 2;
    if (marker === undefined) return null;
    if (marker === 0xd8 || marker === 0xd9) {
      i += 0;
      continue;
    }
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    const len = buf.readUInt16BE(i);
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      const height = buf.readUInt16BE(i + 3);
      const width = buf.readUInt16BE(i + 5);
      return { width, height };
    }
    i += len;
  }
  return null;
}

function readGifDims(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 10) return null;
  const sig = buf.subarray(0, 6).toString("ascii");
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function readWebpDims(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null;
  if (buf.subarray(0, 4).toString("ascii") !== "RIFF") return null;
  if (buf.subarray(8, 12).toString("ascii") !== "WEBP") return null;
  const fourCc = buf.subarray(12, 16).toString("ascii");
  if (fourCc === "VP8 ") {
    if (buf.length < 30) return null;
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (fourCc === "VP8L") {
    if (buf.length < 25) return null;
    const b0 = buf[21];
    const b1 = buf[22];
    const b2 = buf[23];
    const b3 = buf[24];
    if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return null;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return { width, height };
  }
  if (fourCc === "VP8X") {
    if (buf.length < 30) return null;
    const b24 = buf[24];
    const b25 = buf[25];
    const b26 = buf[26];
    const b27 = buf[27];
    const b28 = buf[28];
    const b29 = buf[29];
    if (
      b24 === undefined ||
      b25 === undefined ||
      b26 === undefined ||
      b27 === undefined ||
      b28 === undefined ||
      b29 === undefined
    )
      return null;
    return {
      width: 1 + ((b26 << 16) | (b25 << 8) | b24),
      height: 1 + ((b29 << 16) | (b28 << 8) | b27),
    };
  }
  return null;
}
