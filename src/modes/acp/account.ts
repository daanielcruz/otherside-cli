import type { z } from "zod";
import {
  beginOAuthLogin,
  extraSignInSupport,
  isContinuingSignInForm,
  SignInFieldError,
  signInForms,
  signInFormValues,
  signInMethods,
  signInOverride,
  storedSignIns,
  submitSignInForm,
} from "@/engine/accounts/login.ts";
import { extraSignInSessionCounts } from "@/engine/accounts/session-sign-in.ts";
import {
  type ContinuingSignInForm,
  type ExtraSignInFlow,
  type ExtraSignInTarget,
  LOGIN_TIMEOUT_MS,
  runLogout,
  type SavedSignInForm,
  type SignInChoice,
  type SignInForm,
  type SignInHandle,
  type ValidationIntent,
} from "@/engine/contract/login.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import {
  credentialSlugFor,
  hasConfiguredProviderCredential,
  hasStoredSignIn,
  loadAll,
} from "@/kernel/storage/credentials.ts";
import {
  ExtraSignInRefusal,
  normalizeExtraSignInLabel,
  readExtraSignIn,
  removeExtraSignIn,
  setExtraSignInLabel,
} from "@/kernel/storage/extra-sign-ins.ts";
import { invalidParams, ProtocolError, parseParams } from "./protocol/errors.ts";
import {
  signInFlowParams,
  signInParams,
  signInSubmitParams,
  signInUpdateParams,
  signInUseParams,
  signOutParams,
} from "./protocol/schema.ts";
import type { ProtocolClient, ProtocolReply } from "./protocol/types.ts";

const STATUS_MESSAGES = {
  succeeded: "Sign-in completed.",
  failed: "Sign-in failed. Try again.",
  expired: "Sign-in expired. Start a new sign-in.",
  cancelled: "Sign-in cancelled.",
};
type SignInStatus = keyof typeof STATUS_MESSAGES;

interface PendingSignIn {
  id: string;
  provider: ProviderId;
  method: string;
  /** The form this sign-in completes with; absent for OAuth. */
  form?: SignInForm;
  /** Set when the result goes to an extra sign-in instead of the standard one. */
  extra?: ExtraSignInFlow;
  controller: AbortController;
  handle?: SignInHandle | undefined;
  attempt?: AbortController | undefined;
  operation: Promise<unknown>;
  settled: boolean;
  submitted: boolean;
  validation?: ((intent: ValidationIntent) => void) | undefined;
  /** A choice the sign-in is waiting for: the options offered and how to answer. */
  selection?:
    | { choices: readonly SignInChoice[]; answer: (choice: SignInChoice) => void }
    | undefined;
  timer: ReturnType<typeof setTimeout>;
}

/** The legacy top-level keys are the fields of the same id; naming one value twice is an error. */
function formEntries(input: z.infer<typeof signInSubmitParams>): Record<string, string> {
  const entered: Record<string, string> = { ...input.fields };
  for (const [id, value] of [
    ["apiKey", input.apiKey],
    ["workspaceId", input.workspaceId],
  ] as const) {
    if (value === undefined) continue;
    if (id in entered)
      invalidParams(`Send ${id} once, either as a field or on its own.`, { field: id });
    entered[id] = value;
  }
  return entered;
}

function formRequirement(form: SavedSignInForm | ContinuingSignInForm): string {
  const required = form.fields.filter((field) => !field.optional && !field.default);
  return `This sign-in requires ${required.map((field) => field.label).join(", ")}.`;
}

const LABEL_REFUSAL = "A label has 1 to 40 characters and no line break.";
const EXTRA_REASONS = new Set(["already_stored", "other_account"]);

/** The sentence a client shows where it would offer to add an extra sign-in of a provider that takes none. */
export function extraSignInAddRefusal(provider: ProviderId): string {
  return `Extra sign-ins of ${providerDisplayName(provider)} are not available yet.`;
}

function labelRefusal(): never {
  return invalidParams(LABEL_REFUSAL, { reason: "label", field: "label" });
}

function notStoredRefusal(): never {
  return invalidParams("That sign-in is no longer stored.", { reason: "not_stored" });
}

/** Opens the sign-in whose result goes to an extra sign-in, or refuses it in the contract's words. */
function openExtraSignIn(
  provider: ProviderId,
  method: string,
  extra: "add" | { renew: string },
  label: string | undefined,
): ExtraSignInFlow {
  const support = extraSignInSupport(provider);
  if (!support) invalidParams(extraSignInAddRefusal(provider), { reason: "cannot_add" });
  let target: ExtraSignInTarget;
  if (extra === "add") {
    const normalized = label === undefined ? undefined : normalizeExtraSignInLabel(label);
    if (normalized === null) labelRefusal();
    if (!support.addMethods.includes(method))
      invalidParams("This provider does not support that sign-in method.");
    target = { kind: "add", ...(normalized !== undefined ? { label: normalized } : {}) };
  } else {
    if (label !== undefined) labelRefusal();
    target = { kind: "renew", id: extra.renew };
  }
  try {
    return support.open(target);
  } catch (error) {
    if (error instanceof ExtraSignInRefusal && error.reason === "not_stored") notStoredRefusal();
    throw error;
  }
}

function accountParams<T>(schema: z.ZodType<T>, params: unknown): T {
  try {
    return parseParams(schema, params);
  } catch {
    return invalidParams("Invalid account parameters.");
  }
}

export class AcpAccounts {
  private pending: PendingSignIn | null = null;
  private stopping = false;

  constructor(private readonly client: ProtocolClient) {}

  async start(params: unknown, signal?: AbortSignal): Promise<ProtocolReply> {
    if (this.pending)
      throw new ProtocolError(-32600, "A sign-in is pending. Cancel it before starting another.");
    const { provider, method, extra: destination, label } = accountParams(signInParams, params);
    const extra =
      destination === undefined ? undefined : openExtraSignIn(provider, method, destination, label);
    if (extra === undefined && label !== undefined) labelRefusal();
    const form = (extra?.forms ?? signInForms(provider)).find(
      (candidate) => candidate.method === method,
    );
    const browser = extra
      ? extra.begin !== undefined
      : method === "oauth" && signInMethods(provider).includes("oauth");
    if (!form && !(method === "oauth" && browser))
      invalidParams("This provider does not support that sign-in method.");
    const override = extra ? null : signInOverride(provider);
    if (override && !override.methods.includes(method))
      invalidParams(override.message, { reason: "overridden" });
    const controller = new AbortController();
    const pending: PendingSignIn = {
      id: uuidv4(),
      provider,
      method,
      ...(form ? { form } : {}),
      ...(extra ? { extra } : {}),
      controller,
      operation: Promise.resolve(),
      settled: false,
      submitted: false,
      timer: setTimeout(() => {
        controller.abort(new DOMException("Sign-in expired.", "TimeoutError"));
        void this.finish(pending, "expired");
      }, LOGIN_TIMEOUT_MS),
    };
    this.pending = pending;
    if (form) return { result: { flowId: pending.id, method } };
    const flow = getProviderConfig(provider)?.beginLogin;
    if (flow?.kind !== "oauth_pkce") throw new ProtocolError(-32603, "Sign-in is unavailable.");
    const begin = extra?.begin ?? flow.begin;
    const abort = (): void => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    let failure: unknown;
    try {
      const beginning = beginOAuthLogin({
        begin,
        finalizeLogin: extra ? undefined : flow.finalizeLogin,
        signal: controller.signal,
        onValidation: (url) =>
          new Promise<ValidationIntent>((resolve) => {
            const cancelled = (): void => resolve("cancel");
            pending.validation = (intent) => {
              controller.signal.removeEventListener("abort", cancelled);
              pending.validation = undefined;
              resolve(intent);
            };
            if (controller.signal.aborted) return cancelled();
            controller.signal.addEventListener("abort", cancelled, { once: true });
            void this.client
              .notify("_otherside/sign_in_changed", {
                flowId: pending.id,
                status: "verification_required",
                message: "Verify your account, then confirm to continue.",
                url,
              })
              .catch(() => controller.abort());
          }),
      });
      pending.operation = beginning;
      const handle = await beginning;
      pending.handle = handle;
      pending.operation = handle.result.then(
        (outcome) =>
          outcome === "change_auth" ? new Error("Another authorization is required.") : null,
        (error: unknown) => (error instanceof Error ? error : new Error("Sign-in failed.")),
      );
    } catch (error) {
      failure = error instanceof Error ? error : new Error("Sign-in failed.");
      pending.operation = Promise.resolve(failure);
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    const handle = pending.handle;
    return {
      result: {
        flowId: pending.id,
        method,
        ...(handle && { url: handle.url, supportsPaste: !!handle.submitCode }),
        ...(handle?.userCode && { userCode: handle.userCode }),
        ...(handle?.verificationUrl && { verificationUrl: handle.verificationUrl }),
      },
      afterResponse: () => {
        void pending.operation.then((error) =>
          this.finish(pending, this.outcome(pending, failure ?? error), failure ?? error),
        );
      },
    };
  }

  private outcome(pending: PendingSignIn, error: unknown): SignInStatus {
    const reason: unknown = pending.controller.signal.reason;
    if (
      (error instanceof Error && error.name.includes("Timeout")) ||
      (reason instanceof Error && reason.name === "TimeoutError")
    )
      return "expired";
    if (
      pending.controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError")
    )
      return "cancelled";
    return error ? "failed" : "succeeded";
  }

  private async finish(
    pending: PendingSignIn,
    status: SignInStatus,
    error?: unknown,
  ): Promise<void> {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    if (this.pending === pending) this.pending = null;
    const stored = status === "succeeded" ? pending.extra?.stored() : null;
    const refused =
      status === "failed" &&
      pending.extra !== undefined &&
      error instanceof ExtraSignInRefusal &&
      EXTRA_REASONS.has(error.reason)
        ? error
        : null;
    if (!this.stopping)
      await this.client
        .notify("_otherside/sign_in_changed", {
          flowId: pending.id,
          status,
          message: refused?.message ?? STATUS_MESSAGES[status],
          ...(stored ? { extra: stored } : {}),
          ...(refused ? { reason: refused.reason } : {}),
        })
        .catch(() => this.close());
  }

  private find(flowId: string): PendingSignIn {
    if (!this.pending || this.pending.id !== flowId)
      invalidParams("Unknown or finished sign-in flow.");
    return this.pending;
  }

  async submit(params: unknown): Promise<ProtocolReply> {
    const input = accountParams(signInSubmitParams, params);
    const pending = this.find(input.flowId);
    if (
      input.verified &&
      pending.validation &&
      !input.input &&
      !input.apiKey &&
      !input.workspaceId &&
      !input.fields
    ) {
      pending.validation("verify");
      return { result: {} };
    }
    if (pending.selection) return this.answerSelection(pending, input);
    if (pending.submitted) invalidParams("Sign-in input was already submitted.");
    const form = pending.form;
    if (!form) {
      if (
        !input.input ||
        input.apiKey !== undefined ||
        input.workspaceId !== undefined ||
        input.fields !== undefined ||
        input.verified ||
        !pending.handle?.submitCode
      )
        invalidParams("This sign-in requires a redirect URL or code.");
      pending.submitted = true;
      pending.handle.submitCode(input.input);
      return { result: {} };
    }
    if (input.input !== undefined || input.verified) invalidParams(formRequirement(form));
    const entered = formEntries(input);
    const missingField = form.fields.find(
      (field) => !field.optional && !field.default && !entered[field.id]?.trim(),
    );
    if (missingField) invalidParams(formRequirement(form), { field: missingField.id });
    if (isContinuingSignInForm(form)) return this.beginForm(pending, form, entered);
    // A client that fills the form by field gets the refusal while it can still correct the value.
    if (input.fields !== undefined) {
      const values = signInFormValues(form, entered);
      if (values instanceof SignInFieldError)
        invalidParams(values.message, { field: values.fieldId });
    }
    pending.submitted = true;
    pending.operation = Promise.resolve().then(() =>
      submitSignInForm(form, entered, pending.controller.signal),
    );
    const error = await pending.operation.then(
      () => null,
      (error: unknown) => error,
    );
    return {
      result: {},
      afterResponse: () => {
        void this.finish(pending, this.outcome(pending, error), error);
      },
    };
  }

  private async beginForm(
    pending: PendingSignIn,
    form: ContinuingSignInForm,
    entered: Readonly<Record<string, string>>,
  ): Promise<ProtocolReply> {
    const values = signInFormValues(form, entered);
    if (values instanceof SignInFieldError)
      invalidParams(values.message, { field: values.fieldId });
    const attempt = new AbortController();
    pending.attempt = attempt;
    const signal = AbortSignal.any([pending.controller.signal, attempt.signal]);
    const ready = Promise.withResolvers<void>();
    pending.submitted = true;
    const beginning = Promise.resolve().then(() =>
      form.begin(values, {
        signal,
        onSelection: (prompt, choices, selectionSignal) =>
          this.askSelection(pending, prompt, choices, selectionSignal, ready.promise),
      }),
    );
    pending.operation = beginning.catch(() => {});
    try {
      const handle = await beginning;
      if (signal.aborted) {
        handle.cancel?.();
        void handle.result.catch(() => {});
        signal.throwIfAborted();
      }
      pending.handle = handle;
      pending.operation = handle.result.then(
        () => null,
        (error: unknown) => (error instanceof Error ? error : new Error("Sign-in failed.")),
      );
    } catch (error) {
      if (error instanceof SignInFieldError && !signal.aborted) {
        this.resetForm(pending);
        invalidParams(error.message, { field: error.fieldId });
      }
      pending.operation = Promise.resolve(
        error instanceof Error ? error : new Error("Sign-in failed."),
      );
    }
    const operation = pending.operation;
    const handle = pending.handle;
    return {
      result: {
        ...(handle?.url && { url: handle.url }),
        ...(handle?.userCode && { userCode: handle.userCode }),
        ...(handle?.verificationUrl && { verificationUrl: handle.verificationUrl }),
      },
      afterResponse: () => {
        ready.resolve();
        void operation.then((error) => {
          if (pending.attempt === attempt)
            return this.finish(pending, this.outcome(pending, error), error);
        });
      },
    };
  }

  private resetForm(pending: PendingSignIn): void {
    pending.attempt?.abort();
    pending.handle?.cancel?.();
    pending.attempt = undefined;
    pending.handle = undefined;
    pending.selection = undefined;
    pending.submitted = false;
  }

  private askSelection(
    pending: PendingSignIn,
    prompt: string,
    choices: readonly SignInChoice[],
    signal: AbortSignal,
    ready: Promise<void>,
  ): Promise<SignInChoice> {
    signal.throwIfAborted();
    return new Promise<SignInChoice>((resolve, reject) => {
      const abort = (): void => {
        pending.selection = undefined;
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      pending.selection = {
        choices,
        answer: (choice) => {
          signal.removeEventListener("abort", abort);
          pending.selection = undefined;
          resolve(choice);
        },
      };
      void ready
        .then(() => {
          if (signal.aborted || pending.settled) return;
          return this.client.notify("_otherside/sign_in_changed", {
            flowId: pending.id,
            status: "selection_required",
            message: prompt,
            options: choices.map((choice) => ({
              label: choice.label,
              ...(choice.description !== undefined ? { description: choice.description } : {}),
              fields: choice.fields,
            })),
          });
        })
        .catch(() => pending.controller.abort());
    });
  }

  /** The answer names one offered choice by all of its fields; anything else is refused. */
  private answerSelection(
    pending: PendingSignIn,
    input: z.infer<typeof signInSubmitParams>,
  ): ProtocolReply {
    const selection = pending.selection;
    const fields = input.fields;
    if (!selection || !fields || input.apiKey || input.workspaceId || input.input || input.verified)
      invalidParams("Answer the pending choice with the fields of one option.");
    const choice = selection.choices.find(
      (candidate) =>
        Object.keys(candidate.fields).length === Object.keys(fields).length &&
        Object.entries(candidate.fields).every(([id, value]) => fields[id] === value),
    );
    if (!choice) invalidParams("That is not one of the offered options.");
    try {
      choice.validate?.();
    } catch (error) {
      if (!(error instanceof SignInFieldError)) throw error;
      this.resetForm(pending);
      invalidParams(error.message, { field: error.fieldId });
    }
    selection.answer(choice);
    return { result: {} };
  }

  async cancel(params: unknown): Promise<ProtocolReply> {
    const { flowId } = accountParams(signInFlowParams, params);
    const pending = this.find(flowId);
    pending.controller.abort();
    pending.validation?.("cancel");
    pending.handle?.cancel?.();
    await pending.operation.catch(() => {});
    await this.finish(pending, "cancelled");
    return { result: {} };
  }

  async signOut(params: unknown): Promise<ProtocolReply> {
    const { provider, id } = accountParams(signOutParams, params);
    if (this.pending?.provider === provider)
      throw new ProtocolError(-32600, "Cancel this provider's pending sign-in before signing out.");
    if (id !== undefined) return this.removeExtra(provider, id);
    const slug = credentialSlugFor(provider);
    const stored = await loadAll();
    if (!hasStoredSignIn(stored, slug)) {
      if (hasConfiguredProviderCredential(stored, provider))
        invalidParams(
          "No stored credentials to remove; this provider uses environment configuration.",
        );
      invalidParams("No stored credentials to remove.");
    }
    await runLogout(provider).catch(() => {
      throw new ProtocolError(-32603, "Sign-out failed.");
    });
    return { result: {} };
  }

  /** Removes an extra sign-in and says how many open sessions on this machine used it. */
  private async removeExtra(provider: ProviderId, id: string): Promise<ProtocolReply> {
    if (!extraSignInSupport(provider) || !readExtraSignIn(await loadAll(), provider, id))
      notStoredRefusal();
    const sessions = extraSignInSessionCounts(provider).get(id) ?? 0;
    await removeExtraSignIn(provider, id).catch((error: unknown) => {
      if (error instanceof ExtraSignInRefusal && error.reason === "not_stored") notStoredRefusal();
      throw new ProtocolError(-32603, "Removing the sign-in failed.");
    });
    return { result: { sessions } };
  }

  /** Names an extra sign-in, or returns it to the agent's default name with `label: null`. */
  async update(params: unknown): Promise<ProtocolReply> {
    const { provider, id, label } = accountParams(signInUpdateParams, params);
    if (!extraSignInSupport(provider) || !readExtraSignIn(await loadAll(), provider, id))
      notStoredRefusal();
    const normalized = label === null ? null : normalizeExtraSignInLabel(label);
    if (label !== null && normalized === null) labelRefusal();
    await setExtraSignInLabel(provider, id, normalized).catch((error: unknown) => {
      if (error instanceof ExtraSignInRefusal && error.reason === "not_stored") notStoredRefusal();
      throw new ProtocolError(-32603, "Renaming the sign-in failed.");
    });
    return { result: {} };
  }

  /** Puts a stored sign-in back in use: only the selection is written, and nothing is requested. */
  async use(params: unknown): Promise<ProtocolReply> {
    const { provider, id } = accountParams(signInUseParams, params);
    if (this.pending?.provider === provider)
      throw new ProtocolError(-32600, "Cancel this provider's pending sign-in before switching.");
    const signIn = storedSignIns(provider).find((candidate) => candidate.id === id);
    if (!signIn) invalidParams("That sign-in is no longer stored.", { reason: "not_stored" });
    if (signIn.inUse) return { result: {} };
    const override = signInOverride(provider);
    if (override) invalidParams(override.message, { reason: "overridden" });
    await signIn.use().catch(() => {
      throw new ProtocolError(-32603, "Switching sign-ins failed.");
    });
    return { result: {} };
  }

  async close(): Promise<void> {
    this.stopping = true;
    const pending = this.pending;
    if (!pending) return;
    pending.controller.abort();
    pending.validation?.("cancel");
    pending.handle?.cancel?.();
    await pending.operation.catch(() => {});
    await this.finish(pending, "cancelled");
  }
}
