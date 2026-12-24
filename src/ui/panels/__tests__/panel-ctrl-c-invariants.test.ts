import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { ErrorActionId } from "@/engine/transport/error-meta.ts";
import { askGroup, clear as clearAsk } from "@/kernel/channels/ask.ts";
import { ask as askPermission, clear as clearPermissions } from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { exitHintStore, setExitHintArmed } from "@/store/exit-hint/index.ts";
import { type OverlayName, overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewAskPrompt } from "@/ui/ask/string-view.ts";
import { StringViewStatusBar } from "@/ui/chrome/status/string-view-status-bar.ts";
import { StringViewAutocomplete } from "@/ui/input/string-view-autocomplete.ts";
import { StringViewMentionPicker } from "@/ui/input/string-view-mention-picker.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.js";
import type { FolderTrustAnswer } from "@/ui/panels/folder-trust/string-view.ts";
import type { McpApprovalChoice } from "@/ui/panels/mcp-approval/string-view.ts";
import { StringViewPermissionPrompt } from "@/ui/panels/permission/string-view.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { portedOverlayNames } from "@/ui/panels/string-view-registry.ts";

registerAllProviders();

const CTRL_C: KeyEventData = {
  kind: "key",
  name: "c",
  sequence: "\x03",
  raw: "\x03",
  ctrl: true,
  meta: false,
  shift: false,
  option: false,
  super: false,
  fn: false,
  isPasted: false,
};

const CREDENTIAL_ENV = [
  "OTHERSIDE_DEEPSEEK_API_KEY",
  "DEEPSEEK_API_KEY",
  "OTHERSIDE_KIMI_API_KEY",
  "KIMI_API_KEY",
  "OTHERSIDE_MINIMAX_API_KEY",
  "MINIMAX_API_KEY",
  "OTHERSIDE_OPENAI_API_KEY",
  "OPENAI_API_KEY",
  "OTHERSIDE_OPENAI_BASE_URL",
  "OTHERSIDE_ANTHROPIC_API_KEY",
  "ANTHROPIC_API_KEY",
  "OTHERSIDE_OPENCODE_GO_API_KEY",
  "OPENCODE_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
] as const;

function makeContext(focus: StringFocusStack, rows = 24): StringViewContext {
  return {
    requestRender: () => {},
    pushFocus: (target) => focus.push(target),
    popFocus: (target) => focus.pop(target),
    currentFocus: () => focus.current(),
    terminalRows: () => rows,
  };
}

function resetOverlays(): void {
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  resetOverlays();
  setExitHintArmed(false, "ctrl-c");
  clearAsk();
  clearPermissions();
  setPromptText("");
});

function withIsolatedConfig(credentialsJson = "{}"): string {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-c-invariants-"));
  const prevConfig = process.env.OTHERSIDE_CONFIG_DIR;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of CREDENTIAL_ENV) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.OTHERSIDE_CONFIG_DIR = dir;
  writeFileSync(join(dir, "settings.json"), "{}", "utf8");
  writeFileSync(join(dir, "credentials.json"), credentialsJson, "utf8");
  cleanups.push(() => {
    if (prevConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = prevConfig;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeScratch(dir);
  });
  return dir;
}

describe("Ctrl+C always responds across all 36 overlays and focus targets", () => {
  const EXIT_CONFIRMING_OVERLAYS = new Set<OverlayName>(["exit", "folderTrust", "login"]);
  const closableOverlays = portedOverlayNames().filter(
    (name) => !EXIT_CONFIRMING_OVERLAYS.has(name),
  );

  it.each(closableOverlays)("overlay %s closes on Ctrl+C", async (name) => {
    withIsolatedConfig(JSON.stringify({ deepseek: { apiKey: "test-key" } }));
    const focus = new StringFocusStack();
    const host = new StringViewOverlayHost();
    host.mount(makeContext(focus));
    cleanups.push(() => host.unmount());

    const captured: {
      errorAction: ErrorActionId | null;
      mcpAnswer: McpApprovalChoice | null;
      quorumAnswer: unknown;
      fallbackAnswer: unknown;
    } = {
      errorAction: null,
      mcpAnswer: null,
      quorumAnswer: "unset",
      fallbackAnswer: "unset",
    };

    const propsByName: Partial<Record<OverlayName, unknown>> = {
      error: {
        meta: {
          source: "transport",
          errorClass: "other",
          modal: true,
          retryable: false,
          title: "Error",
          summary: "Fixture failure",
          rawDetail: "",
          actions: [{ id: "cancel", label: "Dismiss" }],
        },
        onAction: (id: ErrorActionId) => {
          captured.errorAction = id;
        },
      },
      mcpApproval: {
        servers: ["alpha"],
        onDone: (choice: McpApprovalChoice) => {
          captured.mcpAnswer = choice;
        },
      },
      quorum: {
        prompt: "compare",
        onDone: (answer: unknown) => {
          captured.quorumAnswer = answer;
        },
      },
      conversationFallback: {
        sessionProvider: "deepseek",
        candidates: ["anthropic"],
        onDone: (choice: unknown) => {
          captured.fallbackAnswer = choice;
        },
      },
    };

    overlayStack.open(name, propsByName[name]);
    await flushMicrotasks();
    expect(host.hasMountedPanel()).toBe(true);

    expect(focus.route(CTRL_C)).toBe(true);
    expect(host.hasMountedPanel()).toBe(false);

    if (name === "error") expect(captured.errorAction).toBe("cancel");
    if (name === "mcpApproval")
      expect(captured.mcpAnswer).toEqual({
        approved: [],
        rejected: ["alpha"],
        approveFuture: false,
      });
    if (name === "quorum") expect(captured.quorumAnswer).toBeNull();
    if (name === "conversationFallback") expect(captured.fallbackAnswer).toBeNull();
  });

  it("folderTrust on /cd (move) cancels and closes on Ctrl+C, while start arms exit confirmation", () => {
    const focus = new StringFocusStack();
    const host = new StringViewOverlayHost();
    host.mount(makeContext(focus));
    cleanups.push(() => host.unmount());

    const captured: { moveAnswer: FolderTrustAnswer | null } = { moveAnswer: null };
    overlayStack.open("folderTrust", {
      folder: "/workspace/fixture",
      situation: "move",
      items: [],
      onDone: (answer: FolderTrustAnswer) => {
        captured.moveAnswer = answer;
      },
    });
    expect(focus.route(CTRL_C)).toBe(true);
    expect(host.hasMountedPanel()).toBe(false);
    expect(captured.moveAnswer).toBe("cancel");

    overlayStack.open("folderTrust", {
      folder: "/workspace/fixture",
      situation: "start",
      items: [],
      onDone: () => {},
    });
    expect(focus.route(CTRL_C)).toBe(true);
    expect(host.hasMountedPanel()).toBe(true);
    expect(host.render(80).map(stripAnsi).join("\n")).toContain("Press Ctrl-C again to exit");
  });

  it("exit panel arms its own twice-to-exit confirmation on first Ctrl+C and exits on second", () => {
    const focus = new StringFocusStack();
    const host = new StringViewOverlayHost();
    host.mount(makeContext(focus));
    cleanups.push(() => host.unmount());

    const captured: { choice: string | null } = { choice: null };
    overlayStack.open("exit", {
      items: [{ kind: "agent", label: "Worker", detail: "running" }],
      onDone: (answer: string) => {
        captured.choice = answer;
      },
    });

    expect(focus.route(CTRL_C)).toBe(true);
    expect(host.hasMountedPanel()).toBe(true);
    expect(host.render(80).map(stripAnsi).join("\n")).toContain("Press Ctrl-C again to exit");

    expect(focus.route(CTRL_C)).toBe(true);
    expect(host.hasMountedPanel()).toBe(false);
    expect(captured.choice).toBe("exit");
  });

  it("login closes on Ctrl+C when a provider is signed in", async () => {
    withIsolatedConfig(JSON.stringify({ deepseek: { apiKey: "test-key" } }));
    const focus = new StringFocusStack();
    const host = new StringViewOverlayHost();
    host.mount(makeContext(focus));
    cleanups.push(() => host.unmount());

    overlayStack.open("login");
    await flushMicrotasks();

    expect(focus.route(CTRL_C)).toBe(true);
    expect(host.hasMountedPanel()).toBe(false);
  });

  it("login releases Ctrl+C to the host exit ladder when nothing is signed in and shows the hint in its footer", async () => {
    withIsolatedConfig("{}");
    const focus = new StringFocusStack();
    const host = new StringViewOverlayHost();
    const statusBar = new StringViewStatusBar();
    const ctx = makeContext(focus);
    host.mount(ctx);
    statusBar.mount(ctx);
    cleanups.push(() => {
      host.unmount();
      statusBar.unmount();
    });

    overlayStack.open("login");
    await flushMicrotasks();

    expect(focus.route(CTRL_C)).toBe(false);
    expect(host.hasMountedPanel()).toBe(true);

    setExitHintArmed(true, "ctrl-c");
    expect(exitHintStore.getState().armed).toBe(true);
    expect(host.render(80).map(stripAnsi).join("\n")).toContain("Press Ctrl-C again to exit");
    expect(statusBar.render(80).map(stripAnsi).join("\n")).not.toContain(
      "Press Ctrl-C again to exit",
    );
  });

  it("login opened directly on openai with no credentials releases Ctrl+C to the host exit ladder", async () => {
    withIsolatedConfig("{}");
    const focus = new StringFocusStack();
    const host = new StringViewOverlayHost();
    host.mount(makeContext(focus));
    cleanups.push(() => host.unmount());

    overlayStack.open("login", { initialProvider: "openai" });
    await flushMicrotasks();

    expect(focus.route(CTRL_C)).toBe(false);
    expect(host.hasMountedPanel()).toBe(true);
  });

  it("permission prompt cancels on Ctrl+C, including localOnly prompts", async () => {
    const focus = new StringFocusStack();
    const prompt = new StringViewPermissionPrompt();
    prompt.mount(makeContext(focus));
    cleanups.push(() => prompt.unmount());

    const answer = askPermission({
      toolName: "Bash",
      argsPreview: "echo hi",
      input: { command: "echo hi" },
      rule: "Bash(echo hi)",
      localOnly: true,
    });
    await flushMicrotasks();

    expect(focus.route(CTRL_C)).toBe(true);
    const resolved = await answer;
    expect(resolved.decision).toBe("deny");
  });

  it("ask prompt cancels on Ctrl+C", async () => {
    const focus = new StringFocusStack();
    const ask = new StringViewAskPrompt();
    ask.mount(makeContext(focus));
    cleanups.push(() => ask.unmount());

    const answer = askGroup([
      {
        header: "Choice",
        question: "Pick one?",
        multiSelect: false,
        options: [
          { label: "A", description: "Option A" },
          { label: "B", description: "Option B" },
        ],
      },
    ]);
    await flushMicrotasks();

    expect(focus.route(CTRL_C)).toBe(true);
    expect(await answer).toEqual({ declined: true, reason: "cancel" });
  });

  it("autocomplete and mention menus close on Ctrl+C and propagate prompt handling", async () => {
    const focus = new StringFocusStack();
    const ctx = makeContext(focus);
    const prompt = new StringViewPrompt(() => {});
    const autocomplete = new StringViewAutocomplete(prompt);
    const mentions = new StringViewMentionPicker(prompt, {
      loadFiles: async () => [{ kind: "file", id: "src/index.ts", value: "src/index.ts" }],
      listAgents: () => [],
    });
    prompt.mount(ctx);
    autocomplete.mount(ctx);
    mentions.mount(ctx);
    cleanups.push(() => {
      mentions.unmount();
      autocomplete.unmount();
      prompt.unmount();
    });

    setPromptText("/he");
    expect(focus.current()).toBe(autocomplete);
    expect(focus.route(CTRL_C)).toBe(true);
    expect(prompt.getText()).toBe("");
    expect(focus.route(CTRL_C)).toBe(false);

    setPromptText("@src");
    await flushMicrotasks();
    expect(focus.current()).toBe(mentions);
    expect(focus.route(CTRL_C)).toBe(true);
    expect(prompt.getText()).toBe("");
    expect(focus.route(CTRL_C)).toBe(false);
  });
});
