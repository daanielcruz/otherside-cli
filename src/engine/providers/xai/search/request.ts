import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import { parseHostedSearchSettings } from "@/kernel/config/search.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const SEARCH_NAMES: ReadonlySet<string> = new Set(["WebSearch", "web_search", "x_search"]);
const unavailableAccounts = new Set<string>();

export function isHostedSearchName(name: string): boolean {
  return SEARCH_NAMES.has(name);
}

function accountKey(ctx: RequestContext): string {
  return `${ctx.sessionId}:${producedAccount(ctx, "xai")}`;
}

export function disableXSearch(ctx: RequestContext): boolean {
  const key = accountKey(ctx);
  if (unavailableAccounts.has(key)) return false;
  unavailableAccounts.add(key);
  return true;
}

interface SearchTool {
  type: string;
  [field: string]: unknown;
}

export function hostedSearchTools(ctx: RequestContext): SearchTool[] {
  const settings = parseHostedSearchSettings(ctx.xaiSearch);
  const web: SearchTool = { type: "web_search" };
  const allowed = settings?.web?.allowedDomains;
  const excluded = settings?.web?.excludedDomains;
  if (allowed?.length) web.filters = { allowed_domains: allowed };
  if (excluded?.length) web.filters = { excluded_domains: excluded };
  if (unavailableAccounts.has(accountKey(ctx))) return [web];
  const x: SearchTool = { type: "x_search" };
  if (settings?.x?.fromDate) x.from_date = settings.x.fromDate;
  if (settings?.x?.toDate) x.to_date = settings.x.toDate;
  return [web, x];
}
