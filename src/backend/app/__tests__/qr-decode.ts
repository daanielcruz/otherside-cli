import { QR_ALPHANUMERIC_CHARSET } from "@/backend/app/qr.ts";

const BASE = QR_ALPHANUMERIC_CHARSET.length;

/** Reads a base45 pairing payload back into bytes, the way a scanning device does. */
export function base45Decode(encoded: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < encoded.length; ) {
    const remaining = encoded.length - index;
    const first = QR_ALPHANUMERIC_CHARSET.indexOf(encoded[index] ?? "");
    const second = QR_ALPHANUMERIC_CHARSET.indexOf(encoded[index + 1] ?? "");
    if (remaining >= 3) {
      const third = QR_ALPHANUMERIC_CHARSET.indexOf(encoded[index + 2] ?? "");
      const value = first + second * BASE + third * BASE * BASE;
      bytes.push(Math.floor(value / 256), value % 256);
      index += 3;
      continue;
    }
    bytes.push(first + second * BASE);
    index += 2;
  }
  return Uint8Array.from(bytes);
}
