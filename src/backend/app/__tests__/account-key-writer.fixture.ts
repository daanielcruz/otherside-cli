// A second CLI process that read the account key file and stores a key in it
// only after the parent process has started revoking. The parent spawns it with
// `bun test` so the write can be held between the read and the write.
import { mock, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";

const secureFs = await import("@/kernel/std/fs/secure-fs.ts");
const { atomicWriteFileSync, writeFileSecure } = secureFs;

const POLL_MS = 10;
const WRITE_DELAY_MS = 300;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const readMarker = requiredEnv("ACCOUNT_KEY_WRITER_READ");
const resumeMarker = requiredEnv("ACCOUNT_KEY_WRITER_RESUME");
const keyId = requiredEnv("ACCOUNT_KEY_WRITER_KEY_ID");

function sleep(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/** Reports the read, then holds the write until well after the parent began revoking. */
function holdAccountKeyWrite(path: string): void {
  if (!path.endsWith("account_key.json")) return;
  writeFileSync(readMarker, "");
  while (!existsSync(resumeMarker)) sleep(POLL_MS);
  sleep(WRITE_DELAY_MS);
}

mock.module("@/kernel/std/fs/secure-fs.ts", () => ({
  ...secureFs,
  atomicWriteFileSync: (path: string, data: string | Uint8Array, mode?: number) => {
    holdAccountKeyWrite(path);
    atomicWriteFileSync(path, data, mode);
  },
  writeFileSecure: (path: string, data: string | Uint8Array, mode: number) => {
    holdAccountKeyWrite(path);
    writeFileSecure(path, data, mode);
  },
}));

test("stores the account key it read", async () => {
  const { saveAccountKey } = await import("@/backend/shared/account-key-store.ts");
  saveAccountKey(accountKeyFromPrivate(keyId, new Uint8Array(32).fill(7)));
});
