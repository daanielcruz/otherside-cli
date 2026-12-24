import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteSharedQuotaRecord,
  readSharedQuotaRecord,
  type SharedQuotaRecord,
  writeSharedQuotaError,
  writeSharedQuotaRecord,
} from "../quota-cache.ts";

let configDir = "";
let previousConfigDir: string | undefined;

beforeEach(async () => {
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = await mkdtemp(join(tmpdir(), "otherside-quota-cache-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  await rm(configDir, { recursive: true, force: true });
});

function observation(accountFingerprint: string, at: number, data: unknown): SharedQuotaRecord {
  return {
    accountFingerprint,
    lastSuccessAtEpochMs: at,
    lastErrorAtEpochMs: null,
    lastError: null,
    data,
  };
}

describe("shared quota observations", () => {
  it("round-trips account identity, timestamps and payload", () => {
    const record = observation("account-a", 1_000, { windows: [] });
    writeSharedQuotaRecord("zai", record);
    expect(readSharedQuotaRecord("zai", "account-a")).toEqual(record);
    expect(readSharedQuotaRecord("zai", "account-a")).toEqual(record);
  });

  it("isolates accounts through reads, errors and invalidation", () => {
    const first = observation("account-a", 2_000, { utilization: 18 });
    const second = observation("account-b", 1_000, { utilization: 100 });
    writeSharedQuotaRecord("zai", first);
    writeSharedQuotaRecord("zai", second);
    writeSharedQuotaError("zai", "account-b", 3_000, "temporary failure");
    expect(readSharedQuotaRecord("zai", "account-a")).toEqual(first);
    expect(readSharedQuotaRecord("zai", "account-b")).toMatchObject({
      data: second.data,
      lastError: "temporary failure",
    });
    deleteSharedQuotaRecord("zai", "account-b");
    expect(readSharedQuotaRecord("zai", "account-b")).toBeNull();
    expect(readSharedQuotaRecord("zai", "account-a")).toEqual(first);
  });

  it("preserves a newer successful observation against an older writer", () => {
    const fresh = observation("account-a", 3_000, { utilization: 18 });
    writeSharedQuotaRecord("zai", fresh);
    writeSharedQuotaRecord("zai", observation("account-a", 2_000, { utilization: 100 }));
    writeSharedQuotaError("zai", "account-a", 2_500, "old error");
    expect(readSharedQuotaRecord("zai", "account-a")).toEqual(fresh);
  });

  it("preserves last-known data on error and clears the error on recovery", () => {
    const first = observation("account-a", 1_000, { utilization: 80 });
    writeSharedQuotaRecord("zai", first);
    writeSharedQuotaError("zai", "account-a", 2_000, "temporary failure");
    expect(readSharedQuotaRecord("zai", "account-a")).toEqual({
      ...first,
      lastErrorAtEpochMs: 2_000,
      lastError: "temporary failure",
    });
    const recovered = observation("account-a", 3_000, null);
    writeSharedQuotaRecord("zai", recovered);
    expect(readSharedQuotaRecord("zai", "account-a")).toEqual(recovered);
  });

  it("invalidates memoized data after a write or delete", () => {
    writeSharedQuotaRecord("zai", observation("account-a", 1_000, { utilization: 100 }));
    expect(readSharedQuotaRecord("zai", "account-a")?.data).toEqual({ utilization: 100 });
    writeSharedQuotaRecord("zai", observation("account-a", 2_000, { utilization: 18 }));
    expect(readSharedQuotaRecord("zai", "account-a")?.data).toEqual({ utilization: 18 });
    deleteSharedQuotaRecord("zai", "account-a");
    expect(readSharedQuotaRecord("zai", "account-a")).toBeNull();
  });
});
