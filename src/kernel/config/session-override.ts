import type { UserConfig } from "@/kernel/config/config.ts";

/**
 * The session layer of config: what launch flags set for this run only. It sits
 * above every settings file, so a config re-resolved mid-session (a directory
 * move) has to lay it back on top.
 */
let sessionOverride: Partial<UserConfig> | undefined;

export function rememberSessionOverride(override: Partial<UserConfig> | undefined): void {
  sessionOverride = override;
}

export function currentSessionOverride(): Partial<UserConfig> | undefined {
  return sessionOverride;
}
