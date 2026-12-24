import { isEnvTruthy } from "@/kernel/std/proc/env.ts";

const MODEL_FLOORS = [
  { family: "opus", major: 4, minor: 8 },
  { family: "sonnet", major: 5, minor: 0 },
  { family: "fable", major: 5, minor: 0 },
  { family: "mythos", major: 5, minor: 0 },
] as const;

export function endConversationEnabled(model: string, entrypoint = "cli"): boolean {
  const value = process.env.OTHERSIDE_END_CONVERSATION;
  if (!value) return false;
  let scope = /^cli$/i;
  if (!isEnvTruthy(value)) {
    let flag: unknown;
    try {
      flag = JSON.parse(value);
    } catch {
      return false;
    }
    if (typeof flag !== "object" || flag === null || Array.isArray(flag)) return false;
    if ("scope" in flag && typeof flag.scope === "string") {
      try {
        scope = new RegExp(`^(?:${flag.scope})$`, "i");
      } catch {
        scope = /^cli$/i;
      }
    }
  }
  if (!scope.test(entrypoint)) return false;
  const match = /(?:^|[-_])([a-z]+)[-_](\d+)(?:[-_.](\d+))?/i.exec(model);
  if (!match) return false;
  const floor = MODEL_FLOORS.find((entry) => entry.family === match[1]?.toLowerCase());
  if (!floor) return false;
  const major = Number(match[2]);
  const minor = Number(match[3] ?? 0);
  return major > floor.major || (major === floor.major && minor >= floor.minor);
}
