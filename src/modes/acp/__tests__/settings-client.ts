import { afterAll, spyOn } from "bun:test";
import { z } from "zod";
import * as deviceListingModule from "@/engine/voice/conversation/device-listing.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type { ProtocolClient, ProtocolObject } from "@/modes/acp/protocol/types.ts";

/** A client's strict reading of the list: each kind it knows, and nothing else. */
const option = z
  .object({ value: z.string(), label: z.string(), description: z.string().optional() })
  .strict();
const common = {
  id: z.string(),
  label: z.string(),
  help: z.string().optional(),
  group: z.string(),
  page: z.enum(["routing", "agent", "voice"]).optional(),
};
const knownSetting = z.discriminatedUnion("kind", [
  z
    .object({
      ...common,
      kind: z.literal("choice"),
      value: z.string(),
      options: z.array(option),
      current: option.optional(),
    })
    .strict(),
  z.object({ ...common, kind: z.literal("toggle"), value: z.boolean() }).strict(),
  z
    .object({ ...common, kind: z.literal("text"), value: z.string(), placeholder: z.string() })
    .strict(),
]);
export type KnownSetting = z.infer<typeof knownSetting>;
const settingsList = z.object({ settings: z.array(z.unknown()) }).strict();

/** Decodes every setting of a kind the client knows and skips the others. */
export function decodeSettings(value: unknown): KnownSetting[] {
  return settingsList.parse(value).settings.flatMap((entry) => {
    const decoded = knownSetting.safeParse(entry);
    if (decoded.success) return [decoded.data];
    if (
      isRecord(entry) &&
      !knownSetting.options.some((kind) => kind.shape.kind.value === entry.kind)
    )
      return [];
    throw decoded.error;
  });
}

export class RecordingClient implements ProtocolClient {
  readonly notifications: { method: string; params: ProtocolObject }[] = [];
  private readonly waiting = new Set<() => void>();

  async notify(method: string, params: ProtocolObject): Promise<void> {
    this.notifications.push({ method, params });
    for (const wake of this.waiting) wake();
  }

  async request(): Promise<unknown> {
    throw new Error("The settings extension asks the client nothing.");
  }

  /** Every notification of one method, in arrival order. */
  received(method: string): ProtocolObject[] {
    return this.notifications
      .filter((frame) => frame.method === method)
      .map((frame) => frame.params);
  }

  changes(): ProtocolObject[] {
    return this.received("_otherside/settings_changed");
  }

  /** The next settings notification after the ones already seen. */
  nextChange(seen: number, timeoutMs = 3000): Promise<ProtocolObject> {
    return this.next("_otherside/settings_changed", seen, timeoutMs);
  }

  /** The next notification of one method after the ones already seen. */
  async next(method: string, seen: number, timeoutMs = 3000): Promise<ProtocolObject> {
    const arrived = (): ProtocolObject | undefined => this.received(method)[seen];
    const ready = arrived();
    if (ready) return ready;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(check);
        reject(
          new Error(`No ${method} notification; received ${JSON.stringify(this.notifications)}`),
        );
      }, timeoutMs);
      const check = (): void => {
        const frame = arrived();
        if (!frame) return;
        clearTimeout(timer);
        this.waiting.delete(check);
        resolve(frame);
      };
      this.waiting.add(check);
    });
  }
}

/** Keeps the agent of this file from asking the machine's audio system for its devices. */
export function stubAudioDevices() {
  const listing = spyOn(deviceListingModule, "listConversationDevices").mockResolvedValue(null);
  afterAll(() => listing.mockRestore());
  return listing;
}
