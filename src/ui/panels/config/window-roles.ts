import {
  excludedWindowModel,
  profiles,
  realtimeExecutor,
  type WindowPreferences,
  windowPreferences,
} from "@/engine/computer-use/routes.ts";
import { CATALOG } from "@/engine/model/catalog.ts";
import { canSendNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { wrapIndex } from "@/kernel/std/math.ts";
import { PROVIDER_ID_VALUES, type ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  hasConfiguredProviderCredential,
} from "@/kernel/storage/credentials.ts";
import type { SettingsRow } from "./rows.ts";

function description(route: ProviderModelRoute & { effort?: string | undefined }) {
  return `${route.provider}/${route.model}${route.effort ? ` (${route.effort})` : ""}`;
}

// These choices belong only to the local panel, not the settings channel shared with devices.
export function windowRows(cfg: UserConfig): SettingsRow[] {
  const parsed = windowPreferences.safeParse(cfg.computerUse);
  const selected = parsed.data;
  const explicit = selected && "executor" in selected ? selected : undefined;
  let value =
    cfg.computerUse === undefined ||
    (selected && !("executor" in selected) && !("provider" in selected))
      ? "Session provider profile"
      : "Invalid selection";
  if (selected && "provider" in selected) value = `${selected.provider} profile`;
  if (explicit) value = description(explicit.executor);
  if (selected?.engine === "realtime") value = description(realtimeExecutor);
  const rows: SettingsRow[] = [
    {
      kind: "windowRole",
      id: "executor",
      label: "Computer Use executor",
      value,
      description:
        "Receives whole-display screenshots for planning. Select a profile or a specific model for the next task.",
    },
  ];
  if (explicit && selected?.engine !== "realtime")
    rows.push({
      kind: "windowRole",
      id: "decider",
      label: "Computer Use risk checker",
      value: explicit.decider ? description(explicit.decider) : "Executor",
      description:
        "Receives whole-display screenshots for action risk checks. Defaults to the executor.",
    });
  return rows;
}

export function stepWindowRole(
  cfg: UserConfig,
  row: SettingsRow,
  direction: number,
  credentials?: CredentialsBundle | null,
): UserConfig {
  const parsed = windowPreferences.safeParse(cfg.computerUse).data;
  if (parsed?.engine === "realtime")
    return { ...cfg, computerUse: { ...parsed, engine: "default" } };
  const current = parsed && windowPreferences.safeParse({ ...parsed, engine: undefined }).data;
  const explicit = current && "executor" in current ? current : undefined;
  const providerAllowed = (provider: (typeof PROVIDER_ID_VALUES)[number]): boolean =>
    credentials === undefined || hasConfiguredProviderCredential(credentials, provider);
  const choices: (WindowPreferences | undefined)[] = [];
  if (row.id === "executor") {
    choices.push(undefined);
    for (const provider of PROVIDER_ID_VALUES)
      if (profiles[provider] && providerAllowed(provider)) choices.push({ provider });
  } else if (explicit) choices.push({ executor: explicit.executor });
  for (const { provider, id: model, efforts } of CATALOG()) {
    if (!providerAllowed(provider)) continue;
    if (excludedWindowModel({ provider, model }) || !canSendNatively(provider, model)) continue;
    for (const effort of [undefined, ...efforts]) {
      const route = { provider, model, ...(effort && { effort }) };
      if (row.id === "executor") choices.push({ ...explicit, executor: route });
      else if (explicit) choices.push({ ...explicit, decider: route });
    }
  }
  const valid = choices.flatMap((choice) => {
    if (!choice) return [undefined];
    const result = windowPreferences.safeParse(choice);
    return result.success ? [result.data] : [];
  });
  const active = JSON.stringify(current ?? {});
  const index = valid.findIndex((choice) => active === JSON.stringify(choice ?? {}));
  return {
    ...cfg,
    computerUse: valid[wrapIndex(index + (direction < 0 ? -1 : 1), valid.length)],
  };
}
