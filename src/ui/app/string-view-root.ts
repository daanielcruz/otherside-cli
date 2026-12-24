import { subscribe as subscribeBackgroundTasks } from "@/engine/background/tasks/background.ts";
import { subscribeWorkflowTasks } from "@/engine/background/workflows/runtime/store/store.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { letGoOfRemovedSignIns } from "@/engine/session/released-sign-ins.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { type OverlayName, overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { promptStore } from "@/store/prompt/index.ts";
import { clearStopConfirm, stopConfirmStore } from "@/store/stop-confirm/index.ts";
import { transcriptActions } from "@/store/transcript/index.ts";
import { onSubmitRef, runningRef } from "@/store/turn-run/index.ts";
import { isVoiceConversationActive } from "@/store/voice-conversation/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import {
  type CaretPosition,
  type ScrollbackBatch,
  type ScrollbackResize,
  type StringComponent,
  StringContainer,
  type StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { Spacer } from "@/terminal-runtime/string-view/spacer.js";
import {
  activateBackgroundSelection,
  navigateBackgroundRows,
  panelRowKeysForView,
  realignPanelFocus,
  realignPillFocus,
  setPanelRowKeys,
  stopAllRunningAgents,
  stopBackgroundAgentsOnInterrupt,
  stopOrCloseBackgroundSelection,
} from "@/ui/app/background-strip-keys.ts";
import type { StringViewDispatch } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { PromptGate } from "@/ui/app/prompt-gate.ts";
import { redrawSurface } from "@/ui/app/redraw.ts";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { handleVoiceConversationKey } from "@/ui/app/voice/controller.ts";
import { StringViewAskPrompt } from "@/ui/ask/string-view.ts";
import { typedText } from "@/ui/chrome/key-input.ts";
import {
  cycleStringViewPermissionMode,
  seedStringViewBrokerState,
} from "@/ui/chrome/status/string-view-state.ts";
import { StringViewChromeRegion } from "@/ui/chrome/string-view-chrome-region.ts";
import { StringViewProgress } from "@/ui/chrome/string-view-progress.ts";
import { StringViewPromptDock } from "@/ui/chrome/string-view-prompt-dock.ts";
import { StringViewQueue } from "@/ui/chrome/string-view-queue.ts";
import { StringViewRunningAgents } from "@/ui/chrome/string-view-running-agents.ts";
import { StringViewVoicePanel } from "@/ui/chrome/string-view-voice-panel.ts";
import {
  armCtrlXChord,
  CTRL_X_PREFIX,
  continuesCtrlXChord,
  ctrlXChordArmed,
  isCtrlXPrefix,
  releaseCtrlXChord,
  takeCtrlXChord,
} from "@/ui/input/ctrl-x-chord.ts";
import { StringViewAutocomplete } from "@/ui/input/string-view-autocomplete.ts";
import { StringViewMentionPicker } from "@/ui/input/string-view-mention-picker.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.js";
import { voiceCaptureActiveRef } from "@/ui/input/voice-hold.ts";
import { lookupAfterPrefix, lookupKey } from "@/ui/keys/resolver.ts";
import { StringViewPermissionPrompt } from "@/ui/panels/permission/string-view.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { isPortedOverlay } from "@/ui/panels/string-view-registry.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import {
  type DetailedEntriesSource,
  StringViewDetailedTranscript,
} from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.js";
import { transcriptInputAction } from "@/ui/transcript/string-view-transcript-input.ts";

/**
 * Root string-view tree booted under `OTHERSIDE_RENDERER=pitui`. The prompt screen
 * carries the settled transcript above the interactive prompt, the ported footer
 * panels, and the chrome footer; a ported panel opens above the prompt (chrome yields)
 * when its slash command is submitted. `StringViewRoot` swaps the prompt screen for the
 * full-screen detailed reader when it is active. The boot fixture enters through the
 * transcript store so the same subscription path handles later updates. Full slash
 * dispatch (model turns, non-overlay commands) lands later.
 */
export function buildStringViewRoot(
  config: Pick<UserConfig, "verbose"> = {},
  turnDispatch?: StringViewDispatch,
  initialTranscript?: readonly TranscriptEntry[],
  options: { promptOpensLater?: boolean } = {},
): StringViewRoot {
  const promptScreen = new StringContainer();
  // The persisted verbose flag opens the session expanded; the store is the live
  // source so /config applies without a restart.
  dispatch({ type: "view/setVerboseTranscript", verbose: config.verbose === true });
  const transcript = new StringViewTranscript();
  const rewind = turnDispatch?.rewindToTranscriptId;
  const submitTyped = (text: string): void => {
    if (openPortedOverlayFromInput(text, turnDispatch, rewind)) return;
    turnDispatch?.submit(text);
  };
  // A panel that hands the session a command sends it as if it had been typed.
  onSubmitRef.current = async (text) => submitTyped(text);
  const prompt = new StringViewPrompt(
    submitTyped,
    () => openRewindFromEmptyPrompt(rewind),
    turnDispatch?.restoreQueued,
  );
  seedStringViewBrokerState();
  const demoTranscript: readonly TranscriptEntry[] = [
    { id: "u_pitui_demo", kind: "user", text: "oi" },
    {
      id: "a_pitui_demo",
      kind: "assistant",
      text: "Olá! Posso ajudar com **markdown**, `código inline` e listas:\n\n- primeiro item\n- segundo item\n\n```ts\nconst answer = 42;\n```",
    },
    {
      id: "r_pitui_read_demo",
      kind: "tool",
      title: "Read",
      input: JSON.stringify({ file_path: "/workspace/app.ts" }),
      text: "42 lines read from /workspace/app.ts",
      resultMeta: { kind: "read", numLines: 42, startLine: 1, totalLines: 42 },
    },
    {
      id: "r_pitui_bash_demo",
      kind: "tool",
      title: "Bash",
      input: JSON.stringify({ command: "bun test" }),
      text: JSON.stringify({
        stdout: "12 pass\n0 fail\nRan 12 tests across 1 file",
        stderr: "",
        exit_code: 0,
      }),
    },
    {
      id: "thinking_pitui_demo",
      kind: "thinking",
      text: "Checking the **string-view** transcript mapping.",
    },
    {
      id: "system_pitui_demo",
      kind: "system",
      text: "System transcript notice",
    },
    {
      id: "slash_error_pitui_demo",
      kind: "slash_error",
      text: "Example slash-command error",
    },
    {
      id: "skill_pitui_demo",
      kind: "skill",
      text: "Successfully loaded skill",
    },
    {
      id: "compaction_pitui_demo",
      kind: "compaction",
      text: "Compacted conversation",
      filesRead: [{ path: "/workspace/OTHERSIDE.md", numLines: 18 }],
    },
    {
      id: "compact_done_pitui_demo",
      kind: "compact_done",
      text: "Compaction complete",
    },
  ];
  transcriptActions.replace(
    process.env.OTHERSIDE_PITUI_DEMO === "1" ? demoTranscript : (initialTranscript ?? []),
  );
  promptScreen.addChild(new Spacer(1));
  // What the prompt will send next sits under the conversation it joins, above the
  // progress rows of the turn it waits behind.
  promptScreen.addChild(new StringViewQueue());
  promptScreen.addChild(new StringViewProgress());
  promptScreen.addChild(new StringViewVoicePanel());
  const overlayHost = new StringViewOverlayHost();
  promptScreen.addChild(overlayHost);
  promptScreen.addChild(new StringViewPermissionPrompt());
  promptScreen.addChild(new StringViewAskPrompt());
  const promptDock = new StringViewPromptDock();
  promptDock.addChild(prompt);
  promptDock.addChild(new StringViewAutocomplete(prompt));
  promptDock.addChild(new StringViewMentionPicker(prompt));
  promptDock.addChild(new StringViewChromeRegion(turnDispatch?.session.messages));
  // Running agents close the footer, under the status rows.
  promptDock.addChild(new StringViewRunningAgents());
  const promptGate = new PromptGate(promptDock, prompt, options.promptOpensLater !== true);
  promptScreen.addChild(promptGate);
  const agentDocument = new StringViewAgentDocument();
  // Ctrl+O details the conversation on screen: an open agent's document, else the main one.
  const viewed = (): DetailedEntriesSource =>
    agentDocument.isActive() ? agentDocument : transcript;
  const viewedConversation: DetailedEntriesSource = {
    currentEntries: () => viewed().currentEntries(),
    isGrowing: () => viewed().isGrowing(),
  };
  return new StringViewRoot(
    promptScreen,
    prompt,
    transcript,
    new StringViewDetailedTranscript(viewedConversation),
    agentDocument,
    overlayHost,
    turnDispatch?.cancel,
    turnDispatch?.backgroundCurrentTool,
    turnDispatch?.cancelLoop,
    turnDispatch?.sendQueuedNow,
    promptGate,
  );
}

type ScrollbackOwner = "main" | "agent" | "detailed" | "none";

/** Only mounted panels can borrow footer rows or claim the whole screen. */
interface FullscreenPanelSource {
  hasMountedPanel?(): boolean;
  isFullscreen(): boolean;
  render(width: number): string[];
}

export class StringViewRoot implements StringComponent {
  private context: StringViewContext | undefined;
  private scrollbackOwner: ScrollbackOwner = "main";
  /** Row the footer started on in the last render; null while it is not on screen. */
  private promptScreenRow: number | null = null;
  /** Rows clipped off the footer's head in the last render. */
  private footerClippedRowCount = 0;
  private panelUnsubs: (() => void)[] = [];

  constructor(
    private readonly promptScreen: StringComponent,
    private readonly prompt: StringViewPrompt,
    private readonly transcript: StringViewTranscript,
    private readonly detailedTranscript: StringViewDetailedTranscript,
    private readonly agentDocument: StringViewAgentDocument,
    private readonly overlayHost: FullscreenPanelSource,
    private readonly cancelTurn?: () => boolean,
    private readonly backgroundCurrentTool?: () => boolean,
    private readonly cancelLoop?: () => boolean,
    private readonly sendQueuedNow?: () => boolean,
    private readonly promptGate?: PromptGate,
  ) {}

  mount(ctx: StringViewContext): void {
    this.context = ctx;
    // The survivor-follow snapshot belongs to this mount: seed it from the
    // current strip so a fresh root can preserve rows that already existed.
    setPanelRowKeys(panelRowKeysForView());
    this.transcript.mount(ctx);
    this.promptScreen.mount?.(ctx);
    this.detailedTranscript.mount(ctx);
    this.agentDocument.mount(ctx);
    // Panel rows leave on their own schedule — a run finishing, an eviction, an
    // armed confirmation expiring — not only under a key press. Focus follows
    // the rows reactively so the reader is never parked on an empty strip. The
    // pill follows the same way, and also yields when the prompt's line takes its row.
    this.panelUnsubs = [
      subscribeBackgroundTasks(realignPanelFocus),
      subscribeWorkflowTasks(realignPanelFocus),
      stopConfirmStore.subscribe(realignPanelFocus),
      subscribeBackgroundTasks(realignPillFocus),
      promptStore.subscribe(realignPillFocus),
    ];
  }

  unmount(): void {
    for (const unsub of this.panelUnsubs) unsub();
    this.panelUnsubs = [];
    this.agentDocument.unmount();
    this.detailedTranscript.unmount();
    this.promptScreen.unmount?.();
    this.transcript.unmount();
    this.context = undefined;
  }

  render(width: number): string[] {
    this.promptGate?.noteFrame();
    // The detailed transcript keeps its document in scrollback; its live frame is the
    // footer plus any entry still in flight, held to the screen like any live tail.
    if (this.detailedTranscript.isActive()) {
      this.promptScreenRow = null;
      return this.boundedRows(this.detailedTranscript.render(width), 0);
    }
    // A panel claiming the whole frame takes the conversation's rows and the
    // prompt's with it; closing hands both back through the ownership switch.
    if (this.overlayHost.isFullscreen()) {
      this.promptScreenRow = null;
      return this.overlayHost.render(width);
    }
    // The agent document replaces the conversation but keeps the footer: it is a
    // conversation surface of its own, not a full-screen reader.
    const footer = this.boundedFooterRows(width);
    const above = this.agentDocument.isActive()
      ? this.boundedRows(this.agentDocument.render(width), footer.length)
      : this.boundedLiveRows(width, footer.length);
    this.promptScreenRow = above.length;
    return [...above, ...footer];
  }

  /**
   * The height ledger's footer half: a footer alone taller than the screen (a
   * permission panel on a very short terminal) scrolls itself into scrollback
   * and ratchets ghost copies like any oversized frame. Clipping the head keeps
   * the tail, where the actionable rows live — options, prompt, status.
   */
  private boundedFooterRows(width: number): string[] {
    const full = this.promptScreen.render(width);
    const viewportRows = this.context?.terminalRows?.() ?? 0;
    if (viewportRows <= 0 || full.length <= viewportRows) {
      this.footerClippedRowCount = 0;
      return full;
    }
    this.footerClippedRowCount = full.length - viewportRows;
    return full.slice(this.footerClippedRowCount);
  }

  /**
   * The live tail is bounded to the viewport. A frame taller than the screen
   * physically scrolls, freezing still-live rows into scrollback where the next
   * paint draws them again as ghost copies. Clipping from the head keeps the
   * newest rows against the prompt; nothing is lost — clipped content re-enters
   * through the settled path once it stops changing, which is the only road
   * into scrollback.
   */
  private boundedLiveRows(width: number, footerRowCount: number): string[] {
    return this.boundedRows(this.transcript.renderLive(width), footerRowCount);
  }

  private boundedRows(live: string[], footerRowCount: number): string[] {
    const viewportRows = this.context?.terminalRows?.() ?? 0;
    if (viewportRows <= 0) return live;
    const budget = Math.max(0, viewportRows - footerRowCount);
    return live.length > budget ? live.slice(live.length - budget) : live;
  }

  /** The prompt sits inside the footer, so its caret carries the rows above it. */
  caret(width: number): CaretPosition | null {
    const start = this.promptScreenRow;
    if (start === null) return null;
    const own = this.promptScreen.caret?.(width);
    if (own === undefined || own === null) return null;
    // A clipped footer head shifts every remaining row up; a caret that sat on
    // a clipped row has no cell to park on.
    const row = own.row - this.footerClippedRowCount;
    if (row < 0) return null;
    return { row: start + row, column: own.column };
  }

  transientFooter(): boolean {
    return this.scrollbackOwnerNow() === "main" && this.overlayHost.hasMountedPanel?.() === true;
  }

  takeScrollbackBatch(width: number): ScrollbackBatch {
    const owner = this.scrollbackOwnerNow();
    if (owner !== this.scrollbackOwner) {
      this.scrollbackOwner = owner;
      // Surface ownership changed, so the host must establish the incoming history.
      return { mode: "switch", rows: [...this.ownedSnapshot(owner, width)] };
    }
    if (owner === "main") return this.transcript.takeScrollbackBatch(width);
    if (owner === "agent") return this.agentDocument.takeScrollbackBatch(width);
    if (owner === "detailed") return this.detailedTranscript.takeScrollbackBatch(width);
    return { mode: "idle" };
  }

  prepareScrollbackResize(width: number, height: number): ScrollbackResize | undefined {
    if (this.scrollbackOwner !== "main" || this.scrollbackOwnerNow() !== "main") return;
    const resize = this.transcript.prepareScrollbackResize(width, height);
    if (!resize || this.promptScreenRow !== 0 || this.footerClippedRowCount > 0) return resize;
    return { ...resize, dividerCell: Glyph.boxHLine };
  }

  snapshotScrollback(width: number): readonly string[] {
    this.scrollbackOwner = this.scrollbackOwnerNow();
    return this.ownedSnapshot(this.scrollbackOwner, width);
  }

  private ownedSnapshot(owner: ScrollbackOwner, width: number): readonly string[] {
    if (owner === "main") return this.transcript.snapshotScrollback(width);
    if (owner === "agent") return this.agentDocument.snapshotScrollback(width);
    if (owner === "detailed") return this.detailedTranscript.snapshotScrollback(width);
    return [];
  }

  /** Which document's settled history scrolls; a full-screen panel owns none. */
  private scrollbackOwnerNow(): ScrollbackOwner {
    if (this.detailedTranscript.isActive()) return "detailed";
    if (this.overlayHost.isFullscreen()) return "none";
    return this.agentDocument.isActive() ? "agent" : "main";
  }

  /**
   * Puts the prompt on screen once the launch's questions are settled, then types
   * into it what was pressed for it meanwhile, each key routed as if just pressed.
   */
  openPrompt(): void {
    for (const key of this.promptGate?.open() ?? []) {
      if (!this.handleKey(key)) this.context?.currentFocus?.()?.handleKey(key);
    }
  }

  handleKey(key: KeyEventData): boolean {
    if (this.promptGate?.holds(key) === true) return true;
    // Permissions keep the voice strip; the detailed reader and other full-screen panels replace it.
    if (isVoiceConversationActive()) {
      const detailedActive = this.detailedTranscript.isActive();
      const overlayFullscreen = this.overlayHost.isFullscreen();
      const stripVisible = !detailedActive && !overlayFullscreen;
      const currentFocus = this.context?.currentFocus?.();
      const permissionFocused = currentFocus instanceof StringViewPermissionPrompt;
      const promptFocused = currentFocus === this.prompt;
      if (
        handleVoiceConversationKey({
          key,
          stripVisible,
          permissionFocused,
          promptFocused,
        })
      ) {
        return true;
      }
      if (!stripVisible) return false;
    }
    // The full-screen reader and any modal surface (permission prompt, overlays)
    // own input through the focus stack. The root must not steal interruption,
    // mode-cycle, or toggle keys from a surface that currently holds focus —
    // otherwise shift+tab could switch to an auto-approve mode, or Esc could
    // cancel the turn, while a permission request is waiting for its answer.
    if (this.detailedTranscript.isActive()) return false;
    if (this.context?.currentFocus?.() !== this.prompt) return false;
    // An active voice capture owns Escape (cancel, keep the buffer): the key
    // must reach the prompt's hold machine before any cancel ladder here.
    if (key.name === "escape" && voiceCaptureActiveRef.current) return false;
    // Stopping the fleet is a chat-wide gesture: the prefix arms wherever the chat
    // owns the keys, not only on the strip. Ctrl+E finishes the same prefix inside
    // the prompt, so only a key that finishes neither lets the prefix go.
    if (isCtrlXPrefix(key)) {
      armCtrlXChord();
      return true;
    }
    const sendsNow = sendsQueuedNow(key);
    if (ctrlXChordArmed() && !continuesCtrlXChord(key) && !sendsNow) releaseCtrlXChord();
    if (key.ctrl && key.name === "k" && takeCtrlXChord()) {
      stopAllRunningAgents();
      return true;
    }
    // Sending now takes the draft along first, the way Enter would queue it.
    // An open agent document owns the draft and has no leader queue to send.
    if (sendsNow) {
      releaseCtrlXChord();
      this.prompt.submitDraft();
      if (!this.agentDocument.isActive()) this.sendQueuedNow?.();
      return true;
    }
    // Escape steps the reader off the rows first; only the next press moves
    // down the ladder (document close, then turn interrupt).
    if (key.name === "escape" && appStore.getState().view.panelFocused) {
      clearStopConfirm();
      dispatch({ type: "view/setPanelFocused", focused: false });
      return true;
    }
    if (key.name === "escape" && appStore.getState().view.bgPillFocused) {
      dispatch({ type: "view/setBgPillFocused", focused: false });
      return true;
    }
    // Typing on the pill is typing into the prompt: the pill lets go and the text
    // lands there, so the next Enter sends it and the arrows move through it.
    if (appStore.getState().view.bgPillFocused && (key.isPasted || typedText(key).length > 0)) {
      dispatch({ type: "view/setBgPillFocused", focused: false });
      return false;
    }
    // Escape leaves the agent document before it can reach the turn-interrupt ladder.
    if (key.name === "escape" && this.agentDocument.isActive() && this.prompt.isEmpty()) {
      dispatch({ type: "view/setViewingAgent", id: null });
      // Closing the document folds its subtree; the cursor follows its row.
      realignPanelFocus();
      return true;
    }
    // A running main turn takes Escape ahead of a plain draft; Ctrl+C clears the draft first.
    // The guard can already be down while runningRef is still raised during teardown.
    const interruptsTurn = (key.ctrl && key.name === "c") || key.name === "escape";
    if (interruptsTurn) {
      const hasDraft = !this.prompt.isEmpty();
      if (hasDraft && (this.agentDocument.isActive() || this.prompt.ownsDraftInterrupt(key)))
        return false;
      const cancelled = runningRef.current && this.cancelTurn?.() === true;
      if (hasDraft && !cancelled) return false;
      const loopCancelled = this.cancelLoop?.() === true;
      if (cancelled) return true;
      // With no turn to stop, Ctrl+C stops the background agents. The press is
      // still left to the exit ladder, so a second one leaves the session.
      if (key.ctrl && !runningRef.current) stopBackgroundAgentsOnInterrupt();
      if (loopCancelled) return true;
    }
    // The `turn` context is pushed only while a turn runs, and pushed innermost:
    // the same chord moves the caret in the prompt when there is nothing to
    // background, which a context stack says exactly by the context being absent.
    const running = runningRef.current;
    if (running && lookupKey({ key, contexts: ["turn"] }).kind === "action") {
      if (this.backgroundCurrentTool?.()) return true;
    }
    // An emptied history entry still has the draft behind it, so the walk takes the
    // arrows until it is back on the draft; only then may Down step onto the rows.
    const { panelFocused, bgPillFocused } = appStore.getState().view;
    const walkHoldsArrows = this.prompt.isWalkingHistory() && !panelFocused && !bgPillFocused;
    if ((key.name === "up" || key.name === "down") && this.prompt.isEmpty() && !walkHoldsArrows) {
      if (navigateBackgroundRows(key.name)) return true;
    }
    if (key.name === "return" && activateBackgroundSelection()) {
      clearStopConfirm();
      return true;
    }
    if (appStore.getState().view.panelFocused) {
      const stopKey = key.name === "x" && !key.shift && !key.ctrl && !key.meta && !key.isPasted;
      if (stopKey && stopOrCloseBackgroundSelection()) return true;
      if (key.isPasted || typedText(key).length > 0) {
        clearStopConfirm();
        dispatch({ type: "view/setPanelFocused", focused: false });
        return false;
      }
    }
    if (key.shift && key.name === "tab") {
      cycleStringViewPermissionMode();
      return true;
    }
    // Nothing on our side changed, so nothing would repaint on its own: the
    // press is the evidence that what is on screen is not what we think.
    if (key.ctrl && key.name === "l") return redrawSurface();
    if (transcriptInputAction(key, "prompt") !== "toggle-screen") return false;
    dispatch({ type: "view/toggleTranscriptScreen" });
    return true;
  }
}

/**
 * Whether the press is the send-now key: the table's chord after the Ctrl+X prefix
 * the prompt shares, or a single-step chord bound to it.
 */
function sendsQueuedNow(key: KeyEventData): boolean {
  const resolution = ctrlXChordArmed()
    ? lookupAfterPrefix({ prefix: CTRL_X_PREFIX, key, contexts: ["prompt"] })
    : lookupKey({ key, contexts: ["prompt"] });
  return resolution.kind === "action" && resolution.action === "prompt:sendNow";
}

function openRewindFromEmptyPrompt(
  onRewind: StringViewDispatch["rewindToTranscriptId"] | undefined,
): void {
  if (runningRef.current || overlayStore.getState().openStack.length > 0) return;
  openRewindOverlay(onRewind);
}

function openRewindOverlay(onRewind: StringViewDispatch["rewindToTranscriptId"] | undefined): void {
  if (onRewind === undefined) {
    overlayStack.open("rewind");
    return;
  }
  overlayStack.open("rewind", { onRewind });
}

function openResumeOverlay(onResumeSession: StringViewDispatch["resumeSession"] | undefined): void {
  if (onResumeSession === undefined) {
    overlayStack.open("resume");
    return;
  }
  overlayStack.open("resume", { onResumeSession });
}

/**
 * Panels only the app opens, with the payload they answer through; a typed name
 * reaches its command instead of an empty panel.
 */
const APP_OPENED_OVERLAYS: ReadonlySet<OverlayName> = new Set(["error", "quota", "exit"]);

function opensFromTypedName(name: string): name is OverlayName {
  return isPortedOverlay(name) && !APP_OPENED_OVERLAYS.has(name);
}

export function openPortedOverlayFromInput(
  text: string,
  turnDispatch: StringViewDispatch | undefined,
  rewind = turnDispatch?.rewindToTranscriptId,
): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return false;
  const [name = "", ...argParts] = trimmed.slice(1).split(/\s+/);
  if (!opensFromTypedName(name)) return false;
  const args = argParts.join(" ").trim();

  if (name === "config" && (args === "details" || args === "config")) {
    overlayStack.open("config", { initialTab: args });
    return true;
  }
  if (name === "login" && args.length > 0 && isProviderId(args)) {
    openLoginOverlay(turnDispatch, args);
    return true;
  }
  if (args.length > 0) return false;
  if (name === "rewind") {
    openRewindOverlay(rewind);
    return true;
  }
  if (name === "resume") {
    openResumeOverlay(turnDispatch?.resumeSession);
    return true;
  }
  if (name === "login") {
    openLoginOverlay(turnDispatch);
    return true;
  }
  if (name === "logout") {
    overlayStack.open(
      "logout",
      turnDispatch === undefined ? undefined : { broker: turnDispatch.broker },
    );
    return true;
  }
  // Another process may have removed the session's sign-in; the picker lists what holds now.
  if (name === "model" && turnDispatch !== undefined) {
    const { session, broker } = turnDispatch;
    void letGoOfRemovedSignIns(session, broker).catch(() => {});
    overlayStack.open("model", { session, broker });
    return true;
  }
  overlayStack.open(name);
  return true;
}

export function openLoginOverlay(
  turnDispatch: StringViewDispatch | undefined,
  initialProvider?: ProviderId,
): void {
  overlayStack.open(
    "login",
    turnDispatch === undefined
      ? undefined
      : {
          broker: turnDispatch.broker,
          config: turnDispatch.config,
          onConfigChange: turnDispatch.onConfigChange,
          ...(initialProvider !== undefined ? { initialProvider } : {}),
        },
  );
}
