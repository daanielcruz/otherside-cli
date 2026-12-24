import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installNativeHelper } from "@/kernel/std/fs/native-helper.ts";
import { checkComputerAccess, createComputerAccess, openComputerSettings } from "../access.ts";

const active = new AbortController().signal;

test("aborted local checks and requests never reach the helper", async () => {
  const signal = AbortSignal.abort(new Error("cancelled"));
  await expect(checkComputerAccess(signal)).rejects.toThrow("cancelled");
  await expect(openComputerSettings("accessibility", signal)).rejects.toThrow("cancelled");
});

test("cancellation during verification wins before a request can start", async () => {
  const verified = Promise.withResolvers<string>();
  const access = createComputerAccess(() => verified.promise);
  const controller = new AbortController();
  const pending = access.open("screenRecording", controller.signal);
  controller.abort(new Error("cancelled"));
  verified.resolve("unused");
  await expect(pending).rejects.toThrow("cancelled");
});

async function fixture(script: string) {
  const root = await mkdtemp(join(tmpdir(), "window-access-"));
  const bytes = Buffer.from(`#!/bin/sh\nset -eu\n${script}\n`);
  return {
    install: () => installNativeHelper("computer-use", bytes, root),
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

describe.skipIf(process.platform === "win32")("local permission helper", () => {
  test("a passive check never waits for a settings request or starts another one", async () => {
    await using helper = await fixture(`
      case "$*" in
        --check-access) printf '%s' '{"screenRecording":false,"accessibility":true}' ;;
        '--open-settings accessibility'|'--open-settings screenRecording') exit 0 ;;
        *) exit 1 ;;
      esac`);
    const verified = Promise.withResolvers<string>();
    let calls = 0;
    const access = createComputerAccess(() =>
      ++calls === 1 ? verified.promise : helper.install(),
    );
    const first = access.open("accessibility", active);
    await expect(access.open("screenRecording", active)).rejects.toThrow("already in progress");
    expect(await access.check(active)).toEqual({ accessibility: true, screenRecording: false });
    verified.resolve(await helper.install());
    await first;
    await access.open("screenRecording", active);
    expect(calls).toBe(3);
  });

  test("rejects malformed, extra or oversized output without forwarding it", async () => {
    for (const response of [
      "private fixture",
      '{"screenRecording":true}',
      '{"screenRecording":"no","accessibility":true}',
      '{"screenRecording":true,"accessibility":true,"windows":[]}',
      "private fixture".repeat(100),
    ]) {
      await using helper = await fixture(`printf '%s' '${response}'`);
      const access = createComputerAccess(helper.install);
      await expect(access.check(active)).rejects.toThrow(
        /^(Invalid Computer Use permission response|Could not check Computer Use permissions)\.$/,
      );
      await expect(access.open("accessibility", active)).rejects.toThrow(
        /^(Unexpected Computer Use settings response|Could not open System Settings)\.$/,
      );
    }
  });

  test("a failed local request does not echo helper diagnostics or hold the slot", async () => {
    await using helper = await fixture("printf 'private fixture' >&2; exit 1");
    const access = createComputerAccess(helper.install);
    for (const permission of ["accessibility", "screenRecording"] as const) {
      await expect(access.open(permission, active)).rejects.toThrow(/System Settings\.$/);
    }
  });
});
