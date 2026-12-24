import {
  confirmWindowQuota,
  resolveWindowEngine,
  windowEngine,
  windowPreferences,
} from "@/engine/computer-use/routes.ts";
import {
  isAwaitingDecision,
  subscribeAwaitingDecision,
} from "@/kernel/channels/awaiting-decision.ts";
import { loadConfigSync, updateConfigSync } from "@/kernel/config/config.ts";
import { wrapIndex } from "@/kernel/std/math.ts";
import { env } from "@/kernel/std/proc/env.ts";
import { checkComputerAccess, openComputerSettings } from "@/platform/computer-use/access.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { hintFor, hintPair } from "@/ui/chrome/panel-hints.ts";
import { isCtrlC, panelKey } from "@/ui/chrome/panel-keys.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  labelColumnWidth,
  panelContentWidth,
  renderFooterPanel,
  renderPanelRowLine,
  renderPanelRowLines,
  titledDividerLine,
} from "@/ui/chrome/string-view-panel.ts";
import { pickerStepDirection } from "@/ui/chrome/value-picker.ts";
import { isTypingInPrompt } from "@/ui/input/typing-hold.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

interface AccessInput {
  sessionId: string;
  signal: AbortSignal;
  enabled: boolean;
}

interface AccessService {
  check: typeof checkComputerAccess;
  open: typeof openComputerSettings;
  confirmQuota?: (sessionId: string, signal: AbortSignal) => Promise<void>;
  recheckMs?: number;
  read: typeof readOptions;
  save: typeof saveOption;
}

type Engine = (typeof windowEngine.options)[number];
const choices = [...windowEngine.options, "access"] as const;
type Choice = (typeof choices)[number];

function sessionRoute(sessionId: string) {
  const config = loadConfigSync();
  const { provider, multiProvider } = readStringViewBrokerState();
  const session = {
    sessionId,
    provider,
    multiProvider: multiProvider && config.multiProvider === true,
  };
  const current = windowPreferences.safeParse(config.computerUse).data;
  const engine = current?.engine ?? "default";
  const invalid = config.computerUse !== undefined && !current;
  return { config, session, current, engine, invalid };
}

function readOptions(sessionId: string) {
  const { config, session, current, engine, invalid } = sessionRoute(sessionId);
  const standard = resolveWindowEngine({
    ...session,
    preferences: invalid ? config.computerUse : { ...current, engine: "default" },
  });
  const realtime = resolveWindowEngine({ ...session, preferences: { engine: "realtime" } });
  return { engine, default: standard, realtime };
}

async function confirmOptionsQuota(sessionId: string, signal: AbortSignal): Promise<void> {
  const { session, current, invalid } = sessionRoute(sessionId);
  if (invalid) return;
  await confirmWindowQuota({ ...session, preferences: { ...current, engine: "default" } }, signal);
}

function saveOption(change: { engine: Engine }) {
  updateConfigSync((config) => {
    const current =
      config.computerUse === undefined ? undefined : windowPreferences.parse(config.computerUse);
    config.computerUse = windowPreferences.parse({ ...current, ...change });
  });
}

function stepped<T extends string>(values: readonly T[], current: T, direction: number) {
  return values[wrapIndex(values.indexOf(current) + direction, values.length)]!;
}

type Access = Awaited<ReturnType<typeof checkComputerAccess>>;
type Permission = keyof Access;
type Action = Permission | "enable" | "disable";
const PERMISSIONS = [
  { key: "accessibility", label: "Accessibility" },
  { key: "screenRecording", label: "Screen Recording" },
] as const satisfies readonly { key: Permission; label: string }[];
const STATUS_COLUMN = labelColumnWidth(PERMISSIONS.map(({ label }) => label));
const RECHECK_MS = 3_000;

export async function chooseComputerAccess(input: AccessInput): Promise<boolean | undefined> {
  if (env.platform !== "darwin" || env.isSSH()) return undefined;
  return showComputerAccess(input, {
    check: checkComputerAccess,
    open: openComputerSettings,
    confirmQuota: confirmOptionsQuota,
    read: readOptions,
    save: saveOption,
  });
}

export async function showComputerAccess(
  input: AccessInput,
  service: AccessService,
): Promise<boolean | undefined> {
  const { openStack, pendingChain } = overlayStore.getState();
  if (
    !input.sessionId ||
    input.signal.aborted ||
    openStack.length > 0 ||
    pendingChain.length > 0 ||
    isAwaitingDecision() ||
    isTypingInPrompt()
  )
    return undefined;

  const panel = new ComputerUsePanel(input, service);
  overlayStack.open("computerUse", panel);
  try {
    // The local host mounts synchronously. Never queue a decision for a future terminal.
    return await panel.result();
  } finally {
    overlayStack.withdraw("computerUse", panel);
  }
}

export function createComputerUsePanel(close: () => void, props?: unknown): StringViewPanel {
  if (props instanceof ComputerUsePanel) return props;
  return {
    render: () => [],
    handleKey(key) {
      if (!key.isPasted && (panelKey(key) === "close" || isCtrlC(key))) close();
      return true;
    },
  };
}

class ComputerUsePanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private readonly lifetime = new AbortController();
  private readonly answer = Promise.withResolvers<boolean | undefined>();
  private unsubscribe?: () => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private access: Access | undefined;
  private checking = false;
  private confirming = false;
  private guiding = false;
  private opening = false;
  private failedOpen: Permission | undefined;
  private cursor: Choice = "access";
  private error: string | undefined;
  private options: ReturnType<typeof readOptions>;
  private drawn:
    | { action: Action | undefined; choice: Choice; rows: number; columns: number | undefined }
    | undefined;

  constructor(
    private readonly input: AccessInput,
    private readonly service: AccessService,
  ) {
    this.options = service.read(input.sessionId);
  }

  mount(ctx: StringViewContext): void {
    if (this.lifetime.signal.aborted || this.input.signal.aborted) return;
    this.ctx = ctx;
    this.input.signal.addEventListener("abort", this.cancel, { once: true });
    this.unsubscribe = subscribeAwaitingDecision(() => {
      if (isAwaitingDecision()) this.cancel();
    });
    void this.refresh();
  }

  result(): Promise<boolean | undefined> {
    if (!this.ctx) this.cancel();
    return this.answer.promise;
  }

  unmount(): void {
    this.ctx = undefined;
    this.cancel();
  }

  private readonly cancel = () => this.finish(undefined);

  private finish(choice: boolean | undefined): void {
    if (this.lifetime.signal.aborted) return;
    clearTimeout(this.timer);
    this.unsubscribe?.();
    this.input.signal.removeEventListener("abort", this.cancel);
    this.lifetime.abort();
    this.answer.resolve(choice);
  }

  private missing() {
    const access = this.access;
    if (!access) return undefined;
    return PERMISSIONS.find(({ key }) => access[key] !== true);
  }

  private action(): Action | undefined {
    if (this.input.enabled) return "disable";
    if (this.checking || !this.access) return undefined;
    const missing = this.missing();
    if (!this.guiding || !missing) return "enable";
    return this.opening ? undefined : missing.key;
  }

  handleKey(key: KeyEventData): boolean {
    if (key.isPasted || this.lifetime.signal.aborted) return true;
    const command = panelKey(key);
    if (command === "close" || isCtrlC(key)) {
      this.cancel();
      return true;
    }
    if (
      key.ctrl ||
      key.meta ||
      key.shift ||
      key.super ||
      key.option ||
      key.fn ||
      this.confirming ||
      isAwaitingDecision() ||
      isTypingInPrompt()
    )
      return true;
    if (key.name === "r") void this.refresh();
    if (key.name === "up" || key.name === "down") {
      this.error = undefined;
      this.cursor =
        choices[
          wrapIndex(choices.indexOf(this.cursor) + (key.name === "down" ? 1 : -1), choices.length)
        ]!;
      this.drawn = undefined;
      this.ctx?.requestRender();
      return true;
    }
    const step = pickerStepDirection(key);
    if (command !== "confirm" && (step === null || this.cursor === "access")) return true;
    // A status change must be painted before Enter can act on the new target.
    const action = this.action();
    if (this.drawn?.choice !== this.cursor || action !== this.drawn.action) return true;
    if (this.drawn.rows !== this.terminalRows() || this.drawn.columns !== process.stdout.columns)
      return true;
    this.drawn = undefined;
    if (this.cursor !== "access") {
      this.select(this.cursor, step);
      return true;
    }
    if (!action) return true;
    if (action === "disable") this.finish(false);
    else if (!this.options[this.options.engine].usable) this.ctx?.requestRender();
    else if (action === "enable") {
      this.guiding = true;
      void this.refresh(this.missing() ? "check" : "confirm");
    } else void this.openSettings(action);
    return true;
  }

  private select(choice: Engine, step: 1 | -1 | null) {
    const engine =
      step === null ? choice : stepped(windowEngine.options, this.options.engine, step);
    this.cursor = engine;
    if (!this.options[engine].usable) {
      this.ctx?.requestRender();
      return;
    }
    try {
      this.service.save({ engine });
      this.options = this.service.read(this.input.sessionId);
      this.error = undefined;
    } catch {
      this.error = "Could not save Computer Use preferences.";
    }
    this.ctx?.requestRender();
  }

  private async refresh(intent: "check" | "confirm" = "check"): Promise<void> {
    const { signal } = this.lifetime;
    if (signal.aborted || this.checking) return;
    clearTimeout(this.timer);
    this.checking = true;
    this.confirming = intent === "confirm";
    if (!this.input.enabled) this.drawn = undefined;
    this.ctx?.requestRender();
    let access: Access | undefined;
    const confirmQuota =
      intent === "check" && this.service.confirmQuota
        ? this.service.confirmQuota(this.input.sessionId, signal).catch(() => {})
        : undefined;
    try {
      access = await this.service.check(signal);
    } catch {
      // A failed check invalidates any earlier grant. Keep Off and manual retry available.
      access = undefined;
    }
    if (confirmQuota) await confirmQuota;
    if (signal.aborted) return;
    this.checking = false;
    this.confirming = false;
    this.access = access;
    const ready = !!access && !this.missing();
    if (this.cursor !== "access") this.drawn = undefined;
    const previous = this.options;
    this.options = this.service.read(this.input.sessionId);
    if (
      intent === "confirm" &&
      ready &&
      this.options[this.options.engine].usable &&
      !isTypingInPrompt() &&
      !isAwaitingDecision() &&
      JSON.stringify(previous) === JSON.stringify(this.options)
    )
      return this.finish(true);
    if (this.guiding && !ready) {
      this.timer = setTimeout(() => void this.refresh(), this.service.recheckMs ?? RECHECK_MS);
      this.timer.unref?.();
    }
    this.ctx?.requestRender();
  }

  private async openSettings(permission: Permission): Promise<void> {
    const { signal } = this.lifetime;
    this.opening = true;
    this.failedOpen = undefined;
    this.ctx?.requestRender();
    try {
      await this.service.open(permission, signal);
    } catch {
      if (signal.aborted) return;
      this.failedOpen = permission;
    }
    if (signal.aborted) return;
    this.opening = false;
    this.ctx?.requestRender();
  }

  private terminalRows(): number {
    return this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
  }

  render(width: number): string[] {
    const rows = this.terminalRows();
    const columns = panelContentWidth(width);
    const action = this.action();
    const hints = [hintPair(hintFor("refresh")), hintPair(hintFor("cancel"))];
    const spec: FooterPanelSpec = {
      title: `Computer Use: ${this.status()}`,
      maxRows: rows,
      footerHints: [
        hintPair(hintFor("arrowsNavigate")),
        hintPair(hintFor("enterSelect")),
        ...hints,
      ],
      body: [],
    };
    const budget = footerPanelBodyBudget(spec, rows, width);
    const statuses = PERMISSIONS.flatMap(({ key, label }) =>
      renderPanelRowLines({ label, ...this.permissionStatus(key) }, columns, STATUS_COLUMN),
    );
    const label = this.prompt(action);
    const prompt = wrapProse(
      renderPanelRowLine(
        { label, selected: this.cursor === "access" && !!action, muted: !action },
        columns,
        0,
      ),
      columns,
    );
    const body = [...statuses, ...this.choiceLines(columns), ...prompt];
    if (this.error)
      body[body.length - 1] = renderPanelRowLine({ label: this.error, muted: true }, columns, 0);
    const remaining = budget - body.length;
    if (width >= 80 && remaining >= 0 && body.every((line) => stringWidth(line) <= columns)) {
      this.drawn = { action, choice: this.cursor, rows, columns: process.stdout.columns };
      spec.body = [...body, ...this.guidance(columns, remaining)];
    } else {
      this.drawn = undefined;
      spec.footerHints = hints;
      spec.body = wrapProse("Enlarge the terminal to review access.", columns).slice(0, budget);
    }
    return renderFooterPanel(spec, width);
  }

  private choiceLines(columns: number) {
    const { engine } = this.options;
    const column = labelColumnWidth([
      `Session models ${Glyph.check}`,
      `ChatGPT SkyDive ${Glyph.check}`,
    ]);
    const row = (choice: Engine, label: string, value: string) =>
      renderPanelRowLines(
        {
          label: choice === engine ? `${label} ${Glyph.check}` : label,
          value,
          selected: this.cursor === choice,
        },
        columns,
        column,
      );
    const planner = (choice: Engine, label: string) => {
      const result = this.options[choice];
      const route = result.executor;
      const lines = row(choice, label, route ? `${route.provider}/${route.model}` : "Unavailable");
      if (!result.usable)
        lines.push(...renderPanelRowLines({ label: result.reason, muted: true }, columns, 0));
      return lines;
    };
    return [
      titledDividerLine("Engine", columns),
      ...planner("default", "Session models"),
      ...planner("realtime", "ChatGPT SkyDive"),
    ];
  }

  private status(): string {
    if (!this.input.enabled) return "Off";
    if (!this.access && this.checking) return "Checking…";
    return this.options[this.options.engine].usable && this.access && !this.missing()
      ? "On"
      : "Blocked";
  }

  private permissionStatus(key: Permission) {
    if (!this.access) return { value: this.checking ? "Checking…" : "Unknown", muted: true };
    if (this.access[key]) return { value: "Allowed", valueColor: Color.success };
    return { value: "Needed", valueColor: Color.warning };
  }

  private prompt(action: Action | undefined): string {
    if (action === "disable") return "Turn off";
    if (action === "enable") return "Turn on";
    if (action) return `Open ${this.missing()?.label} settings`;
    if (this.checking) return "Checking permissions…";
    if (this.opening) return "Waiting for System Settings…";
    return "Could not check permissions. Press r to retry.";
  }

  private guidance(columns: number, budget: number): string[] {
    const missing = this.missing();
    if (!this.guiding || !missing) return [];
    const fallback = this.failedOpen === missing.key ? "Open System Settings manually. " : "";
    const steps = [
      `${fallback}In Privacy & Security > ${missing.label}, allow your terminal.`,
      "Restart your terminal if macOS asks. Permissions refresh automatically.",
    ];
    const lines = steps.flatMap((step) => wrapProse(step, columns));
    if (lines.length <= budget) return lines;
    const compact = wrapProse(`${fallback}Allow your terminal. Restart it if asked.`, columns);
    return compact.length <= budget ? compact : [];
  }
}
