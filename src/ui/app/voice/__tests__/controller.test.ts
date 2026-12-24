import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import stripAnsi from "strip-ansi";
import { closeSessionSignIns, rebindSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { VoiceFrameReader } from "@/engine/providers/anthropic/conversation/wire.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { Session } from "@/engine/session/index.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import {
  type CallListener,
  type CallSignal,
  type ConversationCall,
  type ConversationProvider,
  ConversationRefusal,
} from "@/engine/voice/conversation/contract.ts";
import {
  CONVERSATION_BUSY,
  NEXT_CALL_SETTINGS_NOTICE,
} from "@/engine/voice/conversation-holder.ts";
import { loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import { announceUserSettingSaved } from "@/kernel/config/settings-watch.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import { voiceConversationStore } from "@/store/voice-conversation/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
  type KeyEventData,
} from "@/terminal-runtime/input/key-decoder.ts";
import { StringContainer } from "@/terminal-runtime/string-view/component.ts";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.ts";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import {
  AUDIO_COMPONENT_MISSING,
  CALL_ENDED_LINE,
  CALL_MOVED_LINE,
  CONVERSATION_DECLINED,
  CONVERSATION_STOPPED,
  callStartedLine,
  handleVoiceConversationKey,
  toggleVoiceConversation,
  type VoiceConversationServices,
} from "@/ui/app/voice/controller.ts";
import { StringViewVoiceConversation } from "@/ui/chrome/string-view-voice-conversation.ts";
import { StringViewVoicePanel } from "@/ui/chrome/string-view-voice-panel.ts";
import { ctrlXChordArmed, releaseCtrlXChord, takeCtrlXChord } from "@/ui/input/ctrl-x-chord.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import {
  ensureBindingFile,
  reloadBindings,
  resetBindingsForTests,
} from "@/ui/keys/binding-file.ts";
import { StringViewPermissionPrompt } from "@/ui/panels/permission/string-view.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

beforeAll(() => registerAllProviders());

class ScriptedProvider implements ConversationProvider {
  readonly label = "Codex";
  readonly outgoing = { encoding: "opus" } as const;
  listener: CallListener | null = null;
  closed = false;

  async open(listener: CallListener): Promise<ConversationCall> {
    this.listener = listener;
    return {
      sendAudio: () => {},
      answerWork: () => {},
      close: async () => {
        this.closed = true;
      },
    };
  }

  say(speaker: "user" | "model", turnId: string, text: string, lineId?: string): void {
    this.listener?.onSignal({ kind: "speech", speaker, turnId, text, final: false });
    this.listener?.onSignal({
      kind: "speech",
      speaker,
      turnId,
      text,
      final: true,
      ...(lineId !== undefined ? { lineId } : {}),
    });
  }

  handOver(id: string, text: string, fromLines: readonly string[]): void {
    this.listener?.onSignal({ kind: "work", request: { id, text, fromLines } });
  }
}

let root = "";
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "voice-controller-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  transcriptActions.clear();
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

function host(provider: string) {
  const broker = { read: () => ({ provider, model: "gpt-placeholder", effort: "low" }) };
  return { session: new Session("voice-controller", root), broker: broker as unknown as Broker };
}

async function signIn(): Promise<void> {
  await saveFor("codex", {
    accessToken: "access-placeholder",
    refreshToken: "refresh-placeholder",
    accountId: "account-placeholder",
    expiresAt: Date.now() + 3_600_000,
  });
}

interface Services extends VoiceConversationServices {
  asked: Array<readonly ProviderId[]>;
  opened: ProviderId[];
}

function services(
  provider: ConversationProvider,
  component: FakeAudioComponent | null = new FakeAudioComponent(),
  answer: ProviderId | null = null,
): Services {
  const asked: Array<readonly ProviderId[]> = [];
  const opened: ProviderId[] = [];
  return {
    asked,
    opened,
    parts: async (_host, chosen) => {
      opened.push(chosen);
      return { component, provider, delegate: { run: async () => {} } };
    },
    confirm: async (_session, candidates) => {
      asked.push(candidates);
      return answer;
    },
  };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}

function callNotices(): string[] {
  return getTranscriptEntries()
    .filter((entry) => entry.kind === "compact_done")
    .map((entry) => entry.text);
}

function talk(): string[][] {
  return voiceConversationStore.getState().lines.map((line) => [line.speaker, line.text]);
}

function rows(): string[] {
  return getTranscriptEntries()
    .filter((entry) => entry.kind === "system")
    .map((entry) => entry.text);
}

function decodeKey(raw: string): KeyEventData {
  const [events, state] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, raw);
  const [drained] = decodeTerminalInput(state, null);
  const [key, extra] = [...events, ...drained];
  if (key?.kind !== "key" || extra) throw new Error("Expected one terminal key");
  return key;
}

const CTRL_Q = "\x11";

function pressVoiceKey(raw: string): boolean {
  return handleVoiceConversationKey({
    key: decodeKey(raw),
    stripVisible: true,
    permissionFocused: false,
  });
}

describe("in-call keyboard controls", () => {
  let component: FakeAudioComponent;
  let provider: ScriptedProvider;
  let screen: StringViewRoot;
  let focus: StringFocusStack;
  let overlay: StringViewOverlayHost;

  function press(raw: string): boolean {
    return screen.handleKey(decodeKey(raw));
  }

  beforeEach(async () => {
    await signIn();
    component = new FakeAudioComponent();
    provider = new ScriptedProvider();
    await toggleVoiceConversation(host("codex"), services(provider, component));
    await until(() => voiceConversationStore.getState().state === "listening", "the call");
    const transcript = new StringViewTranscript();
    const prompt = new StringViewPrompt();
    focus = new StringFocusStack();
    focus.push(prompt);
    overlay = new StringViewOverlayHost();
    const footer = new StringContainer();
    footer.addChild(new StringViewVoicePanel());
    footer.addChild(overlay);
    footer.addChild(new StringViewVoiceConversation());
    screen = new StringViewRoot(
      footer,
      prompt,
      transcript,
      new StringViewDetailedTranscript(transcript),
      new StringViewAgentDocument(),
      overlay,
    );
    screen.mount({
      requestRender: () => {},
      pushFocus: (target) => focus.push(target),
      popFocus: (target) => focus.pop(target),
      currentFocus: () => focus.current(),
    });
  });

  afterEach(async () => {
    resetBindingsForTests();
    while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
    const { active, controlsOpen } = voiceConversationStore.getState();
    if (active) {
      if (!controlsOpen) press(CTRL_Q);
      press("x");
    }
    screen.unmount();
    releaseCtrlXChord();
    await until(() => !voiceConversationStore.getState().active, "the call ending");
  });

  it("routes each choice once to the existing call without printing a notice", async () => {
    function choose(letter: string): void {
      expect(press(CTRL_Q)).toBe(true);
      expect(voiceConversationStore.getState().controlsOpen).toBe(true);
      expect(press(letter)).toBe(true);
      expect(voiceConversationStore.getState().controlsOpen).toBe(false);
    }
    choose("m");
    expect(component.io.inputOpen).toBe(false);
    choose("m");
    expect(component.io.inputOpen).toBe(true);
    choose("v");
    expect(voiceConversationStore.getState().lead).toBe("text");
    choose("v");
    expect(voiceConversationStore.getState().lead).toBe("voice");
    const clears = component.io.clears;
    choose("s");
    expect(component.io.clears).toBe(clears + 1);
    expect(getTranscriptEntries().filter((entry) => entry.kind !== "compact_done")).toEqual([]);
    choose("x");
    expect(component.io.stopped).toBe(true);
    await until(() => !voiceConversationStore.getState().active, "the call ending");
    expect(press(CTRL_Q)).toBe(false);
  });

  it("mutes, unmutes and hangs up directly with ctrl+x m and ctrl+x h, including over a permission", async () => {
    expect(press("\x18")).toBe(true);
    expect(press("m")).toBe(true);
    expect(component.io.inputOpen).toBe(false);
    expect(ctrlXChordArmed()).toBe(false);

    focus.push(new StringViewPermissionPrompt());
    expect(press("\x18")).toBe(true);
    expect(press("m")).toBe(true);
    expect(component.io.inputOpen).toBe(true);
    expect(ctrlXChordArmed()).toBe(false);

    expect(press("\x18")).toBe(true);
    expect(press("1")).toBe(false);
    expect(ctrlXChordArmed()).toBe(false);

    expect(press("\x18")).toBe(true);
    expect(press("h")).toBe(true);
    expect(component.io.stopped).toBe(true);
    await until(() => !voiceConversationStore.getState().active, "the call ending");
  });

  it("toggles the card with ctrl+t and leaves ctrl+x t unbound", () => {
    provider.say("user", "turn_user_1", "Can you hear me?");
    expect(frame()).toContain("you        Can you hear me?");
    expect(press("\x14")).toBe(true);
    expect(voiceConversationStore.getState().panelVisible).toBe(false);
    expect(frame()).not.toContain("Can you hear me?");
    expect(press("\x14")).toBe(true);
    expect(frame()).toContain("you        Can you hear me?");

    expect(press("\x18")).toBe(true);
    expect(press("t")).toBe(false);
    expect(overlayStore.getState().openStack).toEqual([]);
  });

  it("accepts held Ctrl and uppercase continuations for mute and hang up", async () => {
    provider.say("user", "turn_user_1", "Testing chords");

    // ctrl+x ctrl+m (CSI-u), ctrl+x \r (legacy 0x0d), ctrl+x M, and Ctrl+Shift+X m
    for (const [prefix, continuation, expectedOpen] of [
      ["\x18", "\x1b[109;5u", false],
      ["\x18", "\r", true],
      ["\x18", "M", false],
      ["\x1b[88;6u", "m", true],
    ] as const) {
      expect(press(prefix)).toBe(true);
      expect(press(continuation)).toBe(true);
      expect(component.io.inputOpen).toBe(expectedOpen);
      expect(ctrlXChordArmed()).toBe(false);
    }

    // ctrl+x H, ctrl+x ctrl+h (legacy 0x08), and CSI-u ctrl+h all hang up.
    expect(press("\x18")).toBe(true);
    expect(press("\b")).toBe(true);
    expect(component.io.stopped).toBe(true);
    expect(ctrlXChordArmed()).toBe(false);
    await until(() => !voiceConversationStore.getState().active, "the call ending");
  });

  it("hangs up with CSI-u ctrl+h and uppercase H after ctrl+x", async () => {
    expect(press("\x18")).toBe(true);
    expect(press("\x1b[104;5u")).toBe(true);
    expect(component.io.stopped).toBe(true);
    await until(() => !voiceConversationStore.getState().active, "the call ending");

    provider = new ScriptedProvider();
    component = new FakeAudioComponent();
    await toggleVoiceConversation(host("codex"), services(provider, component));
    await until(() => voiceConversationStore.getState().state === "listening", "the second call");

    expect(press("\x18")).toBe(true);
    expect(press("H")).toBe(true);
    expect(component.io.stopped).toBe(true);
    await until(() => !voiceConversationStore.getState().active, "the second call ending");
  });

  it("releases ctrl+x on unmatched keys so ctrl+e never opens external editor, while preserving prompt ctrl+x chords", () => {
    // Prompt focused: ctrl+x + bad key releases the prefix before a subsequent ctrl+e.
    expect(press("\x18")).toBe(true);
    expect(press("z")).toBe(false);
    expect(ctrlXChordArmed()).toBe(false);
    expect(press("\x05")).toBe(false);
    expect(takeCtrlXChord()).toBe(false);

    // Non-prompt overlay focused: unmatched key and ctrl+e both release ctrl+x.
    overlayStack.open("help");
    expect(press("\x18")).toBe(true);
    expect(press("\x05")).toBe(false);
    expect(ctrlXChordArmed()).toBe(false);
    overlayStack.closeTop();

    // Prompt focused: real ctrl+x ctrl+e stays armed for the prompt to claim.
    expect(press("\x18")).toBe(true);
    expect(press("\x05")).toBe(false);
    expect(ctrlXChordArmed()).toBe(true);
    expect(takeCtrlXChord()).toBe(true);
  });

  it("keeps a new partial visible when the preceding utterance finishes late", () => {
    const say = (turnId: string, text: string, final: boolean) =>
      provider.listener?.onSignal({ kind: "speech", speaker: "user", turnId, text, final });
    say("one", "Same start", false);
    say("two", "Same start", false);
    say("one", "First question", true);
    expect(frame()).toContain("First question");
    expect(frame()).toContain("Same start");
    say("two", "Second question", true);
    expect(frame()).not.toContain("Same start");
    expect(talk()).toEqual([
      ["user", "First question"],
      ["user", "Second question"],
    ]);
  });

  it("shows finished and forming speech in the regular detailed chat even with the card hidden", () => {
    provider.say("user", "one", "First question");
    expect(press("\x14")).toBe(true);
    expect(press("\x0f")).toBe(true);
    try {
      const detailed = () =>
        stripAnsi([...screen.snapshotScrollback(100), ...screen.render(100)].join("\n"));
      expect(detailed()).toContain("User (voice): First question");
      provider.listener?.onSignal({
        kind: "speech",
        speaker: "model",
        turnId: "two",
        text: "Answer in progress",
        final: false,
      });
      expect(detailed()).toContain("Codex (voice): Answer in progress");
      provider.say("model", "two", "Finished answer");
      expect(detailed()).toContain("Codex (voice): Finished answer");
      expect(detailed()).not.toContain("Answer in progress");
    } finally {
      routeToFocus("\x0f");
    }
    expect(voiceConversationStore.getState().panelVisible).toBe(false);
    expect(frame()).not.toContain("Finished answer");
  });

  it("shows ctrl+t to show in the status row while the card is hidden, and removes it when restored", () => {
    provider.say("user", "turn_user_1", "Hide me");
    expect(frame()).not.toContain("ctrl+t to show");
    expect(press("\x14")).toBe(true);
    expect(frame()).not.toContain("Hide me");
    expect(frame()).toContain("ctrl+t to show");
    expect(press("\x14")).toBe(true);
    expect(frame()).toContain("Hide me");
    expect(frame()).not.toContain("ctrl+t to show");
  });

  function routeToFocus(raw: string): void {
    const key = decodeKey(raw);
    expect(screen.handleKey(key)).toBe(false);
    expect(focus.route(key)).toBe(true);
  }

  function frame(): string {
    return stripAnsi(screen.render(100).join("\n"));
  }

  it("gives the detailed reader every key and returns with controls closed", () => {
    const ctrlO = "\x0f";
    try {
      for (const exit of [ctrlO, "\x1b"]) {
        expect(press(CTRL_Q)).toBe(true);
        expect(frame()).toContain("m mute");
        expect(press(ctrlO)).toBe(true);
        expect(focus.current()).toBeInstanceOf(StringViewDetailedTranscript);
        expect(frame()).not.toContain("✔ Call");
        expect(voiceConversationStore.getState().controlsOpen).toBe(false);
        routeToFocus(CTRL_Q);
        expect(voiceConversationStore.getState().controlsOpen).toBe(false);
        routeToFocus("x");
        routeToFocus(exit);
        expect(frame()).toContain("ctrl+x m to mute");
        expect(press("m")).toBe(false);
      }
    } finally {
      if (appStore.getState().view.transcriptScreen === "detailed") {
        dispatch({ type: "view/exitTranscriptScreen" });
      }
    }
  });

  it("leaves full-screen panel keys alone, even when the panel opens over controls", () => {
    const previous = overlayStore.getState();
    try {
      expect(press(CTRL_Q)).toBe(true);
      overlayStack.open("workflows", { initialDetailItemId: "fixture" });
      expect(overlay.isFullscreen()).toBe(true);
      expect(frame()).not.toContain("✔ Call");
      expect(voiceConversationStore.getState().controlsOpen).toBe(false);
      routeToFocus(CTRL_Q);
      expect(voiceConversationStore.getState().controlsOpen).toBe(false);
      routeToFocus("x");
      routeToFocus("\x1b");
      expect(overlay.isFullscreen()).toBe(false);
      expect(frame()).toContain("ctrl+x m to mute");
      expect(press("x")).toBe(false);
      expect(press(CTRL_Q)).toBe(true);
      expect(frame()).toContain("m mute");
    } finally {
      overlayStore.setState(() => previous);
    }
  });

  it("passes paste to the prompt but isolates a permission behind open controls", () => {
    const pastes = ["x", "1", "m", "a note\nwith two lines", CTRL_Q].map(
      (text) => `\x1b[200~${text}\x1b[201~`,
    );
    for (const paste of pastes) expect(press(paste)).toBe(false);
    expect(press(CTRL_Q)).toBe(true);
    for (const paste of pastes) expect(press(paste)).toBe(false);
    focus.push(new StringViewPermissionPrompt());
    for (const paste of pastes) expect(press(paste)).toBe(true);
    expect(voiceConversationStore.getState()).toMatchObject({ controlsOpen: true, muted: false });
    expect(component.io.stopped).toBe(false);
    expect(press("\x1b")).toBe(true);
    expect(press(pastes[0]!)).toBe(false);
  });

  it("leaves ordinary typing and modified shortcuts to the prompt", () => {
    for (const raw of ["m", "v", "s", "x", "q", "µ", "\x13", "\x16"])
      expect(press(raw)).toBe(false);
    expect(press("\x18")).toBe(true);
    expect(ctrlXChordArmed()).toBe(true);
    expect(press(CTRL_Q)).toBe(true);
    expect(ctrlXChordArmed()).toBe(false);
    expect(press("\x13")).toBe(false);
    expect(press("\x16")).toBe(false);
    expect(voiceConversationStore.getState().controlsOpen).toBe(true);
    expect(press("\x1b")).toBe(true);
    expect(voiceConversationStore.getState().controlsOpen).toBe(false);
    expect(press("x")).toBe(false);
  });

  it("takes controls ahead of permission focus, never forwarding a choice or cancellation", () => {
    focus.push(new StringViewPermissionPrompt());
    expect(press(CTRL_Q)).toBe(true);
    provider.say("user", "spoken", "1");
    for (const raw of ["1", "\r", "\n", "\x1b[Z", "y"]) {
      expect(press(raw)).toBe(true);
      expect(voiceConversationStore.getState().controlsOpen).toBe(true);
    }
    expect(press("m")).toBe(true);
    expect(component.io.inputOpen).toBe(false);
    for (const cancel of [CTRL_Q, "\x1b"]) {
      expect(press(CTRL_Q)).toBe(true);
      expect(press(cancel)).toBe(true);
      expect(voiceConversationStore.getState().controlsOpen).toBe(false);
    }
    expect(press("\r")).toBe(false);
  });

  it("reads the same remapped keys as the strip and honors direct voice bindings", () => {
    const bindings = [
      {
        context: "voice",
        bindings: {
          "ctrl+q": null,
          "ctrl+x m": null,
          "meta+j": "voice:toggleControls",
          "meta+m": "voice:toggleMicrophone",
        },
      },
      { context: "voiceControls", bindings: { m: null, a: "voice:toggleMicrophone" } },
    ];
    writeFileSync(ensureBindingFile().path, JSON.stringify({ bindings }));
    expect(reloadBindings().problems).toEqual([]);
    const strip = new StringViewVoiceConversation();
    expect(stripAnsi(strip.render(120).join(" "))).toContain("meta+m to mute");
    expect(stripAnsi(strip.render(120).join(" "))).not.toContain("meta+j controls");
    expect(press(CTRL_Q)).toBe(false);
    expect(press("\x1bj")).toBe(true);
    expect(stripAnsi(strip.render(120).join(" "))).toContain("a mute");
    expect(press("a")).toBe(true);
    expect(component.io.inputOpen).toBe(false);
    expect(press("\x1bm")).toBe(true);
    expect(component.io.inputOpen).toBe(true);
  });

  it("drops open controls when the call ends elsewhere", async () => {
    expect(press(CTRL_Q)).toBe(true);
    await toggleVoiceConversation(host("codex"), services(provider, component));
    await until(() => !voiceConversationStore.getState().active, "the call ending");
    expect(voiceConversationStore.getState().controlsOpen).toBe(false);
    expect(press("m")).toBe(false);
    expect(new StringViewVoiceConversation().render(80)).toEqual([]);
  });
});

describe("/voice", () => {
  it("says which providers could hold one when none signed in can, and when audio is missing", async () => {
    const message = await toggleVoiceConversation(host("codex"), services(new ScriptedProvider()));
    const names = message?.match(/^Spoken conversation needs (\w+), (\w+), or (\w+) signed in\.$/);
    expect(names?.slice(1).sort()).toEqual(["Anthropic", "Antigravity", "Codex"]);
    await signIn();
    expect(
      await toggleVoiceConversation(host("codex"), services(new ScriptedProvider(), null)),
    ).toBe(AUDIO_COMPONENT_MISSING);
    expect(voiceConversationStore.getState().active).toBe(false);
  });

  it("asks once on another provider's session, saves only a confirmed choice, then asks no more", async () => {
    await signIn();
    const declined = services(new ScriptedProvider(), new FakeAudioComponent(), null);
    expect(await toggleVoiceConversation(host("anthropic"), declined)).toBe(CONVERSATION_DECLINED);
    expect(declined.asked).toEqual([["codex"]]);
    expect(declined.opened).toEqual([]);
    expect(loadConfigSync().jobs?.voiceConversation).toBeUndefined();

    const confirmed = services(new ScriptedProvider(), new FakeAudioComponent(), "codex");
    await toggleVoiceConversation(host("anthropic"), confirmed);
    expect(confirmed.asked).toEqual([["codex"]]);
    expect(confirmed.opened).toEqual(["codex"]);
    expect(loadConfigSync().jobs?.voiceConversation).toEqual(["session", "codex"]);
    expect(await toggleVoiceConversation(host("anthropic"), confirmed)).toBeNull();

    const later = services(new ScriptedProvider());
    await toggleVoiceConversation(host("anthropic"), later);
    expect(later.asked).toEqual([]);
    expect(later.opened).toEqual(["codex"]);
    await toggleVoiceConversation(host("anthropic"), later);
  });

  it("shows the call row as soon as the command runs, before the call is opened", async () => {
    await signIn();
    const provider = new ScriptedProvider();
    const base = services(provider, new FakeAudioComponent());
    let release: () => void = () => {};
    const opening = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: VoiceConversationServices = {
      ...base,
      parts: async (host, chosen) => {
        await opening;
        return base.parts(host, chosen);
      },
    };
    const started = toggleVoiceConversation(host("codex"), slow);
    await until(() => voiceConversationStore.getState().active, "the call row");
    expect(voiceConversationStore.getState().state).toBe("connecting");
    release();
    expect(await started).toBeNull();
    await until(() => voiceConversationStore.getState().state === "listening", "the call");
    await toggleVoiceConversation(host("codex"), slow);
  });

  it("takes the call row away when no call can start", async () => {
    const started = await toggleVoiceConversation(
      host("codex"),
      services(new ScriptedProvider(), null),
    );
    expect(started).not.toBeNull();
    expect(voiceConversationStore.getState().active).toBe(false);
  });

  it("keeps every spoken line in the panel when some become work, and none in the history", async () => {
    await signIn();
    const provider = new ScriptedProvider();
    const submitted: string[] = [];
    const base = services(provider, new FakeAudioComponent());
    const withWork: VoiceConversationServices = {
      ...base,
      parts: async (session, chosen) => ({
        ...(await base.parts(session, chosen)),
        delegate: {
          run: async (request) => {
            submitted.push(request.text);
          },
        },
      }),
    };
    await toggleVoiceConversation(host("codex"), withWork);
    await until(() => voiceConversationStore.getState().state === "listening", "the call");
    provider.say("user", "turn_user_1", "Can you hear me?", "line-1");
    provider.say("model", "turn_model_1", "Yes.");
    provider.say("user", "turn_user_2", "Create a notes file", "line-2");
    provider.say("user", "turn_user_3", "with the word hello", "line-3");
    provider.handOver("work-1", "Create notes.txt with the word hello.", ["line-2", "line-3"]);
    await until(() => submitted.length === 1, "the work");
    expect(talk()).toEqual([
      ["user", "Can you hear me?"],
      ["model", "Yes."],
      ["user", "Create a notes file"],
      ["user", "with the word hello"],
    ]);
    expect(getTranscriptEntries().filter((entry) => entry.kind === "voice_line")).toHaveLength(4);
    await toggleVoiceConversation(host("codex"), withWork);
  });

  it("draws a refused call as an error row, never as a started call", async () => {
    await signIn();
    const provider = new ScriptedProvider();
    provider.open = async () => {
      throw new ConversationRefusal("Codex refused voice for this sign-in.");
    };
    const started = await toggleVoiceConversation(
      host("codex"),
      services(provider, new FakeAudioComponent()),
    );
    expect(started).toBeNull();
    await until(() => !voiceConversationStore.getState().active, "the refusal");
    await until(
      () => getTranscriptEntries().some((entry) => entry.kind === "api_error"),
      "the error row",
    );
    expect(getTranscriptEntries().map((entry) => [entry.kind, entry.text])).toEqual([
      ["api_error", "Codex refused voice for this sign-in."],
    ]);
  });

  it("shows the conversation on the status row, keeps what was said, and ends at once", async () => {
    await signIn();
    const provider = new ScriptedProvider();
    const component = new FakeAudioComponent();
    const session = host("codex");
    const started = await toggleVoiceConversation(session, services(provider, component));
    expect(started).toBeNull();
    await until(() => voiceConversationStore.getState().state === "listening", "the call");
    expect(voiceConversationStore.getState()).toMatchObject({
      active: true,
      provider: "Codex",
      microphoneOpen: true,
      muted: false,
      lead: "voice",
    });

    expect(rows()).toEqual([]);
    expect(callNotices()).toEqual([callStartedLine("Codex")]);
    provider.say("user", "turn_user_1", "Hello there");
    provider.say("model", "turn_model_1", "Hi, how can I help?");
    expect(
      getTranscriptEntries()
        .filter((entry) => entry.kind !== "voice_line")
        .map((entry) => [entry.kind, entry.text]),
    ).toEqual([["compact_done", callStartedLine("Codex")]]);
    expect(talk()).toEqual([
      ["user", "Hello there"],
      ["model", "Hi, how can I help?"],
    ]);

    expect(pressVoiceKey(CTRL_Q)).toBe(true);
    expect(pressVoiceKey("v")).toBe(true);
    provider.say("model", "turn_model_2", "Printed while text leads.");
    expect(talk().at(-1)).toEqual(["model", "Printed while text leads."]);
    provider.say("user", "turn_user_2", "Typed lead hears me too.");
    expect(talk().at(-1)).toEqual(["user", "Typed lead hears me too."]);

    expect(pressVoiceKey(CTRL_Q)).toBe(true);
    expect(pressVoiceKey("m")).toBe(true);
    expect(component.io.inputOpen).toBe(false);
    expect(voiceConversationStore.getState()).toMatchObject({ microphoneOpen: false, muted: true });

    expect(pressVoiceKey(CTRL_Q)).toBe(true);
    expect(pressVoiceKey("x")).toBe(true);
    expect(component.io.stopped).toBe(true);
    await until(() => !voiceConversationStore.getState().active, "the row going away");
    await until(
      () =>
        session.session.records.some(
          (record) => record.type === "attachment" && record.attachment.type === "voice_chat",
        ),
      "the transcript on record",
    );
    expect(rows()).not.toContain(CONVERSATION_STOPPED);
    await until(() => callNotices().includes(CALL_ENDED_LINE), "the end of the call");
    expect(rows().some((text) => /voice chat/.test(text))).toBe(false);
    expect(getTranscriptEntries().some((entry) => entry.kind === "voice_chat")).toBe(false);
    expect(
      getTranscriptEntries()
        .filter((entry) => entry.kind !== "voice_line")
        .map((entry) => [entry.kind, entry.text]),
    ).toEqual([
      ["compact_done", callStartedLine("Codex")],
      ["compact_done", CALL_ENDED_LINE],
    ]);
    expect(
      getTranscriptEntries()
        .filter((entry) => entry.kind === "voice_line")
        .map((entry) => entry.text),
    ).toEqual([
      "Hello there",
      "Hi, how can I help?",
      "Printed while text leads.",
      "Typed lead hears me too.",
    ]);
    const saved = session.session.records.find(
      (record) => record.type === "attachment" && record.attachment.type === "voice_chat",
    );
    expect(saved?.type === "attachment" ? saved.attachment : undefined).toMatchObject({
      provider: "Codex",
      cause: "stopped",
      lines: [
        { speaker: "user", text: "Hello there" },
        { speaker: "model", text: "Hi, how can I help?" },
        { speaker: "model", text: "Printed while text leads." },
        { speaker: "user", text: "Typed lead hears me too." },
      ],
    });
    expect(provider.closed).toBe(true);
    expect(pressVoiceKey(CTRL_Q)).toBe(false);
    expect(pressVoiceKey("x")).toBe(false);
  });
});

function saveSettings(patch: Partial<UserConfig>): void {
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ ...loadConfigSync(), ...patch }),
  );
  for (const key of Object.keys(patch)) announceUserSettingSaved(key);
}

describe("settings saved while a call runs", () => {
  async function call(component: FakeAudioComponent): Promise<ScriptedProvider> {
    await signIn();
    const provider = new ScriptedProvider();
    await toggleVoiceConversation(host("codex"), services(provider, component));
    await until(() => voiceConversationStore.getState().state === "listening", "the call");
    return provider;
  }

  async function hangUp(provider: ScriptedProvider): Promise<void> {
    await toggleVoiceConversation(host("codex"), services(provider));
    await until(() => !voiceConversationStore.getState().active, "the end of the call");
  }

  it("moves to a new speaker and speed without a word, and tells once what waits for the next call", async () => {
    const component = new FakeAudioComponent();
    const provider = await call(component);
    saveSettings({ voiceOutputDevice: "output-headset", voiceSpeed: 1.5 });
    await until(() => component.io.request.output === "output-headset", "the move");
    expect(callNotices()).toEqual([callStartedLine("Codex")]);

    saveSettings({ voiceDuplex: "half" });
    saveSettings({ voiceInputDevice: "input-headset" });
    await until(() => component.io.request.input === "input-headset", "the second move");
    expect(callNotices()).toEqual([callStartedLine("Codex"), NEXT_CALL_SETTINGS_NOTICE]);
    expect(component.opened.filter((io) => !io.stopped)).toHaveLength(1);
    await hangUp(provider);
  });

  it("says which speaker the call stays on when the new one will not open", async () => {
    const component = new FakeAudioComponent({ refusedDevices: ["output-headset"] });
    const provider = await call(component);
    saveSettings({ voiceOutputDevice: "output-headset" });
    const stayed = "The new speaker could not be opened; staying on Built-in Speakers.";
    await until(() => callNotices().includes(stayed), "the notice");
    expect(component.io.request.output).toBeUndefined();
    await hangUp(provider);
  });
});

function limitSignal(status: string, resetsInSeconds?: number): CallSignal {
  const limit = {
    type: status,
    ...(resetsInSeconds === undefined
      ? {}
      : { resetsAt: Math.floor(Date.now() / 1000) + resetsInSeconds }),
  };
  const frame = new VoiceFrameReader().read(
    JSON.stringify({
      type: "message_sse",
      event: { type: "message_limit", data: { message_limit: limit } },
    }),
  );
  if (frame.kind !== "signal") throw new Error("Expected a usage signal");
  return frame.signal;
}

function errorRows(): string[] {
  return getTranscriptEntries()
    .filter((entry) => entry.kind === "api_error")
    .map((entry) => entry.text);
}

describe("a call that reaches the voice's usage limit", () => {
  let provider: ScriptedProvider;

  beforeEach(async () => {
    await signIn();
    provider = new ScriptedProvider();
    await toggleVoiceConversation(host("codex"), services(provider, new FakeAudioComponent()));
    await until(() => voiceConversationStore.getState().state === "listening", "the call");
  });

  afterEach(async () => {
    if (voiceConversationStore.getState().active) {
      await toggleVoiceConversation(host("codex"), services(provider));
    }
    await until(() => !voiceConversationStore.getState().active, "the call ending");
  });

  it("shows one error row with the reset time, however many times the limit is reported", () => {
    provider.listener?.onSignal(limitSignal("exceeded_limit", 3_600));
    provider.listener?.onSignal(limitSignal("exceeded_limit", 3_600));
    expect(errorRows()).toHaveLength(1);
    expect(errorRows()[0]).toMatch(/^Codex voice reached its usage limit\. Resets .+\.$/);
    expect(callNotices()).toEqual([callStartedLine("Codex")]);
  });

  it("says no reset time when the voice service names none", () => {
    provider.listener?.onSignal(limitSignal("exceeded_limit"));
    expect(errorRows()).toEqual(["Codex voice reached its usage limit."]);
  });

  it("shows nothing for a usage report that is not a limit", () => {
    provider.listener?.onSignal(limitSignal("within_limit", 3_600));
    provider.listener?.onSignal(limitSignal("approaching_limit", 3_600));
    provider.listener?.onSignal({
      kind: "usage",
      usage: { audioMilliseconds: 4_000, limit: null },
    });
    expect(errorRows()).toEqual([]);
    expect(callNotices()).toEqual([callStartedLine("Codex")]);
  });

  it("ends with a line that names the limit and its reset time instead of the plain one", async () => {
    provider.listener?.onSignal(limitSignal("exceeded_limit", 3_600));
    provider.listener?.onClosed("The voice service closed the call.");
    await until(() => !voiceConversationStore.getState().active, "the call ending");
    await until(() => callNotices().length === 2, "the ending line");
    expect(callNotices()[1]).toMatch(/^Ended the call: usage limit reached\. Resets .+\.$/);
    expect(errorRows()).toHaveLength(1);
  });

  it("ends with the limit line when the user hangs up after the limit", async () => {
    provider.listener?.onSignal(limitSignal("exceeded_limit"));
    await toggleVoiceConversation(host("codex"), services(provider));
    await until(() => callNotices().length === 2, "the ending line");
    expect(callNotices()[1]).toBe("Ended the call: usage limit reached.");
  });
});

describe("a call that follows the session's sign-in", () => {
  let afterSwitch: ScriptedProvider;
  let components: FakeAudioComponent[];
  let opened: ScriptedProvider[];
  let session: ReturnType<typeof host>;
  let reopening: Promise<void> | null;
  let failure: Error | null;
  let moveServices: Services;

  function switchSignIn(provider: string, id: string | null): void {
    const signIns = { ...session.session.signIns };
    if (id === null) delete signIns[provider];
    else signIns[provider] = id;
    session.session.signIns = signIns;
    rebindSessionSignIns(session.session.id, session.session);
  }

  beforeEach(async () => {
    await signIn();
    components = [];
    opened = [];
    reopening = null;
    failure = null;
    const providers = [new ScriptedProvider(), new ScriptedProvider()];
    afterSwitch = providers[1] ?? new ScriptedProvider();
    session = host("codex");
    moveServices = {
      ...services(new ScriptedProvider()),
      parts: async () => {
        if (failure) throw failure;
        if (reopening) await reopening;
        const component = new FakeAudioComponent();
        const provider = providers[opened.length] ?? new ScriptedProvider();
        components.push(component);
        opened.push(provider);
        return { component, provider, delegate: { run: async () => {} } };
      },
    };
    await toggleVoiceConversation(session, moveServices);
    await until(() => voiceConversationStore.getState().state === "listening", "the call");
  });

  afterEach(async () => {
    if (voiceConversationStore.getState().active) {
      await toggleVoiceConversation(session, moveServices);
    }
    await until(() => !voiceConversationStore.getState().active, "the call ending");
    closeSessionSignIns(session.session.id);
  });

  it("closes the call and opens it again on the new sign-in, keeping the talk", async () => {
    opened[0]?.say("user", "turn_user_1", "Can you hear me?");
    switchSignIn("codex", "sign-in-2");
    expect(voiceConversationStore.getState()).toMatchObject({ active: true, state: "connecting" });
    expect(talk()).toEqual([["user", "Can you hear me?"]]);
    await until(
      () => voiceConversationStore.getState().state === "listening" && opened.length === 2,
      "the call on the new sign-in",
    );
    expect(opened[0]?.closed).toBe(true);
    expect(components[0]?.io.stopped).toBe(true);
    expect(components[1]?.io.stopped).toBe(false);
    expect(talk()).toEqual([["user", "Can you hear me?"]]);
    expect(callNotices()).toEqual([callStartedLine("Codex"), CALL_MOVED_LINE]);
    expect(errorRows()).toEqual([]);
  });

  it("starts the usage limit over for the call on the new sign-in", async () => {
    opened[0]?.listener?.onSignal(limitSignal("exceeded_limit"));
    switchSignIn("codex", "sign-in-2");
    await until(
      () => opened.length === 2 && voiceConversationStore.getState().state === "listening",
      "the new call",
    );
    opened[1]?.listener?.onSignal(limitSignal("exceeded_limit"));
    expect(errorRows()).toEqual([
      "Codex voice reached its usage limit.",
      "Codex voice reached its usage limit.",
    ]);
  });

  it("does nothing for another provider's sign-in or for the same sign-in again", async () => {
    switchSignIn("anthropic", "sign-in-9");
    await Bun.sleep(30);
    expect(opened).toHaveLength(1);
    rebindSessionSignIns(session.session.id, session.session);
    await Bun.sleep(30);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.closed).toBe(false);
    expect(callNotices()).toEqual([callStartedLine("Codex")]);
  });

  it("ends with the failure row when the call cannot open on the new sign-in", async () => {
    failure = new Error("This session's Codex sign-in has expired.");
    switchSignIn("codex", "sign-in-2");
    await until(() => !voiceConversationStore.getState().active, "the call ending");
    expect(errorRows()).toEqual(["This session's Codex sign-in has expired."]);
    expect(callNotices()).toEqual([callStartedLine("Codex")]);
    expect(opened[0]?.closed).toBe(true);
  });

  it("ends with the failure row when the voice refuses the call on the new sign-in", async () => {
    afterSwitch.open = async () => {
      throw new ConversationRefusal("Codex refused voice for this sign-in.");
    };
    switchSignIn("codex", "sign-in-2");
    await until(() => !voiceConversationStore.getState().active, "the call ending");
    expect(errorRows()).toEqual(["Codex refused voice for this sign-in."]);
  });

  it("answers a second start with the busy line while the call is moving", async () => {
    const gate = Promise.withResolvers<void>();
    reopening = gate.promise;
    switchSignIn("codex", "sign-in-2");
    expect(await toggleVoiceConversation(session, moveServices)).toBe(CONVERSATION_BUSY);
    gate.resolve();
    await until(() => opened.length === 2, "the call on the new sign-in");
  });
});
