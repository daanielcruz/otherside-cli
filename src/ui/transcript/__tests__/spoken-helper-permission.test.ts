import { afterEach, beforeEach, expect, it } from "bun:test";
import {
  type BackgroundTask,
  clear as clearTasks,
  completeAction,
  resetEmitThrottleForTests,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { answer, ask, clear, PermissionResults, peek } from "@/kernel/channels/permission.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { startPermissionQueueSubscriber } from "@/store/subscribers/permission-queue.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";
import {
  exchangeRecords,
  finishHelper,
  HELPER_TITLE,
  liveOutcomeTurn,
  liveRequestTurn,
  notificationOf,
  REASONING,
  startHelper,
  startHelperRead,
} from "./spoken-exchange-fixture.ts";

const WIDTH = 80;
const initialState = appStore.getState();
let view: StringViewTranscript;
let task: BackgroundTask;
let read: ReturnType<typeof startHelperRead>;
let unsubscribe: () => void;
let renders: number;
const context = {
  requestRender: () => {
    renders++;
  },
  pushFocus: () => {},
  popFocus: () => {},
};

beforeEach(() => {
  renders = 0;
  unsubscribe = startPermissionQueueSubscriber();
  task = startHelper();
  read = startHelperRead(task);
  transcriptActions.replace(liveRequestTurn());
  view = new StringViewTranscript();
  view.mount(context);
});

afterEach(() => {
  view.unmount();
  clear();
  unsubscribe();
  clearTasks();
  resetEmitThrottleForTests();
  emitQueue._resetForTests();
  transcriptActions.clear();
  appStore.setState(() => initialState);
});

function helperRows(rows: readonly string[]) {
  return rows.map(stripAnsi).filter((row) => row.includes(HELPER_TITLE));
}

it("repaints the same live helper on permission arrival and answer without replaying scrollback", async () => {
  const entries = getTranscriptEntries();
  const running = view.render(WIDTH);
  view.takeScrollbackBatch(WIDTH);
  const before = renders;
  const result = ask(read);
  expect(renders).toBeGreaterThan(before);
  expect(helperRows(view.renderLive(WIDTH))).toEqual([`  ○ ${HELPER_TITLE} · needs you`]);
  expect(view.render(WIDTH)).toHaveLength(running.length);
  expect(view.takeScrollbackBatch(WIDTH)).toEqual({ mode: "idle" });
  expect(helperRows(view.snapshotScrollback(60))).toEqual([]);
  expect(helperRows(view.renderLive(60))).toEqual([`  ○ ${HELPER_TITLE} · needs you`]);

  const waiting = renders;
  const decision = PermissionResults.allow("read it");
  expect(answer(peek()!.id, decision)).toBe(true);
  expect(renders).toBeGreaterThan(waiting);
  expect(view.render(WIDTH)).toEqual(running);
  expect(view.takeScrollbackBatch(60)).toEqual({ mode: "idle" });
  expect(helperRows(view.renderLive(60))).toEqual([`  ○ ${HELPER_TITLE} · running`]);
  expect(getTranscriptEntries()).toBe(entries);
  expect(await result).toEqual(decision);
});

it("matches the active action behind a main prompt, not its name, sibling or launch id", async () => {
  const sibling = startTask({
    parentToolCallId: "sibling",
    sessionId: "current-session",
    agentName: task.agentName,
    isBackgrounded: true,
  });
  const otherRead = startHelperRead(sibling, "other_read");
  const request = liveRequestTurn();
  const launch = request.find((entry) => entry.kind === "tool");
  if (!launch) throw new Error("expected a helper launch");
  request.splice(request.indexOf(launch), 0, { ...launch, id: `r_${sibling.parentToolCallId}` });
  transcriptActions.replace(request);
  void ask({ toolName: "Read", toolCallId: read.toolCallId, argsPreview: "", rule: null });
  void ask({ ...otherRead, toolCallId: sibling.parentToolCallId });
  void ask({ ...otherRead, sessionId: "other-session" });
  expect(view.render(WIDTH).join("\n")).not.toContain("needs you");
  const abort = new AbortController();
  const pending = ask(read, abort.signal);
  expect(helperRows(view.render(WIDTH))).toEqual([
    `  ○ ${HELPER_TITLE} · running`,
    `  ○ ${HELPER_TITLE} · needs you`,
  ]);
  abort.abort();
  expect(view.render(WIDTH).join("\n")).not.toContain("needs you");
  expect(await pending).toEqual(PermissionResults.deny());
});

it("ignores a finished action and a call id shared by two live helpers", () => {
  const sibling = startTask({ parentToolCallId: "other", agentName: task.agentName });
  startHelperRead(sibling, read.toolCallId);
  void ask(read);
  expect(view.render(WIDTH).join("\n")).not.toContain("needs you");
  resetEmitThrottleForTests();
  completeAction(sibling.id, read.toolCallId);
  expect(view.render(WIDTH).join("\n")).toContain("needs you");
  resetEmitThrottleForTests();
  completeAction(task.id, read.toolCallId);
  expect(view.render(WIDTH).join("\n")).not.toContain("needs you");
});

it("keeps the original call under Ctrl+O and reads the current queue on return and remount", () => {
  view.unmount();
  void ask(read);
  view.mount(context);
  expect(view.render(WIDTH).join("\n")).toContain("needs you");
  const reader = new StringViewDetailedTranscript(view);
  reader.mount(context);
  try {
    dispatch({ type: "view/toggleTranscriptScreen" });
    const detail = [...reader.snapshotScrollback(WIDTH), ...reader.render(WIDTH)].map(stripAnsi);
    expect(detail.join("\n")).toContain(REASONING);
    expect(detail.join("\n")).toContain(`Explore(${HELPER_TITLE})`);
    expect(detail.join("\n")).not.toContain("needs you");
    answer(peek()!.id, PermissionResults.deny());
    const [[key]] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, "\x0f");
    if (key?.kind !== "key") throw new Error("expected Ctrl+O");
    expect(reader.handleKey(key)).toBe(true);
    expect(reader.isActive()).toBe(false);
    expect(helperRows(view.render(WIDTH))).toEqual([`  ○ ${HELPER_TITLE} · running`]);
  } finally {
    reader.unmount();
  }
});

it("settles the outcome once and never carries a pending label into replay", () => {
  void ask(read);
  expect(view.render(WIDTH).join("\n")).toContain("needs you");
  view.takeScrollbackBatch(WIDTH);
  const outcome = liveOutcomeTurn(finishHelper(task));
  transcriptActions.replace([...liveRequestTurn(), ...outcome]);
  const batch = view.takeScrollbackBatch(WIDTH);
  expect(batch.mode).toBe("add");
  if (batch.mode !== "add") throw new Error("expected the finished helper");
  const done = [`  ✓ ${HELPER_TITLE} · done`];
  expect(helperRows(batch.rows)).toEqual(done);
  expect(helperRows(view.renderLive(WIDTH))).toEqual([]);
  clear();
  expect(view.takeScrollbackBatch(WIDTH)).toEqual({ mode: "idle" });
  const records = exchangeRecords(notificationOf(task.id));
  clearTasks();
  transcriptActions.replace(sessionRecordsToTranscript(records));
  expect(view.render(WIDTH).map(stripAnsi).join("\n")).not.toContain("needs you");
});
