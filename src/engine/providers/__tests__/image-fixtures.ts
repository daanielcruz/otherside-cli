import { PNG } from "pngjs";

/** A PNG of one color, alpha included, small enough to pass through untouched. */
export function solidPng(
  width: number,
  height: number,
  rgba: [number, number, number, number] = [40, 90, 200, 255],
): Buffer {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data[offset] = rgba[0];
    png.data[offset + 1] = rgba[1];
    png.data[offset + 2] = rgba[2];
    png.data[offset + 3] = rgba[3];
  }
  return PNG.sync.write(png);
}

/** An opaque PNG of seeded noise: it barely compresses, for references far over a byte budget. */
export function noisyPng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  let state = 0x9e3779b9;
  for (let i = 0; i < png.data.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    png.data[i] = i % 4 === 3 ? 255 : state & 0xff;
  }
  return PNG.sync.write(png);
}

/** Only the PNG signature and header chunk: enough to declare a size without pixels. */
export function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[24] = 8;
  header[25] = 6;
  return header;
}

/** A JPEG start and frame header declaring a size; it carries no image data. */
export function jpegHeader(width: number, height: number): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00];
  const app0Rest = [0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff];
  const components = [0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01];
  return Buffer.from([0xff, 0xd8, ...app0, ...app0Rest, ...sof, ...components, 0xff, 0xd9]);
}

/** A one-pixel GIF. */
export function tinyGif(): Buffer {
  return Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
}

export function base64(bytes: Buffer): string {
  return bytes.toString("base64");
}
