import {
  PROMPTS_CHANGED_NOTICE,
  RESOURCES_CHANGED_NOTICE,
  TOOLS_CHANGED_NOTICE,
} from "./constants.ts";
import type { McpServerCapabilities } from "./types.ts";

type ListCapability = McpServerCapabilities["tools"];

function declaresListChanged(capability: ListCapability): boolean {
  return typeof capability === "object" && capability.listChanged === true;
}

function declaresList(capability: ListCapability): boolean {
  return !!capability;
}

/**
 * The lists a server can say changed, each with what its `initialize` result must
 * declare before such a notice is taken in. A tool list is only watched when the
 * server says it announces changes to it; prompts and resources as soon as the
 * server offers them at all.
 */
const LIST_CHANGES = [
  {
    method: TOOLS_CHANGED_NOTICE,
    capability: (caps: McpServerCapabilities) => caps.tools,
    watched: declaresListChanged,
  },
  {
    method: PROMPTS_CHANGED_NOTICE,
    capability: (caps: McpServerCapabilities) => caps.prompts,
    watched: declaresList,
  },
  {
    method: RESOURCES_CHANGED_NOTICE,
    capability: (caps: McpServerCapabilities) => caps.resources,
    watched: declaresList,
  },
] as const;

/**
 * Whether a notice from a server with these capabilities is taken in. Only list
 * changes are held to a declaration; every other notice passes.
 */
export function watchesNotice(method: string, capabilities: McpServerCapabilities | null): boolean {
  const change = LIST_CHANGES.find((entry) => entry.method === method);
  if (change === undefined) return true;
  return capabilities !== null && change.watched(change.capability(capabilities));
}

/** The list-change notices a server with these capabilities says it sends. */
export function announcedListChanges(capabilities: McpServerCapabilities | null): string[] {
  if (capabilities === null) return [];
  return LIST_CHANGES.filter((entry) => declaresListChanged(entry.capability(capabilities))).map(
    (entry) => entry.method,
  );
}
