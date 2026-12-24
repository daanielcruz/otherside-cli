import { beforeEach, describe, expect, test } from "bun:test";
import {
  _resetWireLatchesForTests,
  getAfkLatched,
  getFastModeLatched,
  latchAfkIf,
  latchFastModeIf,
} from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";

describe("wire-latches", () => {
  beforeEach(() => {
    _resetWireLatchesForTests();
  });

  test("fastMode latch starts false", () => {
    expect(getFastModeLatched(STANDARD_SIGN_IN)).toBe(false);
  });

  test("latchFastModeIf(STANDARD_SIGN_IN, true) flips on first activation", () => {
    expect(latchFastModeIf(STANDARD_SIGN_IN, true)).toBe(true);
    expect(getFastModeLatched(STANDARD_SIGN_IN)).toBe(true);
  });

  test("latchFastModeIf(STANDARD_SIGN_IN, false) does NOT flip latch off (sticky)", () => {
    latchFastModeIf(STANDARD_SIGN_IN, true);
    expect(latchFastModeIf(STANDARD_SIGN_IN, false)).toBe(true);
    expect(getFastModeLatched(STANDARD_SIGN_IN)).toBe(true);
  });

  test("latchFastModeIf(STANDARD_SIGN_IN, false) before any activation keeps latch off", () => {
    expect(latchFastModeIf(STANDARD_SIGN_IN, false)).toBe(false);
    expect(getFastModeLatched(STANDARD_SIGN_IN)).toBe(false);
  });

  test("afk latch independent of fastMode latch", () => {
    latchFastModeIf(STANDARD_SIGN_IN, true);
    expect(getAfkLatched(STANDARD_SIGN_IN)).toBe(false);
    latchAfkIf(STANDARD_SIGN_IN, true);
    expect(getAfkLatched(STANDARD_SIGN_IN)).toBe(true);
    expect(getFastModeLatched(STANDARD_SIGN_IN)).toBe(true);
  });

  test("_resetWireLatchesForTests clears both", () => {
    latchFastModeIf(STANDARD_SIGN_IN, true);
    latchAfkIf(STANDARD_SIGN_IN, true);
    _resetWireLatchesForTests();
    expect(getFastModeLatched(STANDARD_SIGN_IN)).toBe(false);
    expect(getAfkLatched(STANDARD_SIGN_IN)).toBe(false);
  });
});
