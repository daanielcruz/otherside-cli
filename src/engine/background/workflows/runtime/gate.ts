import type { UserConfig } from "@/kernel/config/config.ts";

export const ENABLE_WORKFLOWS_DEFAULT = false;

export function isWorkflowEnabled(config: UserConfig): boolean {
  return config.enableWorkflows ?? ENABLE_WORKFLOWS_DEFAULT;
}
