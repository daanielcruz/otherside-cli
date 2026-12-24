import { type UserConfig, updateConfigSync } from "@/kernel/config/config.ts";
import { writeProjectSettings } from "@/kernel/config/scope.ts";
import {
  announceLocalSettingSaved,
  announceUserSettingSaved,
} from "@/kernel/config/settings-watch.ts";
import { settingEntries } from "./catalog.ts";
import { acceptedEntries } from "./jobs.ts";
import type {
  Setting,
  SettingChange,
  SettingPatch,
  SettingsContext,
  SettingValue,
} from "./types.ts";

export {
  settingsFor,
  UNSET_VALUE,
  workflowSizeGuidelineDescription,
} from "./catalog.ts";
export { jobAnchor, jobOfSetting, jobSettingId, providerModelFacts } from "./jobs.ts";
export type * from "./types.ts";
export { SETTING_GROUP_PAGES, SETTING_PAGES } from "./types.ts";

/** A value a setting does not accept, said so a reader can act on it. */
export class SettingRefusal extends Error {
  constructor(
    readonly settingId: string,
    message: string,
  ) {
    super(message);
  }
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function acceptedValue(
  setting: Setting,
  value: unknown,
  ctx: SettingsContext,
): SettingValue | SettingRefusal {
  switch (setting.kind) {
    case "toggle":
      return typeof value === "boolean"
        ? value
        : new SettingRefusal(setting.id, `${setting.label} is either on or off.`);
    case "text":
      if (typeof value !== "string")
        return new SettingRefusal(setting.id, `${setting.label} takes text.`);
      if (CONTROL_CHARACTERS.test(value))
        return new SettingRefusal(setting.id, `${setting.label} is a single line of text.`);
      return value.trim();
    case "choice": {
      if (typeof value === "string" && setting.options.some((option) => option.value === value))
        return value;
      const offered = setting.options.map((option) => option.label).join(", ");
      return new SettingRefusal(
        setting.id,
        offered
          ? `${setting.label} can be set to ${offered}.`
          : `${setting.label} has nothing to choose right now.`,
      );
    }
    case "lineup": {
      if (setting.native) {
        if (
          setting.native === "off" &&
          (value === null || (Array.isArray(value) && value.length === 1 && value[0] === "session"))
        )
          return null;
        return new SettingRefusal(setting.id, `${setting.label} is native to this session.`);
      }
      if (value === null) return null;
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
        return new SettingRefusal(setting.id, `${setting.label} takes a list of choices.`);
      if (value.length > setting.max)
        return new SettingRefusal(
          setting.id,
          `${setting.label} takes at most ${setting.max} choices.`,
        );
      if (value.length < setting.min)
        return new SettingRefusal(setting.id, `${setting.label} takes at least one choice.`);
      const entries = acceptedEntries(setting, value, ctx);
      return "refusal" in entries ? new SettingRefusal(setting.id, entries.refusal) : entries;
    }
  }
}

/** The write a value for a setting makes, checked against what can be chosen now. */
export function settingChange(
  ctx: SettingsContext,
  id: string,
  value: unknown,
): SettingChange | SettingRefusal {
  const entry = settingEntries(ctx).find((candidate) => candidate.setting.id === id);
  if (!entry) return new SettingRefusal(id, "That setting cannot be changed right now.");
  const accepted = acceptedValue(entry.setting, value, ctx);
  if (accepted instanceof SettingRefusal) return accepted;
  return { id, ...entry.write(accepted) };
}

/** Writes a patch onto a config, an undefined value removing its key. */
export function applySettingPatch(config: UserConfig, patch: SettingPatch): void {
  for (const key of Object.keys(patch) as (keyof UserConfig)[]) {
    const value = patch[key];
    if (value === undefined) delete config[key];
    else config[key] = value as never;
  }
}

/** Settings a running session takes up from its next request; the others wait for a new one. */
export const SESSION_SETTINGS = [
  "language",
  "outputStyle",
  "parallelTasks",
  "autoCompact",
  "enableWorkflows",
  "workflowSizeGuideline",
] as const satisfies readonly (keyof UserConfig)[];

function isSessionSetting(id: string): boolean {
  return (SESSION_SETTINGS as readonly string[]).includes(id);
}

/** Saves a change in its scope: user settings, or the local file of the directory it names. */
export async function saveSettingChange(change: SettingChange): Promise<void> {
  const { scope } = change;
  if (Object.keys(change.patch).length === 0) return;
  if (scope.kind === "user") {
    updateConfigSync((current) => applySettingPatch(current, change.patch));
    // A submission can follow the panel key before the file watcher settles.
    if (isSessionSetting(change.id)) announceUserSettingSaved(change.id);
    return;
  }
  writeProjectSettings(scope.directory, "local", (file) => {
    applySettingPatch(file as UserConfig, change.patch);
  });
  if (isSessionSetting(change.id)) announceLocalSettingSaved(scope.directory, change.id);
}
