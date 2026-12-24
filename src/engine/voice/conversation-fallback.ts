import { isFollowEntry, jobList } from "@/engine/model/jobs/jobs.ts";
import { SettingRefusal, saveSettingChange, settingChange } from "@/engine/settings/index.ts";
import { jobSettingId } from "@/engine/settings/jobs.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

/** The voice conversation list with a confirmed provider ahead of every fixed choice that could not hold one. */
export function withConfirmedProvider(list: readonly string[], provider: ProviderId): string[] {
  const follows = list.filter(isFollowEntry);
  const fixed = list.filter((entry) => !isFollowEntry(entry) && entry !== provider);
  return [...follows, provider, ...fixed];
}

/**
 * Saves a confirmed first-time choice into the voice conversation list, through the same
 * setting a reader changes by hand, so every client hears of it as of any setting change.
 */
export async function saveConversationFallback(
  provider: ProviderId,
  config: UserConfig,
  credentials: CredentialsBundle | null,
): Promise<void> {
  const change = settingChange(
    { config, credentials, outputStyles: [] },
    jobSettingId("voiceConversation"),
    withConfirmedProvider(jobList("voiceConversation", config), provider),
  );
  if (change instanceof SettingRefusal) throw change;
  await saveSettingChange(change);
}
