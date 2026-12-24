import { mock } from "bun:test";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** The agent's browser opener, recorded instead of run: this surface must never call it. */
mock.module("@/kernel/std/browser.ts", () => ({
  openBrowser: async () => {
    process.send?.({ kind: "provider-request", operation: "browser-open" });
  },
}));

/** A clock the test moves forward, so a wait can outlive its deadline without waiting for it. */
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

process.on("message", (message: unknown) => {
  if (!isRecord(message) || message.kind !== "advance-clock" || typeof message.ms !== "number")
    return;
  offset += message.ms;
  process.send?.({ kind: "provider-request", operation: "clock-advanced" });
});
