import { listedProviderSection } from "@/harness/core/available-models-guidance.ts";
import { renderMemoryFileEntry } from "@/harness/core/memory-section.ts";
import type { ListedProvider, ModelListingChange } from "@/kernel/std/types/model-listing.ts";
import type { OpeningNotice } from "@/kernel/std/types/opening-notice.ts";

const FILES_CHANGED_HEADING =
  "These instruction files changed since this conversation began. Each text below replaces the earlier copy of the same file.";

function modelNames(providers: readonly ListedProvider[]): string {
  return providers
    .map(({ provider, models }) => `${models.map(({ id }) => id).join(", ")} (${provider})`)
    .join("; ");
}

/** What left is named first: a bare second list leaves some models answering from the first. */
function renderModelListingChange({ listing, removed, added }: ModelListingChange): string {
  const summary = [
    "The list of available models was updated.",
    ...(removed.length > 0 ? [`No longer available: ${modelNames(removed)}.`] : []),
    ...(added.length > 0 ? [`Now available: ${modelNames(added)}.`] : []),
    listing.providers.length > 0
      ? "The list below is the current one and replaces every earlier one:"
      : "No model is available for delegated agents now.",
  ].join(" ");
  return [summary, ...listing.providers.map(listedProviderSection)].join("\n\n");
}

export function renderOpeningNotice(notice: OpeningNotice): string {
  const sections: string[] = [];
  if (notice.currentDate !== undefined) {
    sections.push(`Today's date is now ${notice.currentDate}.`);
  }
  if (notice.files !== undefined) {
    if (notice.files.updated.length > 0) {
      sections.push(
        FILES_CHANGED_HEADING,
        ...notice.files.updated.map((file) => renderMemoryFileEntry(file)),
      );
    }
    for (const removedPath of notice.files.removed) {
      sections.push(`${removedPath} was removed; its instructions no longer apply.`);
    }
  }
  if (notice.scratchpad !== undefined) {
    sections.push(
      `Your scratchpad directory is now ${notice.scratchpad}. It replaces the one named earlier in this conversation, which belongs to another conversation: you may read files left there, but write only to yours.`,
    );
  }
  if (notice.models !== undefined) sections.push(renderModelListingChange(notice.models));
  return sections.join("\n\n");
}
