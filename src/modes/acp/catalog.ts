import { z } from "zod";
import {
  extraSignInSupport,
  signInFormDefaults,
  signInFormGroup,
  signInForms,
  signInFormTitle,
  signInMethods,
  signInOverride,
  storedSignIns,
} from "@/engine/accounts/login.ts";
import {
  extraSignInSessionCounts,
  REMOVED_SIGN_IN_LABEL,
} from "@/engine/accounts/session-sign-in.ts";
import { isWorkflowEnabled } from "@/engine/background/workflows/runtime/gate.ts";
import type { SignInForm } from "@/engine/contract/login.ts";
import { getProviderConfig, listProviderChoices } from "@/engine/contract/registry.ts";
import {
  availableModelsForProvider,
  defaultEffortForModel,
  effortLevelsForModel,
  findModel,
  modelsForProvider,
} from "@/engine/model/catalog.ts";
import { fastModeForProvider, loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { hasConfiguredProviderCredential, loadAll } from "@/kernel/storage/credentials.ts";
import { extraSignInAddRefusal } from "./account.ts";
import type { ProtocolVersion } from "./protocol/types.ts";
import { resolveSessionState } from "./session/broker.ts";

/** What a client needs to render a form: its fields, never how the provider checks or stores them. */
async function formDescription(form: SignInForm) {
  const defaults = await signInFormDefaults(form, "catalog");
  const group = signInFormGroup(form);
  return {
    method: form.method,
    label: signInFormTitle(form),
    ...(group ? { group, labelInGroup: form.label } : {}),
    fields: form.fields.map((field) => ({
      id: field.id,
      label: field.label,
      secret: field.secret,
      optional: field.optional,
      ...(!field.secret && (defaults[field.id] ?? field.default) !== undefined
        ? { default: defaults[field.id] ?? field.default }
        : {}),
      ...(field.description !== undefined ? { description: field.description } : {}),
    })),
  };
}

/** The provider's stored sign-ins and any hold on them, as a client lists and explains them. */
function signInState(provider: ProviderId) {
  const override = signInOverride(provider);
  return {
    storedSignIns: storedSignIns(provider).map(({ id, label, inUse }) => ({ id, label, inUse })),
    ...(override && {
      signInOverride: {
        lane: override.lane,
        message: override.message,
        methods: override.methods,
      },
    }),
  };
}

/** The provider's extra sign-ins, each with the sessions open on this machine that use it now. */
function extraSignInState(provider: ProviderId) {
  const support = extraSignInSupport(provider);
  const held = support?.held() ?? null;
  const sessions = support ? extraSignInSessionCounts(provider) : new Map<string, number>();
  return {
    standardLabel: "Standard",
    removedLabel: REMOVED_SIGN_IN_LABEL,
    entries: (support?.list() ?? []).map(({ unusable, ...entry }) => ({
      ...entry,
      ...(unusable ? { reason: unusable.reason, reasonText: unusable.text } : {}),
      sessions: sessions.get(entry.id) ?? 0,
      // A sign-in can see another list than the standard one (refused or plan-gated models).
      models: modelsForProvider(provider)
        .filter((model) => support?.modelAvailable(entry.id, model.id))
        .map((model) => routeId({ provider, model: model.id })),
    })),
    canAdd: support !== null,
    ...(support
      ? { addMethods: support.addMethods }
      : { addRefusal: extraSignInAddRefusal(provider) }),
    ...(held ? { held } : {}),
  };
}

export function routeId(route: ProviderModelRoute): string {
  return `${route.provider}/${route.model}`;
}

export function catalogSelection(config: UserConfig = loadConfigSync()) {
  const route = resolveSessionState(config);
  return { route, defaults: { model: routeId(route), effort: route.effort } };
}

/** The user settings a published catalog reflects: the defaults and each provider's fast mode start. */
export function catalogSettings(config: UserConfig): string {
  return JSON.stringify({
    defaults: catalogSelection(config).defaults,
    fastMode: listProviderChoices().map(({ id }) => fastModeForProvider(config, id)),
  });
}

const modelTiers = z.object({ serviceTiers: z.array(z.string()) });

/** Fast mode is the priority tier: the provider offers it and the model takes it. */
export function canRunFast(route: ProviderModelRoute): boolean {
  if (getProviderConfig(route.provider)?.featureFlags?.fastMode !== true) return false;
  const tiers = modelTiers.safeParse(findModel(route)?.augment);
  return tiers.success && tiers.data.serviceTiers.includes("priority");
}

export async function providerCatalog(
  version: ProtocolVersion,
  context: { route?: ProviderModelRoute; config?: UserConfig } = {},
) {
  const { config = loadConfigSync() } = context;
  const { route: defaultRoute, defaults } = catalogSelection(config);
  const route = context.route ?? defaultRoute;
  const ultracode = isWorkflowEnabled(config);
  /** A session's config is a snapshot; a new session starts from the saved settings. */
  const saved = context.config ? loadConfigSync() : config;
  const modelOption = (route: ProviderModelRoute, name: string) => ({
    value: routeId(route),
    name,
    _meta: {
      "otherside/model": {
        efforts: effortLevelsForModel(route),
        defaultEffort: defaultEffortForModel(route),
        ultracode,
        ...(canRunFast(route) ? { fastMode: fastModeForProvider(saved, route.provider) } : {}),
      },
    },
  });
  const credentials = await loadAll();
  const models = await Promise.all(
    listProviderChoices().map(async ({ id, name }, order) => {
      const signedIn = hasConfiguredProviderCredential(credentials, id);
      const extraSignIns = extraSignInState(id);
      const signable = signedIn || extraSignIns.entries.some((entry) => entry.usable);
      const options = signable
        ? availableModelsForProvider(id).map((model) =>
            modelOption({ provider: id, model: model.id }, model.displayName),
          )
        : [];
      if (!signable && route.provider === id)
        options.push(modelOption(route, findModel(route)?.displayName ?? route.model));
      return {
        [version === 2 ? "groupId" : "group"]: id,
        name,
        options,
        _meta: {
          "otherside/provider": {
            id,
            name,
            authStatus: signedIn ? "authenticated" : "unauthenticated",
            signInMethods: signInMethods(id),
            signInForms: await Promise.all(signInForms(id).map(formDescription)),
            ...signInState(id),
            extraSignIns,
            order,
          },
        },
      };
    }),
  );
  return { models, defaults };
}
