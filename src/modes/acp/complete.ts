import { sessionSignInIds } from "@/engine/accounts/session-sign-in.ts";
import { WITHHELD_REFUSAL_TEXT } from "@/engine/contract/defaults/withheld-refusals.ts";
import { effortLevelsForModel } from "@/engine/model/catalog.ts";
import { shortTextRoute } from "@/engine/model/facts/cheapest-strongest.ts";
import { queryModel } from "@/engine/transport/oneshot.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { isEffortLevel } from "@/kernel/std/types/effort.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { catalogSelection, routeId } from "./catalog.ts";
import { invalidParams, ProtocolError, parseParams } from "./protocol/errors.ts";
import { completeParams } from "./protocol/schema.ts";
import { signedInRoute } from "./session/selection.ts";

/** The route of a session open in this process, or undefined for one that is not. */
export type OpenSessionRoute = (sessionId: string) => ProviderModelRoute | undefined;

/**
 * The route a one-shot request runs on: the model it names, else the cheapest of
 * the provider of the open session it names, else of the provider a new session starts on.
 */
export async function requestedRoute(
  input: {
    model?: string | undefined;
    effort?: string | undefined;
    sessionId?: string | undefined;
  },
  openSessionRoute: OpenSessionRoute = () => undefined,
) {
  const { route: defaults } = catalogSelection();
  const session = (input.sessionId && openSessionRoute(input.sessionId)) || defaults;
  const named = input.model ?? routeId(shortTextRoute(session));
  const signIns = input.sessionId ? sessionSignInIds({ sessionId: input.sessionId }) : {};
  const route = await signedInRoute(named, signIns);
  const { permissionMode } = defaults;
  const effort = input.effort;
  if (effort === undefined) return { route, permissionMode };
  if (!isEffortLevel(effort) || !effortLevelsForModel(route).includes(effort))
    invalidParams(`Unsupported effort '${effort}' for ${routeId(route)}.`);
  return { route, permissionMode, effort };
}

export async function completeText(
  params: unknown,
  request: { signal?: AbortSignal | undefined; openSessionRoute: OpenSessionRoute },
) {
  const { signal, openSessionRoute } = request;
  const input = parseParams(completeParams, params);
  const { route, permissionMode, effort } = await requestedRoute(input, openSessionRoute);
  if (signal?.aborted) throw new ProtocolError(-32800, "Request cancelled.");
  const result = await queryModel(
    {
      ...route,
      effort: null,
      permissionMode,
      cwd: process.cwd(),
      sessionId: input.sessionId ?? `acp-completion-${uuidv4()}`,
      ...(signal ? { abortSignal: signal } : {}),
    },
    {
      userPrompt: input.prompt,
      ...(input.system !== undefined ? { systemPrompt: input.system } : {}),
      ...(effort !== undefined ? { effort, disableThinking: false } : {}),
      ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    },
  ).catch(() => ({ error: WITHHELD_REFUSAL_TEXT }));
  if (signal?.aborted) throw new ProtocolError(-32800, "Request cancelled.");
  if ("error" in result) throw new ProtocolError(-32603, WITHHELD_REFUSAL_TEXT);
  return { text: result.text, model: routeId(route) };
}
