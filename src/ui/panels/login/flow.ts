import { beginOAuthLogin } from "@/engine/accounts/login.ts";
import { openSessionSignInId } from "@/engine/accounts/session-sign-in.ts";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import type {
  ExtraSignInListing,
  ExtraSignInSupport,
  FinalizeLoginResult,
  OAuthHandle,
  SelectionHandler,
  SignInChoice,
  SignInForm,
  StoredSignIn,
  ValidationHandler,
  ValidationIntent,
} from "@/engine/contract/login.ts";
import {
  getProviderConfig,
  listProviderConfigs,
  providerSortRank,
} from "@/engine/contract/registry.ts";
import { storedCodexLane } from "@/engine/providers/codex/lane.ts";
import {
  normalizeTokenLimitInput,
  type OpenAiCustomModelInfo,
} from "@/engine/providers/openai/models.ts";
import { fastModeForProvider, type UserConfig, updateConfig } from "@/kernel/config/config.ts";
import { openBrowser } from "@/kernel/std/browser.ts";
import { PROVIDER_LABELS, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  credentialSlugFor,
  credentialsSnapshot,
  hasConfiguredCredential,
  hasConfiguredProviderCredential,
  hasCredentialSync,
  isOpenCodeGoOAuthCredential,
  type OpenAiCustomCreds,
  resolveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { approveProviderRoute } from "@/store/model-switch/index.ts";
import { sendNotification } from "@/terminal-runtime";
import { Color, type ColorValue, Glyph } from "@/ui/theme/theme.ts";

function notifyLoginSuccess(): void {
  void sendNotification({
    hook_event_name: "Notification",
    message: "Otherside login successful",
    notification_type: "auth_success",
  }).catch(() => {});
}

export interface ProviderRow {
  id: ProviderId;
  label: string;
  hint: string;
  signedIn: boolean;
}

const PICKER_LABELS: Record<ProviderId, string> = {
  anthropic: "Anthropic - OAuth / API Key / Amazon Bedrock",
  antigravity: "Antigravity - OAuth",
  codex: "Codex - OAuth / API Key",
  deepseek: "DeepSeek - API Key",
  zai: `${PROVIDER_LABELS.zai} - OAuth / API Key`,
  xai: "xAI - OAuth",
  kimi: "Kimi Code - API Key",
  minimax: "MiniMax - API Key",
  openai: "OpenAI Custom - API Key",
  "opencode-go": "OpenCode Go - OAuth / API Key",
  "google-cloud": "Google Cloud - gcloud CLI / API Key",
  "aws-bedrock": "AWS Bedrock - IAM / API Key",
};

export function buildProviderRows(bundle: CredentialsBundle | null): ProviderRow[] {
  return listProviderConfigs()
    .sort((a, b) => providerSortRank(a.provider.id) - providerSortRank(b.provider.id))
    .map((c) => ({
      id: c.provider.id,
      label: PICKER_LABELS[c.provider.id],
      hint: c.signupHint ?? "",
      signedIn: hasConfiguredProviderCredential(bundle, c.provider.id),
    }));
}

export type OAuthStatus = "running" | "ok" | "fail";

export type AccountChoice =
  | { kind: "standard"; method: string }
  | { kind: "extra"; entry: ExtraSignInListing }
  | { kind: "setup" }
  | { kind: "addExtra" };

export interface AccountsPhase {
  kind: "accounts";
  provider: ProviderRow;
  choices: readonly AccountChoice[];
  cursor: number;
}

export function accountsPhase(
  provider: ProviderRow,
  support: ExtraSignInSupport,
): AccountsPhase | null {
  const extras = support.list();
  const method = standardMethod(provider.id, support);
  if (!method && !extras.length) return null;
  const choices: AccountChoice[] = [];
  if (method) choices.push({ kind: "standard", method });
  for (const entry of extras) choices.push({ kind: "extra", entry });
  if (!method) choices.push({ kind: "setup" });
  choices.push({ kind: "addExtra" });
  return { kind: "accounts", provider, choices, cursor: 0 };
}

function standardMethod(provider: ProviderId, support: ExtraSignInSupport): string | null {
  const slug = credentialSlugFor(provider);
  if (!hasConfiguredCredential(null, slug) && !hasCredentialSync(slug)) return null;
  if (slug === "anthropic") return resolveAnthropicSignIn(credentialsSnapshot())?.lane ?? null;
  if (slug === "codex") return storedCodexLane(credentialsSnapshot());
  if (slug === "zai") return credentialsSnapshot().zai?.zcodeJwtToken ? "oauth" : "api_key";
  if (slug === "opencode-go") {
    return isOpenCodeGoOAuthCredential(credentialsSnapshot()["opencode-go"]) ? "oauth" : "api_key";
  }
  return support.addMethods.length === 1 ? (support.addMethods[0] ?? null) : null;
}

export function sessionExtraId(provider: ProviderId): string | null {
  return openSessionSignInId(getActiveSessionId() ?? "", provider);
}

export const EXTRA_ACTIONS = [
  { kind: "renew", label: "Sign in again" },
  { kind: "remove", label: "Remove" },
] as const;

export interface ExtraPhase {
  kind: "extra";
  provider: ProviderRow;
  entry: ExtraSignInListing;
  parent: AccountsPhase;
  cursor: number;
  /** Number of open sessions using the entry when Remove was chosen. */
  removing?: { sessions: number };
}

export type LoginMenu = AccountsPhase | MethodPhase | ExtraPhase;

export interface MethodPhase {
  kind: "method";
  provider: ProviderRow;
  forms: readonly SignInForm[];
  stored: readonly StoredSignIn[];
  cursor: number;
  parent?: LoginMenu;
  /** Set when the methods sign in to an extra sign-in: its browser sign-in, when it has one. */
  extraBegin?: ((signal?: AbortSignal) => Promise<OAuthHandle>) | null;
  group?: string;
}

export type Phase =
  | { kind: "list" }
  | LoginMenu
  | {
      kind: "oauth";
      provider: ProviderRow;
      parent?: LoginMenu | undefined;
      url: string;
      pasted: string;
      status: OAuthStatus;
      message: string;
      supportsPaste: boolean;
      urlCopied?: boolean;
    }
  | {
      kind: "verify";
      provider: ProviderRow;
      url: string;
      description: string;
      status: "waiting" | "checking" | "fail";
      message: string;
    }
  | {
      kind: "form";
      provider: ProviderRow;
      parent?: LoginMenu;
      form: SignInForm;
      /** Its result goes to an extra sign-in, so the running session is left as it is. */
      extra?: true;
      values: Readonly<Record<string, string>>;
      /** Index of the focused field in `form.fields`. */
      field: number;
      status: "input" | "saving" | "fail" | "ok";
      message: string;
    }
  | {
      kind: "select";
      provider: ProviderRow;
      parent?: LoginMenu | undefined;
      prompt: string;
      choices: readonly SignInChoice[];
      cursor: number;
    }
  | {
      kind: "custom";
      step: "credentials";
      field: 0 | 1;
      url: string;
      apiKey: string;
      model: string;
      contextWindow: string;
      outputTokenLimit: string;
      status: "input" | "discovering" | "fail";
      message: string;
    }
  | {
      kind: "custom";
      step: "model";
      url: string;
      apiKey: string;
      model: string;
      contextWindow: string;
      outputTokenLimit: string;
      models: OpenAiCustomModelInfo[];
      cursor: number;
      manual: boolean;
      message: string;
      failedDiscovery: boolean;
      searchQuery?: string | undefined;
      searchFocused?: boolean | undefined;
      searchCursor?: number | undefined;
    }
  | {
      kind: "custom";
      step: "context";
      url: string;
      apiKey: string;
      model: string;
      contextWindow: string;
      outputTokenLimit: string;
      status: "input" | "fail";
      message: string;
    }
  | {
      kind: "custom";
      step: "output";
      url: string;
      apiKey: string;
      model: string;
      contextWindow: string;
      outputTokenLimit: string;
      status: "input" | "fail";
      message: string;
    }
  | {
      kind: "custom";
      step: "testing" | "saving" | "success";
      url: string;
      apiKey: string;
      model: string;
      contextWindow: string;
      outputTokenLimit: string;
      message: string;
    }
  | {
      kind: "custom";
      step: "test_failed";
      url: string;
      apiKey: string;
      model: string;
      contextWindow: string;
      outputTokenLimit: string;
      message: string;
      cursor: 0 | 1;
    };

export type FlowHandle = OAuthHandle;
export interface LoginFlowRef {
  current: FlowHandle | null;
  generation: number;
}

export function cancelLoginFlow(ref: LoginFlowRef): void {
  ref.generation += 1;
  ref.current?.cancel?.();
  ref.current = null;
}

export const OPENAI_CUSTOM_URL_PLACEHOLDER = "http://localhost:1234";
export const CUSTOM_MODEL_SEARCH_THRESHOLD = 10;

export type CustomModelPhase = Extract<Phase, { kind: "custom"; step: "model" }>;

export function customModelSearchActive(phase: CustomModelPhase): boolean {
  if (phase.manual) return false;
  return (
    phase.searchFocused === true ||
    (phase.searchQuery ?? "").length > 0 ||
    phase.models.length >= CUSTOM_MODEL_SEARCH_THRESHOLD
  );
}

export function filteredCustomModels(phase: CustomModelPhase): OpenAiCustomModelInfo[] {
  const query = (phase.searchQuery ?? "").trim().toLowerCase();
  if (!query) return phase.models;
  return phase.models.filter((model) => model.id.toLowerCase().includes(query));
}

export type MethodChoice =
  | { kind: "stored"; signIn: StoredSignIn }
  | { kind: "oauth" }
  | { kind: "form"; form: SignInForm }
  | { kind: "group"; label: string; forms: readonly SignInForm[] };

export function methodPhase(
  provider: ProviderRow,
  forms: readonly SignInForm[],
  stored: readonly StoredSignIn[],
): MethodPhase {
  return { kind: "method", provider, forms, stored, cursor: 0 };
}

/**
 * The method rows: stored sign-ins, then OAuth when the provider has it, then each
 * form in order with a group's forms folded into one row where its first form stands.
 * A group's own list holds only its forms.
 */
export function methodChoices(phase: MethodPhase): MethodChoice[] {
  if (phase.group) return phase.forms.map((form) => ({ kind: "form", form }));
  const oauth =
    phase.extraBegin !== undefined
      ? phase.extraBegin !== null
      : getProviderConfig(phase.provider.id)?.beginLogin?.kind === "oauth_pkce";
  return [
    ...phase.stored.map((signIn): MethodChoice => ({ kind: "stored", signIn })),
    ...(oauth ? [{ kind: "oauth" } as const] : []),
    ...formChoices(phase.forms),
  ];
}

function formChoices(forms: readonly SignInForm[]): MethodChoice[] {
  const groups = new Map<string, SignInForm[]>();
  for (const form of forms) {
    if (form.group !== undefined) groups.set(form.group, [...(groups.get(form.group) ?? []), form]);
  }
  return forms.flatMap((form): MethodChoice[] => {
    if (form.group === undefined) return [{ kind: "form", form }];
    const members = groups.get(form.group) ?? [];
    return members[0] === form ? [{ kind: "group", label: form.group, forms: members }] : [];
  });
}

export function formPhase(
  provider: ProviderRow,
  form: SignInForm,
): Extract<Phase, { kind: "form" }> {
  return { kind: "form", provider, form, values: {}, field: 0, status: "input", message: "" };
}

export function loginFooterHints(phase: Phase): [string, string][] {
  if (phase.kind === "extra" && phase.removing) {
    return [
      ["Enter", "remove"],
      ["Esc", "keep it"],
    ];
  }
  if (phase.kind === "accounts" || phase.kind === "extra") {
    return [
      ["↑↓", "navigate"],
      ["Enter", "choose"],
      ["Esc", "back"],
    ];
  }
  if (phase.kind === "list" || phase.kind === "method") {
    const leave = phase.kind === "method" && phase.parent ? "back" : "cancel";
    return [
      ["↑↓", "navigate"],
      ["Enter", "sign in"],
      ["Esc", leave],
    ];
  }
  if ((phase.kind === "oauth" || phase.kind === "form") && phase.status === "ok") {
    return [
      ["Enter", "continue"],
      ["Esc", "close"],
    ];
  }
  if (phase.kind === "oauth" && phase.status === "running" && phase.supportsPaste) {
    return [
      ["Enter", "submit pasted code"],
      ["Esc", "back"],
    ];
  }
  if (phase.kind === "oauth" && phase.parent) return [["Esc", "back"]];
  if (phase.kind === "form" && phase.form.fields.length > 1) {
    return [
      ["Tab/↑↓", "switch field"],
      ["Enter", phase.field < phase.form.fields.length - 1 ? "next" : "save"],
      ["Esc", "back"],
    ];
  }
  if (phase.kind === "form") {
    return [
      ["Enter", "save"],
      ["Esc", "back"],
    ];
  }
  if (phase.kind === "select") {
    return [
      ["↑↓", "navigate"],
      ["Enter", "choose"],
      ["Esc", "cancel"],
    ];
  }
  if (phase.kind === "custom") return customFooterHints(phase);
  return [["Esc", "close"]];
}

export function oauthStatusColor(status: OAuthStatus): ColorValue {
  if (status === "ok") return Color.success;
  if (status === "fail") return Color.error;
  return Color.panelAccent;
}

export function customFooterHints(phase: Extract<Phase, { kind: "custom" }>): [string, string][] {
  if (phase.step === "credentials") {
    return [
      ["Tab/↓", "next"],
      ["↑", "prev"],
      ["Enter", phase.field === 0 ? "next" : "fetch models"],
      ["Esc", "back"],
    ];
  }
  if (phase.step === "model") {
    if (phase.manual) {
      return [
        ["Enter", "test"],
        ["Tab", "model list"],
        ["Esc", "back"],
      ];
    }
    if (phase.searchFocused) {
      return [
        ["type", "filter"],
        ["↓/Enter", "list"],
        ["Esc", "clear"],
      ];
    }
    return [
      ["↑↓", "select"],
      ...(customModelSearchActive(phase)
        ? ([
            ["/", "search"],
            ["PgUp/PgDn", "page"],
          ] as [string, string][])
        : []),
      ["m", "manual"],
      ["Enter", "select"],
      ["Esc", (phase.searchQuery ?? "").length > 0 ? "clear search" : "back"],
    ];
  }
  if (phase.step === "context") {
    return [
      ["Enter", "next"],
      ["Esc", "back"],
    ];
  }
  if (phase.step === "output") {
    return [
      ["Enter", "test"],
      ["Esc", "back"],
    ];
  }
  if (phase.step === "test_failed") {
    return [
      ["↑↓", "choose"],
      ["Enter", "confirm"],
      ["Esc", "back"],
    ];
  }
  return [["Esc", "close"]];
}

export function openAiCustomCredentialsPhase(
  stored: OpenAiCustomCreds | null,
): Extract<Phase, { kind: "custom"; step: "credentials" }> {
  return {
    kind: "custom",
    step: "credentials",
    field: 0,
    url: stored?.baseUrl ?? "",
    apiKey: stored?.apiKey ?? "",
    model: stored?.model ?? "",
    contextWindow: stored?.contextWindow ? String(stored.contextWindow) : "",
    outputTokenLimit: stored?.outputTokenLimit ? String(stored.outputTokenLimit) : "",
    status: "input",
    message: "",
  };
}

export function contextWindowText(value: number | undefined, fallback: string): string {
  return value ? String(value) : fallback;
}

export function contextMessage(contextWindow: string): string {
  return contextWindow.length > 0
    ? "Context window detected. Edit if needed."
    : "Type the max context window in tokens.";
}

export function outputTokenLimitText(value: string, contextWindow: string): string {
  if (value.length > 0) return value;
  const context = normalizeTokenLimitInput(contextWindow);
  if (!context) return "8192";
  return String(Math.max(1024, Math.min(8192, Math.floor(context / 4))));
}

export function formatOutputTokenLimit(value: number | undefined): string | undefined {
  if (!value || !Number.isFinite(value)) return undefined;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K tokens`;
  return `${value} tokens`;
}

export function inputDisplay(value: string, placeholder: string, focused: boolean): string {
  if (value.length > 0) return `${value}${focused ? Glyph.blockHalf : ""}`;
  return `${placeholder}${focused ? Glyph.blockHalf : ""}`;
}

export function maskKey(value: string): string {
  if (value.length === 0) return "";
  if (value.length <= 8) return "*".repeat(value.length);
  return `${value.slice(0, 4)}${"*".repeat(value.length - 8)}${value.slice(-4)}`;
}

/** A route refusal is a successful sign-in with the current model retained. */
export async function signInRouteNotice(
  broker: Broker | undefined,
  route: { provider: ProviderId; model: string },
  options: { configurationChanged?: boolean } = {},
): Promise<string | undefined> {
  if (!broker) return undefined;
  try {
    await approveProviderRoute(broker, route, options);
    return undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `Sign-in succeeded. Model stayed on ${broker.read().model}; blocked by hook: ${reason}`;
  }
}

export async function activateProviderAfterLogin(
  providerId: ProviderId,
  broker: Broker | undefined,
  config: UserConfig | undefined,
  onConfigChange?: ((config: UserConfig) => void) | undefined,
): Promise<string | undefined> {
  if (!broker) return undefined;
  const rawDefault = getProviderConfig(providerId)?.defaultModelId;
  const model = typeof rawDefault === "function" ? rawDefault() : (rawDefault ?? "");
  const notice = await signInRouteNotice(broker, { provider: providerId, model });
  if (notice) return notice;
  broker.dispatch({
    kind: "set_route",
    source: "picker",
    requestedModel: model,
    route: { provider: providerId, model },
    ...(config ? { fastMode: fastModeForProvider(config, providerId) } : {}),
  });
  if (config) {
    const next = {
      ...config,
      defaultProvider: providerId,
      defaultModel: model,
    };
    await updateConfig((current) => {
      current.defaultProvider = providerId;
      current.defaultModel = model;
    });
    onConfigChange?.(next);
  }
}

export interface OAuthPkceOptions {
  provider: ProviderRow;
  begin: (signal?: AbortSignal) => Promise<OAuthHandle>;
  finalizeLogin?:
    | ((opts: { onValidation: ValidationHandler }) => Promise<FinalizeLoginResult>)
    | undefined;
  setPhase: (p: Phase) => void;
  flowRef: LoginFlowRef;
  validationResolveRef: {
    current: ((intent: ValidationIntent) => void) | null;
  };
  /** Answers a choice the sign-in asks for; the panel resolves it from its `select` phase. */
  selectionResolveRef?: { current: ((choice: SignInChoice) => void) | null };
  /** False for a sign-in approved only in the browser, so no paste prompt shows while it starts. */
  acceptsPastedCode?: boolean;
  /** Its result is an extra sign-in: the running session and the defaults are left as they are. */
  extra?: boolean;
  broker?: Broker | undefined;
  config?: UserConfig | undefined;
  onConfigChange?: ((config: UserConfig) => void) | undefined;
}

function loginValidationHandler(opts: OAuthPkceOptions): ValidationHandler {
  return (url, description) =>
    new Promise<ValidationIntent>((resolve) => {
      opts.validationResolveRef.current = (intent) => {
        opts.validationResolveRef.current = null;
        resolve(intent);
      };
      opts.setPhase({
        kind: "verify",
        provider: opts.provider,
        url,
        description,
        status: "waiting",
        message: "Verify your account in the browser, then press Enter.",
      });
      void openBrowser(url).catch(() => {});
    });
}

/** Shows the choices in the panel and resolves with the one the user picks. */
export function loginSelectionHandler(opts: OAuthPkceOptions): SelectionHandler {
  return (prompt, choices, signal) =>
    new Promise<SignInChoice>((resolve, reject) => {
      const ref = opts.selectionResolveRef;
      if (!ref) {
        reject(new Error("This sign-in needs a choice the panel cannot offer."));
        return;
      }
      const abort = (): void => {
        ref.current = null;
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      ref.current = (choice) => {
        ref.current = null;
        signal.removeEventListener("abort", abort);
        opts.setPhase({
          kind: "oauth",
          provider: opts.provider,
          url: "",
          pasted: "",
          status: "running",
          message: `signing in to ${opts.provider.label}…`,
          supportsPaste: false,
        });
        resolve(choice);
      };
      opts.setPhase({ kind: "select", provider: opts.provider, prompt, choices, cursor: 0 });
    });
}

export function startOAuthPkce(opts: OAuthPkceOptions): void {
  const { provider, begin, setPhase, flowRef, broker, config, onConfigChange } = opts;
  cancelLoginFlow(flowRef);
  const generation = flowRef.generation;
  const isCurrent = (): boolean => flowRef.generation === generation;
  const startsWithPaste = opts.acceptsPastedCode ?? true;
  setPhase({
    kind: "oauth",
    provider,
    url: "",
    pasted: "",
    status: "running",
    message: "starting OAuth…",
    supportsPaste: startsWithPaste,
  });
  const failPhase = (url: string, supportsPaste: boolean, err: unknown): void => {
    if (!isCurrent()) return;
    flowRef.current = null;
    setPhase({
      kind: "oauth",
      provider,
      url,
      pasted: "",
      status: "fail",
      message: err instanceof Error ? err.message : String(err),
      supportsPaste,
    });
  };
  const controller = new AbortController();
  flowRef.current = { url: "", result: Promise.resolve(), cancel: () => controller.abort() };
  void beginOAuthLogin({
    begin,
    finalizeLogin: opts.finalizeLogin,
    signal: controller.signal,
    onValidation: loginValidationHandler(opts),
    onFinalizing: () =>
      setPhase({
        kind: "oauth",
        provider,
        url: "",
        pasted: "",
        status: "running",
        message: `setting up ${provider.label}…`,
        supportsPaste: false,
      }),
  })
    .then((flow) => {
      if (!isCurrent()) {
        flow.cancel?.();
        void flow.result.catch(() => {});
        return;
      }
      flowRef.current = flow;
      const supportsPaste = typeof flow.submitCode === "function";
      setPhase({
        kind: "oauth",
        provider,
        url: flow.url,
        pasted: "",
        status: "running",
        message: flow.message ?? "browser opened — waiting for redirect…",
        supportsPaste,
      });
      if (flow.url) void openBrowser(flow.url).catch(() => {});
      flow.result
        .then(async (outcome) => {
          if (!isCurrent()) return;
          flowRef.current = null;
          if (outcome === "change_auth") {
            startOAuthPkce(opts);
            return;
          }
          notifyLoginSuccess();
          const notice = opts.extra
            ? undefined
            : await activateProviderAfterLogin(provider.id, broker, config, onConfigChange);
          if (!isCurrent()) return;
          setPhase({
            kind: "oauth",
            provider,
            url: flow.url,
            pasted: "",
            status: "ok",
            message: notice ?? `Signed in to ${provider.label}.`,
            supportsPaste,
          });
        })
        .catch((err) => failPhase(flow.url, supportsPaste, err));
    })
    // begin() itself can reject before a flow exists (e.g. xai's device-code
    // request fails offline); without this the rejection is unhandled and the
    // panel stays stuck on "starting OAuth…".
    .catch((err) => failPhase("", startsWithPaste, err));
}

export function startOAuthRedirect(
  provider: ProviderRow,
  login: () => Promise<unknown>,
  setPhase: (p: Phase) => void,
  broker?: Broker,
  config?: UserConfig,
  onConfigChange?: (config: UserConfig) => void,
): void {
  setPhase({
    kind: "oauth",
    provider,
    url: "",
    pasted: "",
    status: "running",
    message: `opening browser for ${provider.label}…`,
    supportsPaste: false,
  });
  login()
    .then(async () => {
      notifyLoginSuccess();
      const notice = await activateProviderAfterLogin(provider.id, broker, config, onConfigChange);
      setPhase({
        kind: "oauth",
        provider,
        url: "",
        pasted: "",
        status: "ok",
        message: notice ?? `Signed in to ${provider.label}.`,
        supportsPaste: false,
      });
    })
    .catch((err) => {
      setPhase({
        kind: "oauth",
        provider,
        url: "",
        pasted: "",
        status: "fail",
        message: err instanceof Error ? err.message : String(err),
        supportsPaste: false,
      });
    });
}
