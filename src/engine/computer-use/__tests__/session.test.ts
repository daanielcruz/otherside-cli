import { expect, test } from "bun:test";
import {
  bindScreen,
  computerUseSignal,
  disableComputerUse,
  enableComputerUse,
} from "../session.ts";

test.skipIf(process.platform !== "darwin")(
  "activation belongs to one session and is revoked on replacement or off",
  () => {
    const id = "screen-test";
    enableComputerUse(id);
    try {
      const first = computerUseSignal(id);
      if (!first) throw new Error("Missing activation");
      expect(computerUseSignal("other")).toBeUndefined();
      const operation = bindScreen(first, new AbortController().signal);
      disableComputerUse("other");
      expect(operation.signal.aborted).toBeFalse();
      enableComputerUse(id);
      expect(operation.signal.aborted).toBeTrue();
      operation.release();
      expect(() => bindScreen(first, new AbortController().signal)).toThrow();
      const next = computerUseSignal(id);
      disableComputerUse(id);
      expect(next?.aborted).toBeTrue();
      expect(computerUseSignal(id)).toBeUndefined();
    } finally {
      disableComputerUse(id);
    }
  },
);
