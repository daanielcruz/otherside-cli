import {
  type LineupSetting,
  type SettingChange,
  SettingRefusal,
  type SettingsContext,
  settingChange,
  settingsFor,
  UNSET_VALUE,
} from "@/engine/settings/index.ts";
import { type UserConfig } from "@/kernel/config/config.ts";
import { DEFAULT_EDITOR_MODE, EDITOR_MODE_VALUES } from "@/kernel/config/editor-mode.ts";
import { NOTIFICATION_CHANNELS } from "@/kernel/config/notification-channels.ts";
import { PERMISSION_MODES, type PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import { cycle, jobPresets } from "@/ui/panels/config/rows.ts";

export function cycledPermissionMode(current: PermissionMode, direction: number): PermissionMode {
  return cycle(PERMISSION_MODES, current, direction);
}

/**
 * The change one step along a setting makes: a toggle flips, a choice moves to
 * the next option. A saved choice that can no longer be made (a provider that
 * lost its sign-in) returns to the first option rather than being offered again;
 * a choice never made steps from the first option.
 */
export function steppedSettingChange(
  ctx: SettingsContext,
  id: string,
  direction: number,
): SettingChange | null {
  const setting = settingsFor(ctx).find((candidate) => candidate.id === id);
  if (setting === undefined || setting.kind === "text") return null;
  let value: string | boolean | string[] | undefined;
  if (setting.kind === "lineup") value = steppedJobList(setting, direction || 1);
  else if (setting.kind === "toggle") value = !setting.value;
  else {
    const values = setting.options.map((option) => option.value);
    value =
      values.includes(setting.value) || setting.value === UNSET_VALUE
        ? cycle(values, setting.value, direction || 1)
        : values[0];
  }
  if (value === undefined) return null;
  const change = settingChange(ctx, id, value);
  return change instanceof SettingRefusal ? null : change;
}

/**
 * A job's list one step along: its first choice moves to the next one it can take, its
 * backups stay behind it; off empties the list.
 */
function steppedJobList(setting: LineupSetting, direction: number): string[] {
  const presets = jobPresets(setting);
  const entries = setting.value.map((choice) => choice.entry);
  const first = entries[0];
  const at = presets.findIndex((preset) =>
    first === undefined ? preset.entries.length === 0 : preset.entries[0] === first,
  );
  const next = presets[at < 0 ? 0 : (at + direction + presets.length) % presets.length];
  if (next === undefined || next.entries.length === 0) return [];
  const [chosen] = next.entries;
  return [chosen as string, ...entries.slice(1).filter((entry) => entry !== chosen)];
}

/**
 * One step along a terminal-only row: a switch flips whichever way it is stepped, a
 * row of a fixed set moves that way through it. Every agent setting writes through
 * the shared settings module instead.
 */
export function steppedTerminalConfig(
  cfg: UserConfig,
  id: string | undefined,
  direction: 1 | -1,
): { cfg: UserConfig; verbose?: boolean } | null {
  if (id === "showTips") {
    return { cfg: { ...cfg, showTips: !(cfg.showTips ?? true) } };
  }
  if (id === "verbose") {
    const verbose = !(cfg.verbose ?? false);
    // The transcript reads the store live, so the change applies immediately.
    return { cfg: { ...cfg, verbose }, verbose };
  }
  if (id === "editorMode") {
    const current = cfg.editorMode ?? DEFAULT_EDITOR_MODE;
    return { cfg: { ...cfg, editorMode: cycle(EDITOR_MODE_VALUES, current, direction) } };
  }
  if (id === "notificationChannel") {
    const current = cfg.preferredNotifChannel ?? "auto";
    return {
      cfg: { ...cfg, preferredNotifChannel: cycle(NOTIFICATION_CHANNELS, current, direction) },
    };
  }
  return null;
}
