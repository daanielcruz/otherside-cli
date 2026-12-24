import { existsSync, readFileSync } from "node:fs";
import { updateConfig } from "@/kernel/config/config.ts";
import {
  type ProjectSettingsFile,
  projectSettingsPath,
  userSettingsPath,
  writeProjectSettings,
} from "@/kernel/config/scope.ts";
import type { PermissionBehavior, SettingsPermissionsBlock } from "@/kernel/permissions/types.ts";
import { parseRuleValueText, serializeRuleValue } from "@/kernel/permissions/types.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** The scopes a person writes rules to; managed settings are never written. */
export type RuleFileScope = "user" | "project" | "local";

export interface RuleFileChange {
  scope: RuleFileScope;
  /** The project a project or local rule belongs to. */
  directory?: string;
  behavior: PermissionBehavior;
  rule: string;
}

/** A settings file that cannot be read as JSON is refused, never replaced. */
export class RuleFileRefusal extends Error {}

export function ruleFilePath(scope: RuleFileScope, directory: string | undefined): string {
  if (scope === "user") return userSettingsPath();
  if (directory === undefined) throw new Error(`A ${scope} rule needs its project folder.`);
  return projectSettingsPath(directory, scope);
}

function requireReadable(path: string): void {
  if (!existsSync(path)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed))
    throw new RuleFileRefusal(`Cannot modify invalid or unreadable JSON file: ${path}`);
}

/** Two spellings of one rule, as the rules are matched. */
function sameRule(first: unknown, second: string): boolean {
  if (typeof first !== "string") return false;
  const left = parseRuleValueText(first);
  const right = parseRuleValueText(second);
  return left !== null && right !== null && serializeRuleValue(left) === serializeRuleValue(right);
}

/**
 * Writes one rule change into one scope's settings file, read at the moment of writing: every
 * other key and every other rule stays as it is. The write is marked as this agent's own.
 */
async function changeRuleFile(
  change: RuleFileChange,
  edit: (rules: unknown[]) => unknown[],
): Promise<void> {
  const path = ruleFilePath(change.scope, change.directory);
  requireReadable(path);
  const apply = (holder: { permissions?: SettingsPermissionsBlock }): void => {
    const permissions = isRecord(holder.permissions) ? holder.permissions : {};
    const current = permissions[change.behavior];
    permissions[change.behavior] = edit(Array.isArray(current) ? current : []) as string[];
    holder.permissions = permissions;
  };
  if (change.scope === "user") {
    await updateConfig(apply);
    return;
  }
  writeProjectSettings(change.directory!, change.scope, (file: ProjectSettingsFile) => apply(file));
}

/** Adds the rule to the scope's list for its behaviour, unless that list already holds it. */
export function addPermissionRule(change: RuleFileChange): Promise<void> {
  return changeRuleFile(change, (rules) =>
    rules.some((rule) => sameRule(rule, change.rule)) ? rules : [...rules, change.rule],
  );
}

/** Removes the rule, however the file spells it, from the scope's list for its behaviour. */
export function removePermissionRule(change: RuleFileChange): Promise<void> {
  return changeRuleFile(change, (rules) => rules.filter((rule) => !sameRule(rule, change.rule)));
}
