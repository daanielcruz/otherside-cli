import type { McpCallIdentity } from "@/kernel/mcp/protocol/tool-label.ts";

export interface ToolLabelInput {
  name: string;
  args: unknown;
  /** Stored with the call; the only source once its server is gone. */
  mcpIdentity?: McpCallIdentity | undefined;
}

/** The title the transcript gives a tool call; empty for a call it does not title. */
export type ToolLabelResolver = (input: ToolLabelInput) => string;

let resolver: ToolLabelResolver | null = null;

export function registerToolLabelResolver(impl: ToolLabelResolver): void {
  resolver = impl;
}

/** The transcript's title for a call, or its raw tool name when no resolver is registered. */
export function toolLabelFor(input: ToolLabelInput): string {
  return resolver ? resolver(input) : input.name;
}

export function _resetToolLabelResolverForTests(): void {
  resolver = null;
}
