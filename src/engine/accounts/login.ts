import type {
  ContinuingSignInForm,
  ExtraSignInSupport,
  FinalizeLoginResult,
  LoginFlow,
  OAuthHandle,
  SavedSignInForm,
  SignInForm,
  SignInMethod,
  SignInOverride,
  StoredSignIn,
  ValidationHandler,
} from "@/engine/contract/login.ts";
import { LOGIN_TIMEOUT_MS } from "@/engine/contract/login.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

export function signInForms(provider: ProviderId): readonly SignInForm[] {
  const flow = getProviderConfig(provider)?.beginLogin;
  if (flow?.kind === "form" || flow?.kind === "openai_custom") return flow.forms;
  if (flow?.kind === "oauth_pkce") return flow.forms ?? [];
  return [];
}

/** The sign-ins the provider still holds, the one in use marked. */
export function storedSignIns(provider: ProviderId): readonly StoredSignIn[] {
  const flow = getProviderConfig(provider)?.beginLogin;
  return flow?.kind === "oauth_pkce" ? (flow.storedSignIns?.() ?? []) : [];
}

/** The provider's extra sign-ins, or null for a provider that takes none. */
export function extraSignInSupport(provider: ProviderId): ExtraSignInSupport | null {
  const flow = getProviderConfig(provider)?.beginLogin;
  return flow?.kind === "oauth_pkce" || flow?.kind === "form" ? (flow.extraSignIns ?? null) : null;
}

/** What the process environment holds for the provider's sign-in, or null when nothing is held. */
export function signInOverride(provider: ProviderId): SignInOverride | null {
  const flow = getProviderConfig(provider)?.beginLogin;
  return flow?.kind === "oauth_pkce" ? (flow.signInOverride?.() ?? null) : null;
}

export function signInMethods(provider: ProviderId): SignInMethod[] {
  const flow = getProviderConfig(provider)?.beginLogin;
  const methods: SignInMethod[] = flow?.kind === "oauth_pkce" ? ["oauth"] : [];
  if (signInForms(provider).some((form) => form.method === "api_key")) methods.push("api_key");
  return methods;
}

/** The form's label under its group heading, for a list that shows every form at one level. */
export function signInFormTitle(form: SignInForm): string {
  return form.group === undefined ? form.label : `${form.group} · ${form.label}`;
}

export interface SignInFormGroup {
  /** The heading in a form a client can key on: forms with the same heading share it. */
  id: string;
  label: string;
}

/** The group a form is listed under, or null for a form listed on its own. */
export function signInFormGroup(form: SignInForm): SignInFormGroup | null {
  if (form.group === undefined) return null;
  const id = form.group
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return { id, label: form.group };
}

/** The stored values a form starts from, limited to its declared fields that are not secret. */
export async function signInFormDefaults(
  form: SignInForm,
  source: "catalog" | "form" = "form",
): Promise<Record<string, string>> {
  const stored = await form.defaults?.(source);
  const values: Record<string, string> = {};
  for (const field of form.fields) {
    const value = stored?.[field.id];
    if (!field.secret && value !== undefined) values[field.id] = value;
  }
  return values;
}

/** A value the form refused, named by its field so a client can return the user to it. */
export class SignInFieldError extends Error {
  constructor(
    readonly fieldId: string,
    message: string,
  ) {
    super(message);
    this.name = "SignInFieldError";
  }
}

/**
 * The values a form stores, or the first field it refuses. Values are trimmed,
 * an empty value takes the field's default or is left out when optional, and
 * values for fields the form does not declare are ignored.
 */
export function signInFormValues(
  form: SignInForm,
  entered: Readonly<Record<string, string | undefined>>,
): Record<string, string> | SignInFieldError {
  const values: Record<string, string> = {};
  for (const field of form.fields) {
    const value = entered[field.id]?.trim() || field.default || "";
    if (!value) {
      if (field.optional) continue;
      return new SignInFieldError(field.id, `Enter the ${field.label}.`);
    }
    const refusal = field.validate?.(value);
    if (refusal) return new SignInFieldError(field.id, refusal);
    values[field.id] = value;
  }
  return values;
}

export async function submitSignInForm(
  form: SavedSignInForm,
  entered: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<void> {
  const values = signInFormValues(form, entered);
  if (values instanceof SignInFieldError) throw values;
  await form.save(values, signal);
}

/** A form whose accepted values start more work rather than ending the sign-in. */
export function isContinuingSignInForm(form: SignInForm): form is ContinuingSignInForm {
  return form.begin !== undefined;
}

export interface OAuthLoginOptions {
  begin: Extract<LoginFlow, { kind: "oauth_pkce" }>["begin"];
  finalizeLogin?: Extract<LoginFlow, { kind: "oauth_pkce" }>["finalizeLogin"] | undefined;
  onValidation: ValidationHandler;
  onFinalizing?: () => void;
  signal?: AbortSignal;
}

export async function beginOAuthLogin(
  options: OAuthLoginOptions,
): Promise<OAuthHandle & { result: Promise<FinalizeLoginResult> }> {
  const controller = new AbortController();
  const abort = (): void => controller.abort(options.signal?.reason);
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", abort, { once: true });
  let flow: OAuthHandle | undefined;
  const cancel = (): void => controller.abort();
  const timer = setTimeout(
    () => controller.abort(new DOMException("Sign-in expired.", "TimeoutError")),
    LOGIN_TIMEOUT_MS,
  );
  const dispose = (): void => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", cancelHandle);
  };
  const cancelHandle = (): void => flow?.cancel?.();
  controller.signal.addEventListener("abort", cancelHandle, { once: true });
  try {
    flow = await options.begin(controller.signal);
    if (controller.signal.aborted) {
      flow.cancel?.();
      void flow.result.catch(() => {});
      controller.signal.throwIfAborted();
    }
    const result = flow.result
      .then(async (): Promise<FinalizeLoginResult> => {
        controller.signal.throwIfAborted();
        if (!options.finalizeLogin) return "ok";
        options.onFinalizing?.();
        const outcome = await options.finalizeLogin({
          onValidation: options.onValidation,
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        return outcome;
      })
      .finally(dispose);
    return { ...flow, result, cancel };
  } catch (error) {
    dispose();
    throw error;
  }
}
