import type { UsageResetOutcome, UsageResetStatus } from "@/engine/contract/usage-resets.ts";
import { setQuotaRefresherForTests } from "@/engine/providers/quota-refresh.ts";
import { setUsageResetsForTests } from "@/engine/session/usage/resets.ts";
import { PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const FIXTURE_RESET_STATUS: UsageResetStatus = {
  available: 3,
  resets: [
    {
      id: "fixture-five-hour",
      label: "5-hour reset",
      refills: "5-hour limit",
      left: 2,
      expiresAtEpochMs: Date.parse("2099-03-04T00:00:00.000Z"),
      usable: true,
    },
    {
      id: "fixture-weekly",
      label: "weekly reset",
      refills: "5-hour and weekly limits",
      left: 1,
      usable: false,
      note: "Usable once you reach a limit it refills.",
    },
  ],
};

/** What the fixture's perform answers: an outcome, a lost connection, or a wait for `release`. */
export type FixturePerform = UsageResetOutcome | "throw" | "hold";

let perform: FixturePerform = "reset";
let releaseHeld: (() => void) | null = null;

function report(operation: string, detail: Record<string, unknown> = {}): void {
  process.send?.({ kind: "provider-request", operation, ...detail });
}

process.on("message", (message: unknown) => {
  if (!isRecord(message) || message.kind !== "usage-reset-fixture") return;
  if (message.action === "release") {
    releaseHeld?.();
    return;
  }
  if (typeof message.perform === "string") perform = message.perform as FixturePerform;
  report("usage-reset-script", { perform });
});

for (const provider of PROVIDER_ID_VALUES)
  setQuotaRefresherForTests(provider, {
    fetch: async () => {
      report("usage", { provider });
      return {};
    },
    apply: () => {},
  });

setUsageResetsForTests("xai", {
  ready: () => true,
  status: async ({ atLimit }) => {
    report("usage-reset-status", { atLimit });
    return FIXTURE_RESET_STATUS;
  },
  perform: async ({ id, attempt }) => {
    report("usage-reset-perform", { id, attempt });
    if (perform === "throw") throw new Error("Fixture connection lost");
    if (perform === "hold") {
      await new Promise<void>((resolve) => (releaseHeld = resolve));
      return { outcome: "reset", message: "" };
    }
    return { outcome: perform, message: "" };
  },
});
