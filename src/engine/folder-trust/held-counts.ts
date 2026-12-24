import type { HeldItem } from "./held-content.ts";

export type CountedNoun = readonly [singular: string, plural: string];

/** How the terminal counts each kind of held item. */
export const HELD_KIND_NAMES: Readonly<Record<HeldItem["kind"], CountedNoun>> = {
  hook: ["hook", "hooks"],
  allow_rule: ["allow rule", "allow rules"],
  extra_folder: ["extra folder", "extra folders"],
  plugin_enabled: ["plugin switched on", "plugins switched on"],
  agent: ["agent that sets its own permissions", "agents that set their own permissions"],
  server_approval: ["MCP server approval", "MCP server approvals"],
};

/** "1 hook", "3 hooks". */
export function countedNoun(count: number, [singular, plural]: CountedNoun): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
