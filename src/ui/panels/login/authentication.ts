import {
  extraSignInSupport,
  isContinuingSignInForm,
  SignInFieldError,
  signInFormDefaults,
  signInFormValues,
} from "@/engine/accounts/login.ts";
import { extraSignInSessionCounts } from "@/engine/accounts/session-sign-in.ts";
import type {
  ContinuingSignInForm,
  LoginFlow,
  SignInChoice,
  SignInForm,
  StoredSignIn,
  ValidationIntent,
} from "@/engine/contract/login.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { removeExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { OpenAiCustomActions } from "@/ui/panels/login/actions.ts";
import {
  type AccountsPhase,
  accountsPhase,
  activateProviderAfterLogin,
  cancelLoginFlow,
  EXTRA_ACTIONS,
  type ExtraPhase,
  formPhase,
  type LoginFlowRef,
  type LoginMenu,
  loginSelectionHandler,
  type MethodChoice,
  type MethodPhase,
  methodChoices,
  methodPhase,
  type OAuthPkceOptions,
  type OAuthStatus,
  type Phase,
  type ProviderRow,
  startOAuthPkce,
  startOAuthRedirect,
} from "@/ui/panels/login/flow.ts";

export interface LoginAuthenticationDeps {
  actions: OpenAiCustomActions;
  broker: Broker | undefined;
  getConfig: () => UserConfig | undefined;
  setConfig: (config: UserConfig) => void;
  isCancelled: () => boolean;
  currentPhase: () => Phase;
  setPhase: (phase: Phase) => void;
  close: () => void;
  tryClose: () => void;
  flowRef: LoginFlowRef;
  validationResolveRef: { current: ((intent: ValidationIntent) => void) | null };
  selectionResolveRef: { current: ((choice: SignInChoice) => void) | null };
  applyText: (field: "oauth-paste" | "form-field", key: KeyEventData) => void;
}

export function startLoginFlow(row: ProviderRow, deps: LoginAuthenticationDeps): void {
  const flow = getProviderConfig(row.id)?.beginLogin;
  if (!flow) return;
  if (flow.kind === "form" || flow.kind === "oauth_pkce") {
    const accounts = flow.extraSignIns && accountsPhase(row, flow.extraSignIns);
    if (accounts) {
      deps.setPhase(accounts);
      return;
    }
    const methods = providerMethods(row, flow);
    const [only] = methods.forms;
    if (flow.kind === "form" && methods.forms.length === 1 && only) openForm(row, only, deps);
    else if (flow.kind === "oauth_pkce" && !methods.forms.length && !methods.stored.length)
      startProviderOAuth(row, deps);
    else deps.setPhase(methods);
    return;
  }
  if (flow.kind === "openai_custom") {
    deps.actions.beginOpenAiCustomConfig();
    return;
  }
  startOAuthRedirect(row, flow.login, deps.setPhase, deps.broker, deps.getConfig(), deps.setConfig);
}

function providerMethods(
  row: ProviderRow,
  flow: Extract<LoginFlow, { kind: "form" | "oauth_pkce" }>,
): MethodPhase {
  const stored = flow.kind === "oauth_pkce" ? flow.storedSignIns?.() : undefined;
  return methodPhase(row, flow.forms ?? [], stored ?? []);
}

/** Opens a form, then fills its empty fields with the values the provider has stored. */
function openForm(
  row: ProviderRow,
  form: SignInForm,
  deps: LoginAuthenticationDeps,
  origin: { parent?: LoginMenu; extra?: true } = {},
): void {
  deps.setPhase({ ...formPhase(row, form), ...origin });
  if (!form.defaults) return;
  void signInFormDefaults(form)
    .then((stored) => {
      const phase = deps.currentPhase();
      if (phase.kind !== "form" || phase.form !== form) return;
      deps.setPhase({ ...phase, values: { ...stored, ...phase.values } });
    })
    // Without its stored values the form still opens empty and accepts typed ones.
    .catch(() => {});
}

function loginProgress(deps: LoginAuthenticationDeps, parent?: LoginMenu) {
  return (phase: Phase): void => {
    if (phase.kind === "oauth" || phase.kind === "select") deps.setPhase({ ...phase, parent });
    else deps.setPhase(phase);
  };
}

function startProviderOAuth(
  row: ProviderRow,
  deps: LoginAuthenticationDeps,
  parent?: MethodPhase,
): void {
  const flow = getProviderConfig(row.id)?.beginLogin;
  if (flow?.kind !== "oauth_pkce") return;
  const extraBegin = parent?.extraBegin;
  startOAuthPkce({
    provider: row,
    begin: extraBegin ?? flow.begin,
    finalizeLogin: extraBegin ? undefined : flow.finalizeLogin,
    extra: !!extraBegin,
    setPhase: loginProgress(deps, parent),
    flowRef: deps.flowRef,
    validationResolveRef: deps.validationResolveRef,
    broker: deps.broker,
    config: deps.getConfig(),
    onConfigChange: deps.setConfig,
  });
}

export function handleLoginMenuKey(
  phase: LoginMenu,
  key: KeyEventData,
  deps: LoginAuthenticationDeps,
): void {
  if (key.name === "left" || key.name === "escape") {
    if (phase.kind === "extra" && phase.removing) {
      const { removing: _removing, ...detail } = phase;
      deps.setPhase(detail);
      return;
    }
    const parent = phase.kind === "accounts" ? undefined : phase.parent;
    deps.setPhase(parent ?? { kind: "list" });
    return;
  }
  if (phase.kind === "extra" && phase.removing) {
    if (key.name === "return") confirmRemoval(phase, deps);
    return;
  }
  if (phase.kind === "method") {
    const choices = methodChoices(phase);
    const cursor = menuSelection(phase, key, choices.length, deps);
    const choice = choices[cursor];
    if (choice) chooseMethod({ ...phase, cursor }, choice, deps);
    return;
  }
  if (phase.kind === "accounts") {
    const cursor = menuSelection(phase, key, phase.choices.length, deps);
    if (cursor >= 0) chooseAccount({ ...phase, cursor }, deps);
    return;
  }
  const cursor = menuSelection(phase, key, EXTRA_ACTIONS.length, deps);
  const action = EXTRA_ACTIONS[cursor];
  if (action?.kind === "renew") openExtraSignIn({ ...phase, cursor }, deps);
  if (action?.kind === "remove") {
    const sessions = extraSignInSessionCounts(phase.provider.id).get(phase.entry.id) ?? 0;
    deps.setPhase({ ...phase, cursor, removing: { sessions } });
  }
}

function menuSelection(
  phase: LoginMenu,
  key: KeyEventData,
  count: number,
  deps: LoginAuthenticationDeps,
): number {
  if (!count) return -1;
  if (key.name === "return") return phase.cursor;
  if (key.name === "up" || key.name === "down") {
    const step = key.name === "up" ? -1 : 1;
    deps.setPhase({ ...phase, cursor: (phase.cursor + step + count) % count });
    return -1;
  }
  const shortcut = Number(key.sequence);
  return Number.isInteger(shortcut) && shortcut >= 1 && shortcut <= count ? shortcut - 1 : -1;
}

function chooseAccount(parent: AccountsPhase, deps: LoginAuthenticationDeps): void {
  const { provider, choices, cursor } = parent;
  const choice = choices[cursor];
  if (!choice) return;
  if (choice.kind === "extra") {
    deps.setPhase({ kind: "extra", provider, entry: choice.entry, parent, cursor: 0 });
    return;
  }
  if (choice.kind === "addExtra") {
    openExtraSignIn(parent, deps);
    return;
  }
  const flow = getProviderConfig(provider.id)?.beginLogin;
  if (flow?.kind === "form" || flow?.kind === "oauth_pkce")
    deps.setPhase({ ...providerMethods(provider, flow), parent });
}

function chooseMethod(
  phase: MethodPhase,
  choice: MethodChoice,
  deps: LoginAuthenticationDeps,
): void {
  if (choice.kind === "oauth") startProviderOAuth(phase.provider, deps, phase);
  else if (choice.kind === "form")
    openForm(phase.provider, choice.form, deps, {
      parent: phase,
      ...(phase.extraBegin !== undefined ? { extra: true } : {}),
    });
  else if (choice.kind === "group") openGroup(phase, choice, deps);
  else if (!choice.signIn.inUse) useStoredSignIn(phase, choice.signIn, deps);
}

function openExtraSignIn(parent: AccountsPhase | ExtraPhase, deps: LoginAuthenticationDeps): void {
  const { provider } = parent;
  const support = extraSignInSupport(provider.id);
  if (!support) return;
  let flow: ReturnType<typeof support.open>;
  try {
    flow = support.open(
      parent.kind === "extra" ? { kind: "renew", id: parent.entry.id } : { kind: "add" },
    );
  } catch (error) {
    deps.setPhase(signInResult(parent, "fail", error));
    return;
  }
  const [only] = flow.forms;
  if (flow.forms.length === 1 && only && !flow.begin) {
    openForm(provider, only, deps, { parent, extra: true });
    return;
  }
  deps.setPhase({
    ...methodPhase(provider, flow.forms, []),
    parent,
    extraBegin: flow.begin ?? null,
  });
}

function signInResult(parent: LoginMenu, status: OAuthStatus, message: unknown): Phase {
  return {
    kind: "oauth",
    provider: parent.provider,
    parent,
    url: "",
    pasted: "",
    status,
    message: message instanceof Error ? message.message : String(message),
    supportsPaste: false,
  };
}

function confirmRemoval(phase: ExtraPhase, deps: LoginAuthenticationDeps): void {
  const { id, label } = phase.entry;
  void removeExtraSignIn(phase.provider.id, id).then(
    () => deps.setPhase(signInResult(phase, "ok", `Removed ${label}.`)),
    (error: unknown) => deps.setPhase(signInResult(phase, "fail", error)),
  );
}

/** A group of one form opens that form; a larger group opens its own list. */
function openGroup(
  phase: MethodPhase,
  group: Extract<MethodChoice, { kind: "group" }>,
  deps: LoginAuthenticationDeps,
): void {
  const [only] = group.forms;
  if (group.forms.length === 1 && only) {
    chooseMethod(phase, { kind: "form", form: only }, deps);
    return;
  }
  deps.setPhase({
    ...phase,
    forms: group.forms,
    stored: [],
    cursor: 0,
    group: group.label,
    parent: phase,
  });
}

/** Puts a stored sign-in back in use and ends where a completed sign-in ends. */
function useStoredSignIn(
  parent: MethodPhase,
  signIn: StoredSignIn,
  deps: LoginAuthenticationDeps,
): void {
  const { provider } = parent;
  cancelLoginFlow(deps.flowRef);
  const generation = deps.flowRef.generation;
  const isCurrent = (): boolean => deps.flowRef.generation === generation && !deps.isCancelled();
  const show = (status: OAuthStatus, message: string): void =>
    deps.setPhase(signInResult(parent, status, message));
  show("running", `switching to ${signIn.label}…`);
  signIn
    .use()
    .then(async () => {
      if (!isCurrent()) return;
      const notice = await applySignInRoute(provider.id, deps);
      if (isCurrent()) show("ok", notice ?? `Now using ${signIn.label}.`);
    })
    .catch((error: unknown) => {
      if (isCurrent()) show("fail", error instanceof Error ? error.message : String(error));
    });
}

export function handleLoginVerificationKey(
  phase: Phase,
  key: KeyEventData,
  deps: LoginAuthenticationDeps,
): void {
  if (phase.kind !== "verify") return;
  if (key.name === "return") {
    deps.setPhase({ ...phase, status: "checking", message: "checking…" });
    deps.validationResolveRef.current?.("verify");
    return;
  }
  if (key.sequence === "a" || key.sequence === "A") {
    deps.validationResolveRef.current?.("change_auth");
    return;
  }
  if (key.name === "left" || key.name === "escape") {
    deps.validationResolveRef.current?.("cancel");
  }
}

export function handleLoginOAuthKey(
  phase: Phase,
  key: KeyEventData,
  deps: LoginAuthenticationDeps,
): void {
  if (phase.kind !== "oauth") return;
  if (phase.status === "ok") {
    if (key.name === "return" || key.name === "left" || key.name === "escape") {
      cancelLoginFlow(deps.flowRef);
      deps.close();
    }
    return;
  }
  if (key.name === "left" || key.name === "escape") {
    cancelLoginFlow(deps.flowRef);
    if (phase.parent) deps.setPhase(phase.parent);
    else if (phase.status === "running") deps.setPhase({ kind: "list" });
    else deps.tryClose();
    return;
  }
  if (phase.status !== "running") return;
  if (key.name === "return") {
    const trimmed = phase.pasted.trim();
    if (trimmed.length === 0 || !phase.supportsPaste) return;
    deps.setPhase({
      ...phase,
      pasted: "",
      message: `verifying code for ${phase.provider.label}…`,
      supportsPaste: false,
    });
    deps.flowRef.current?.submitCode?.(trimmed);
    return;
  }
  if (!phase.supportsPaste) return;
  deps.applyText("oauth-paste", key);
}

/**
 * Points the session at a provider that just became usable and records it as
 * the default for the next session. Sign-in itself is the caller's concern:
 * this never writes credentials.
 */
async function applySignInRoute(
  provider: ProviderId,
  deps: LoginAuthenticationDeps,
): Promise<string | undefined> {
  return activateProviderAfterLogin(provider, deps.broker, deps.getConfig(), deps.setConfig);
}

export function handleLoginFormKey(
  phase: Phase,
  key: KeyEventData,
  deps: LoginAuthenticationDeps,
): void {
  if (phase.kind !== "form") return;
  if (phase.status === "ok") {
    if (key.name === "return" || key.name === "left" || key.name === "escape") deps.close();
    return;
  }
  if (phase.status === "saving") return;
  if (key.name === "left" || key.name === "escape") {
    deps.setPhase(phase.parent ?? { kind: "list" });
    return;
  }
  const fields = phase.form.fields;
  if (key.name === "tab" || key.name === "up" || key.name === "down") {
    if (fields.length < 2) return;
    const step = key.name === "up" || (key.name === "tab" && key.shift) ? -1 : 1;
    deps.setPhase({ ...phase, field: (phase.field + step + fields.length) % fields.length });
    return;
  }
  const focused = fields[phase.field];
  if (key.name === "return" && !key.isPasted) {
    if (phase.status === "fail") return;
    if (!focused?.optional && !phase.values[focused?.id ?? ""]?.trim() && !focused?.default) return;
    if (phase.field < fields.length - 1) {
      deps.setPhase({ ...phase, field: phase.field + 1 });
      return;
    }
    saveForm(phase, deps);
    return;
  }
  if (focused && !focused.secret && key.isPasted && /[\r\n]/.test(key.sequence ?? "")) {
    deps.setPhase({
      ...phase,
      status: "fail",
      message: `${focused.label} must not contain line breaks.`,
    });
    return;
  }
  deps.applyText("form-field", key);
}

function saveForm(phase: Extract<Phase, { kind: "form" }>, deps: LoginAuthenticationDeps): void {
  const provider = phase.provider.id;
  const values = signInFormValues(phase.form, phase.values);
  if (values instanceof SignInFieldError) {
    deps.setPhase(refusedPhase(phase, values));
    return;
  }
  const form = phase.form;
  if (isContinuingSignInForm(form)) {
    startContinuingForm(phase, form, values, deps);
    return;
  }
  deps.setPhase({ ...phase, status: "saving", message: "" });
  void form
    .save(values)
    .then(async () => {
      if (deps.isCancelled()) return;
      // An extra sign-in never changes the running session.
      const notice = phase.extra
        ? `Signed in to an extra ${providerDisplayName(phase.provider.id)} sign-in.`
        : await applySignInRoute(provider, deps);
      if (deps.isCancelled()) return;
      if (notice) {
        deps.setPhase({ ...phase, status: "ok", message: notice });
        return;
      }
      deps.close();
    })
    .catch((err: unknown) => {
      if (deps.isCancelled()) return;
      deps.setPhase({
        ...phase,
        status: "fail",
        message: err instanceof Error ? err.message : String(err),
      });
    });
}

/** Runs accepted form values through the sign-in lifecycle with optional browser approval or choices. */
function startContinuingForm(
  phase: Extract<Phase, { kind: "form" }>,
  form: ContinuingSignInForm,
  values: Readonly<Record<string, string>>,
  deps: LoginAuthenticationDeps,
): void {
  const options: OAuthPkceOptions = {
    provider: phase.provider,
    extra: !!phase.extra,
    begin: async (signal) => {
      const handle = await form.begin(values, {
        signal: signal ?? new AbortController().signal,
        onSelection: (prompt, choices, selectionSignal) =>
          loginSelectionHandler(options)(prompt, choices, selectionSignal),
      });
      return { ...handle, url: handle.url ?? "" };
    },
    setPhase: loginProgress(deps, phase.parent),
    flowRef: deps.flowRef,
    validationResolveRef: deps.validationResolveRef,
    selectionResolveRef: deps.selectionResolveRef,
    acceptsPastedCode: false,
    broker: deps.broker,
    config: deps.getConfig(),
    onConfigChange: deps.setConfig,
  };
  startOAuthPkce(options);
}

export function handleLoginSelectKey(
  phase: Phase,
  key: KeyEventData,
  deps: LoginAuthenticationDeps,
): void {
  if (phase.kind !== "select") return;
  if (key.name === "left" || key.name === "escape") {
    cancelLoginFlow(deps.flowRef);
    deps.setPhase(phase.parent ?? { kind: "list" });
    return;
  }
  if (key.name === "up" || key.name === "down") {
    const step = key.name === "up" ? -1 : 1;
    const cursor = (phase.cursor + step + phase.choices.length) % phase.choices.length;
    deps.setPhase({ ...phase, cursor });
    return;
  }
  const choice = phase.choices[phase.cursor];
  if (key.name === "return" && choice) deps.selectionResolveRef.current?.(choice);
}

function refusedPhase(
  phase: Extract<Phase, { kind: "form" }>,
  refusal: SignInFieldError,
): Extract<Phase, { kind: "form" }> {
  const field = phase.form.fields.findIndex((candidate) => candidate.id === refusal.fieldId);
  return { ...phase, field: Math.max(0, field), status: "fail", message: refusal.message };
}
