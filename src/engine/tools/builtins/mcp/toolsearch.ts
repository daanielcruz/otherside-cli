import { getProviderConfig } from "@/engine/contract/registry.ts";
import { isImageGenerationAvailable } from "@/engine/providers/image-generation.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import {
  activeDeferredToolNames,
  announceDeferredTool,
  catalogSchemasForOverrides,
  forceAnnounceDeferredTool,
  isDeferredToolName,
} from "@/engine/tools/deferred.ts";
import type { DeferredOverrides } from "@/engine/tools/deferred-overrides.ts";
import { isForkDisallowedTool } from "@/engine/tools/fork-disallowed.ts";
import { baseSchemas, toolAvailableForRoute } from "@/engine/tools/index.ts";
import * as registry from "@/engine/tools/registry.ts";
import ToolSearchSchema from "@/harness/tools/ToolSearch/tool.json" with { type: "json" };
import { loadConfigSync } from "@/kernel/config/config.ts";
import { isMcpToolName } from "@/kernel/mcp/index.ts";
import { hasWholeToolDenyRule } from "@/kernel/permissions/index.ts";
import { loadRulesSync } from "@/kernel/permissions/persist.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { connectingServerNames, settlePendingServers } from "./pending-servers.ts";

const DEFAULT_MAX_RESULTS = 5;

interface ToolSearchInput {
  query?: unknown;
  max_results?: unknown;
}

function err(toolUseId: string, msg: string): ToolResult {
  return { tool_use_id: toolUseId, content: msg, is_error: true };
}

// Characters that mark a query as a regular expression (`^(Agent|Task)$`, `a|b`).
const PATTERN_SYNTAX = /[|^$()[\]*?.\\]/;

// A query written as a regular expression is matched as one against names and
// descriptions. One that matches nothing — or fails to compile — falls back to
// keyword terms, so a stray `.` or an unbalanced `(` never loses a result.
export function keywordSearch(pool: CatalogEntry[], query: string): CatalogEntry[] {
  const pattern = PATTERN_SYNTAX.test(query) ? compilePattern(query) : null;
  const byPattern = pattern === null ? [] : patternSearch(pool, pattern);
  return byPattern.length > 0 ? byPattern : termSearch(pool, query);
}

function compilePattern(query: string): RegExp | null {
  try {
    return new RegExp(query, "i");
  } catch {
    return null;
  }
}

function patternSearch(pool: CatalogEntry[], pattern: RegExp): CatalogEntry[] {
  return rankByScore(pool, (entry) => {
    if (pattern.test(entry.name)) return 2;
    return pattern.test(entry.description) ? 1 : 0;
  });
}

// Multi-term keyword ranking (the documented behaviour): split the query into
// terms on spaces and `|`, dropping anchors and groups; a `+term` REQUIRES
// `term` in the tool name; every tool is scored by how many terms it matches
// (name hit weighs more than description) and the best are returned. A
// literal-substring match of the whole query missed multi-word queries like
// "notebook jupyter".
function termSearch(pool: CatalogEntry[], query: string): CatalogEntry[] {
  const terms = query
    .toLowerCase()
    .split(/[\s|]+/)
    .map((term) => term.replace(/[\^$()]/g, ""))
    .filter(Boolean);
  const required = terms
    .filter((t) => t.startsWith("+"))
    .map((t) => t.slice(1))
    .filter(Boolean);
  const optional = terms.filter((t) => !t.startsWith("+"));
  return rankByScore(pool, (entry) => {
    const name = entry.name.toLowerCase();
    const description = entry.description.toLowerCase();
    if (required.some((t) => !name.includes(t))) return 0;
    let score = required.length;
    for (const t of optional) {
      if (name.includes(t)) score += 2;
      else if (description.includes(t)) score += 1;
    }
    return score;
  });
}

function rankByScore(
  pool: CatalogEntry[],
  scoreOf: (entry: CatalogEntry) => number,
): CatalogEntry[] {
  return pool
    .map((entry) => ({ entry, score: scoreOf(entry) }))
    .filter((scored) => scored.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((scored) => scored.entry);
}

interface CatalogEntry {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

function deferredOverridesFor(ctx: RequestContext): DeferredOverrides {
  return (
    getProviderConfig(ctx.provider)?.deferredOverrides ?? {
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: true,
    }
  );
}

function canLoadImageGenerator(ctx: RequestContext): boolean {
  // The main request declares every eligible generator outright. Its declarations
  // reflect the live settings, and declaredOutsideCatalog handles exact selection.
  if (ctx.declaredToolNames && ctx.forkAllowSet === undefined) return false;
  // A fork can inherit an immediate declaration or load its own. Keep its own
  // loads in the catalog so the next notice does not report them as removed.
  if (
    ctx.declaredToolNames?.has("GenerateImage") &&
    !activeDeferredToolNames(ctx.agentOwnerId).includes("GenerateImage")
  ) {
    return false;
  }
  return isImageGenerationAvailable(loadConfigSync(), ctx.provider, ctx.sessionId);
}

function catalog(ctx: RequestContext): CatalogEntry[] {
  const permissionRules = loadRulesSync(ctx.cwd);
  const overrides = deferredOverridesFor(ctx);
  const implemented = new Set(registry.list().map((handler) => handler.schema.name));
  for (const name of ctx.scopedToolHandlers?.keys() ?? []) implemented.add(name);
  const forkAllowSet = ctx.forkAllowSet;
  const scopeFilter = (name: string): boolean => {
    if (!toolAvailableForRoute(name, ctx)) return false;
    if (name === "GenerateImage" && !canLoadImageGenerator(ctx)) return false;
    if (forkAllowSet === undefined) return true;
    if (isForkDisallowedTool(name)) return false;
    if (forkAllowSet === null) return true;
    return forkAllowSet.has(name) || (ctx.forkDeferredAllow?.has(name) ?? false);
  };
  const schemas = [
    ...baseSchemas.filter((schema) => implemented.has(schema.name) && scopeFilter(schema.name)),
    ...catalogSchemasForOverrides(overrides, implemented, ctx).filter((schema) =>
      scopeFilter(schema.name),
    ),
    ...registry
      .list()
      .map((handler) => handler.schema)
      .filter(
        (schema) =>
          isMcpToolName(schema.name) &&
          scopeFilter(schema.name) &&
          !hasWholeToolDenyRule(permissionRules, schema.name),
      ),
  ];
  // Fork-scoped tools (e.g. an agent's own MCP servers) are declared directly, but a
  // model probing ToolSearch for them must still find them — an empty match
  // reads as "tool doesn't exist" and sends the model into a search loop.
  const indexed = new Set(schemas.map((schema) => schema.name));
  for (const handler of ctx.scopedToolHandlers?.values() ?? []) {
    const schema = handler.schema;
    if (
      !indexed.has(schema.name) &&
      scopeFilter(schema.name) &&
      (!isMcpToolName(schema.name) || !hasWholeToolDenyRule(permissionRules, schema.name))
    )
      schemas.push(schema);
  }
  return schemas.map((schema) => ({
    name: schema.name,
    description: schema.description,
    input_schema: schema.inputSchema,
  }));
}

function deferredOnly(entries: CatalogEntry[], alsoKeep?: ReadonlySet<string>): CatalogEntry[] {
  return entries.filter(
    (e) => isDeferredToolName(e.name) || isMcpToolName(e.name) || (alsoKeep?.has(e.name) ?? false),
  );
}

/**
 * The tools a ToolSearch call made under `ctx` can load, in catalog order: the
 * deferred bundled tools and the server tools its scope admits. A tool scoped
 * onto the request is declared outright, so it is never among them.
 */
export function loadableToolNames(ctx: RequestContext): string[] {
  const scoped = new Set(ctx.scopedToolHandlers?.keys() ?? []);
  return deferredOnly(catalog(ctx))
    .map((entry) => entry.name)
    .filter((name) => !scoped.has(name));
}

export const ToolSearch: ToolHandler = {
  schema: {
    name: ToolSearchSchema.name,
    description: ToolSearchSchema.description,
    inputSchema: ToolSearchSchema.inputSchema,
  },
  isConcurrencySafe: true,
  render: {
    isTransparent: () => true,
  },
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as ToolSearchInput;
    const query = typeof args.query === "string" ? args.query : null;
    if (query == null) return err(call.id, "query is required");

    const maxResults =
      typeof args.max_results === "number" &&
      Number.isFinite(args.max_results) &&
      args.max_results > 0
        ? Math.floor(args.max_results)
        : DEFAULT_MAX_RESULTS;

    const scopedNames: ReadonlySet<string> = new Set(ctx.scopedToolHandlers?.keys() ?? []);
    let { matches, alreadyDeclared } = searchCatalog(ctx, query, scopedNames);
    // A server still connecting may hold what was asked for: give it a moment
    // and search again, as the notice of connecting servers promises.
    if (
      matches.length === 0 &&
      alreadyDeclared.length === 0 &&
      (await settlePendingServers(ctx.cwd, ctx.abortSignal))
    ) {
      ({ matches, alreadyDeclared } = searchCatalog(ctx, query, scopedNames));
    }

    const tools = matches.slice(0, maxResults).map((s) => ({
      name: s.name,
      description: s.description,
      input_schema: s.input_schema,
    }));
    const found = [...tools.map((tool) => tool.name), ...alreadyDeclared];
    for (const tool of tools) {
      // Scoped tools are already declared on the request — announcing them as
      // deferred would double-declare on the next round. Announcements land in
      // the CALLER's scope: a subagent's load never widens the main session's
      // declared set, and vice versa.
      if (scopedNames.has(tool.name)) continue;
      if (ctx.forkDeferredAllow?.has(tool.name)) {
        forceAnnounceDeferredTool(tool.name, ctx.agentOwnerId);
      } else {
        announceDeferredTool(tool.name, ctx.agentOwnerId);
      }
    }

    return {
      tool_use_id: call.id,
      content:
        found.length === 0
          ? noMatchText(connectingServerNames())
          : found.map((name) => ({ type: "tool_reference" as const, tool_name: name })),
    };
  },
};

/** Past this many names a list of servers is cut short. */
const LISTED_SERVER_LIMIT = 30;

/** What a search that found nothing says, naming servers whose tools may still arrive. */
function noMatchText(connecting: readonly string[]): string {
  const text = "No matching deferred tools found";
  if (connecting.length === 0) return text;
  const listed =
    connecting.length > LISTED_SERVER_LIMIT
      ? `${connecting.slice(0, LISTED_SERVER_LIMIT).join(", ")}, …and ${connecting.length - LISTED_SERVER_LIMIT} more`
      : connecting.join(", ");
  return `${text}. Some MCP servers are still connecting: ${listed}. Their tools will become available shortly — try searching again. If you're looking for a capability rather than a specific tool name, try keywords that might match the server's purpose (e.g., 'slack message', 'calendar event'). Once you find a matching tool, call it directly — do not stop after searching.`;
}

interface SearchOutcome {
  matches: CatalogEntry[];
  /**
   * Tools the request already declares that the catalog does not hold. Asking
   * for one by name finds it — a no-op, since it is loaded — so the model goes
   * on instead of concluding it has no such tool.
   */
  alreadyDeclared: string[];
}

function searchCatalog(
  ctx: RequestContext,
  query: string,
  scopedNames: ReadonlySet<string>,
): SearchOutcome {
  const all = catalog(ctx);
  const selectPrefix = "select:";
  if (query.toLowerCase().startsWith(selectPrefix)) {
    const wanted = query
      .slice(selectPrefix.length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => registry.get(name)?.schema.name ?? name);
    return {
      matches: all.filter((s) => wanted.includes(s.name)),
      alreadyDeclared: wanted.flatMap((name) => declaredOutsideCatalog(ctx, all, name)),
    };
  }
  if (query.trim() === "") return { matches: deferredOnly(all, scopedNames), alreadyDeclared: [] };
  const exactName = query.trim().toLowerCase();
  const matches = all.filter((entry) => entry.name.toLowerCase() === exactName);
  const alreadyDeclared = declaredOutsideCatalog(ctx, all, query.trim());
  if (matches.length > 0 || alreadyDeclared.length > 0) return { matches, alreadyDeclared };
  return { matches: keywordSearch(deferredOnly(all, scopedNames), query), alreadyDeclared: [] };
}

/** The declared tool a name stands for, when the catalog does not already list it. */
function declaredOutsideCatalog(
  ctx: RequestContext,
  catalogEntries: readonly CatalogEntry[],
  name: string,
): string[] {
  const wanted = name.toLowerCase();
  const declared = [...(ctx.declaredToolNames ?? [])].find(
    (declaredName) => declaredName.toLowerCase() === wanted,
  );
  if (
    declared === undefined ||
    !toolAvailableForRoute(declared, ctx) ||
    catalogEntries.some((entry) => entry.name === declared)
  )
    return [];
  return [declared];
}
