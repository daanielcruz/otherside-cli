import { isRecord } from "@/kernel/std/value-guards.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { truncateToWidth } from "@/ui/transcript/tool-render/format.ts";

/** What a server-side web search call did: searched, read one page, or searched inside one. */
export type WebSearchAction = "search" | PageAction;
type PageAction = "open_page" | "find_in_page";

/** How each page action names itself in a title and in its result line. */
const PAGE_ACTIONS: Record<PageAction, { title: string; done: string }> = {
  open_page: { title: "Open page", done: "Page read" },
  find_in_page: { title: "Find in page", done: "Searched page" },
};

/** The action types a provider writes on its search item, by the action they name. */
const RECORDED_ACTION_TYPES: Readonly<Record<string, WebSearchAction>> = {
  search: "search",
  open_page: "open_page",
  find_in_page: "find_in_page",
  find: "find_in_page",
};

export interface PageTarget {
  url: string;
  pattern?: string;
}

/**
 * The action a recorded web search call performed. The provider's own item, kept with the
 * call, names it; a call recorded without that item, or whose final item omits the action,
 * says it through its fields: a page and a pattern were searched in, a page alone was read.
 */
export function webSearchAction(args: unknown): WebSearchAction {
  if (!isRecord(args)) return "search";
  const recorded = recordedActionType(args.hostedCall);
  if (recorded !== undefined) return recorded;
  if (typeof args.query === "string" && args.query.length > 0) return "search";
  if (typeof args.url !== "string") return "search";
  return typeof args.pattern === "string" ? "find_in_page" : "open_page";
}

function recordedActionType(hostedCall: unknown): WebSearchAction | undefined {
  if (!isRecord(hostedCall) || !isRecord(hostedCall.action)) return undefined;
  const type = hostedCall.action.type;
  return typeof type === "string" ? RECORDED_ACTION_TYPES[type] : undefined;
}

export function isPageAction(action: WebSearchAction): action is PageAction {
  return action !== "search";
}

export function pageActionTitle(action: PageAction): string {
  return PAGE_ACTIONS[action].title;
}

export function pageActionDone(action: PageAction): string {
  return PAGE_ACTIONS[action].done;
}

/** The page a page action addressed, from the call's fields or the provider's item. */
export function pageTarget(args: unknown, action: PageAction): PageTarget {
  const fields = isRecord(args) ? args : {};
  const recorded =
    isRecord(fields.hostedCall) && isRecord(fields.hostedCall.action)
      ? fields.hostedCall.action
      : {};
  const url = firstString(fields.url, recorded.url) ?? "";
  if (action === "open_page") return { url };
  return { url, pattern: firstString(fields.pattern, recorded.pattern) ?? "" };
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

const SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;
const WWW = /^www\./i;
const FIELD_SEPARATOR = ", ";
const QUOTES_WIDTH = 2;

/**
 * The page action's argument. In full it is the address and the pattern as recorded. Shown
 * at a glance the address drops its scheme and a leading `www.`, and when `room` is known
 * both fields fit in it together: each keeps up to an even share of the cells, a short one
 * leaves its spare cells to the other, and a cut field ends in an ellipsis inside its own
 * quotes.
 */
export function pageActionArgument(
  target: PageTarget,
  options: { full: boolean; room?: number | null | undefined },
): string {
  if (options.full) return fieldsText(target.url, target.pattern);
  const url = target.url.replace(SCHEME, "").replace(WWW, "");
  const room = options.room ?? null;
  if (room === null) return fieldsText(url, target.pattern);
  if (target.pattern === undefined) return truncateToWidth(url, room);
  const fieldsRoom = room - stringWidth(FIELD_SEPARATOR) - QUOTES_WIDTH;
  return fieldsText(...sharedRoom(url, target.pattern, fieldsRoom));
}

function fieldsText(url: string, pattern: string | undefined): string {
  return pattern === undefined ? url : `${url}${FIELD_SEPARATOR}"${pattern}"`;
}

function sharedRoom(first: string, second: string, room: number): [string, string] {
  const firstWidth = stringWidth(first);
  const secondWidth = stringWidth(second);
  if (room < 2 || firstWidth + secondWidth <= room) return [first, second];
  const half = Math.floor(room / 2);
  let firstRoom = room - half;
  if (firstWidth <= firstRoom) firstRoom = firstWidth;
  else if (secondWidth <= half) firstRoom = room - secondWidth;
  return [truncateToWidth(first, firstRoom), truncateToWidth(second, room - firstRoom)];
}
