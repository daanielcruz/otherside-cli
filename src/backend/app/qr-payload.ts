import { QR_ALPHANUMERIC_CHARSET } from "@/backend/app/qr.ts";
import { type Bytes, concat, hexToBytes, KEY_LEN, uuidBytes } from "@/backend/shared/e2ee.ts";

const QR_V4_PREFIX = "OS4:";
const QR_V4_VERSION = 4;
const UUID_LEN = 16;
const FINGERPRINT_LEN = 32;
const CORE_PACKED_LEN = 1 + UUID_LEN + KEY_LEN + KEY_LEN + FINGERPRINT_LEN;
const BASE = QR_ALPHANUMERIC_CHARSET.length;
const BASE_SQ = BASE * BASE;
const USER_CODE_PATTERN = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const TEXT_ENCODER = new TextEncoder();

export interface QrV4Fields {
  deviceId: string;
  pub: Bytes;
  nonce: Bytes;
  fingerprintHex: string;
  userCode: string;
  /** Seals the account key to this device; the scanning device never transmits it. */
  linkSecret: Bytes;
}

export function encodeQrV4(fields: QrV4Fields): string {
  if (fields.linkSecret.length !== KEY_LEN) throw new Error("qr: link secret must be 32 bytes");
  const packed = concat(
    packCore(fields, QR_V4_VERSION),
    packUserCode(fields.userCode),
    fields.linkSecret,
  );
  return `${QR_V4_PREFIX}${base45Encode(packed)}`;
}

function packCore(fields: QrV4Fields, version: number): Uint8Array {
  if (fields.pub.length !== KEY_LEN) throw new Error("qr: pub must be 32 bytes");
  if (fields.nonce.length !== KEY_LEN) throw new Error("qr: nonce must be 32 bytes");
  const fingerprint = hexToBytes(fields.fingerprintHex);
  if (fingerprint.length !== FINGERPRINT_LEN) {
    throw new Error("qr: fingerprint must be 32 bytes");
  }
  const packed = new Uint8Array(CORE_PACKED_LEN);
  packed[0] = version;
  packed.set(uuidBytes(fields.deviceId), 1);
  packed.set(fields.pub, 1 + UUID_LEN);
  packed.set(fields.nonce, 1 + UUID_LEN + KEY_LEN);
  packed.set(fingerprint, 1 + UUID_LEN + KEY_LEN + KEY_LEN);
  return packed;
}

function packUserCode(code: string): Uint8Array {
  const userCode = code.toUpperCase();
  if (!USER_CODE_PATTERN.test(userCode)) {
    throw new Error("qr: user code must use XXXX-XXXX format");
  }
  return TEXT_ENCODER.encode(userCode);
}

function base45Encode(bytes: Bytes): string {
  let out = "";
  let i = 0;
  for (; i + 1 < bytes.length; i += 2) {
    const value = (bytes[i] ?? 0) * 256 + (bytes[i + 1] ?? 0);
    out +=
      charAt(value % BASE) +
      charAt(Math.floor(value / BASE) % BASE) +
      charAt(Math.floor(value / BASE_SQ));
  }
  if (i < bytes.length) {
    const value = bytes[i] ?? 0;
    out += charAt(value % BASE) + charAt(Math.floor(value / BASE));
  }
  return out;
}

function charAt(index: number): string {
  return QR_ALPHANUMERIC_CHARSET.charAt(index);
}
