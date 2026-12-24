import { describe, expect, test } from "bun:test";
import {
  type ConfirmationBinding,
  type ConfirmationContent,
  ConfirmationStore,
} from "@/engine/extensions/confirmations.ts";
import {
  OperationFailure,
  type OperationSpec,
  OperationStore,
  type OperationWaitPrompt,
} from "@/engine/extensions/operations.ts";
import type { ExtOperation } from "@/engine/extensions/types.ts";

const FIVE_MINUTES = 5 * 60 * 1000;

const BINDING: ConfirmationBinding = {
  area: "mcp",
  action: "add",
  directory: "/work/site",
  input: { scope: "local", name: "files", command: "fixture-files" },
  subject: { runs: ["fixture-files"], file: "contents-before" },
};

const CONTENT: ConfirmationContent = {
  title: 'Add the server "files"?',
  effect: "execute",
  summary: "Conversations in /work/site will start this server and can use its tools.",
  runs: [],
  warnings: [],
  confirmLabel: "Add server",
  danger: false,
};

describe("confirmation tokens", () => {
  test("a token is spent by its first use", () => {
    const store = new ConfirmationStore();
    const { token } = store.issue(BINDING, CONTENT);
    expect(() => store.redeem(token, BINDING)).not.toThrow();
    expect(() => store.redeem(token, BINDING)).toThrow(
      "This changed since you reviewed it. Review it again.",
    );
  });

  for (const [what, changed] of [
    ["input", { ...BINDING, input: { ...BINDING.input, command: "fixture-other" } }],
    ["directory", { ...BINDING, directory: "/work/other" }],
    [
      "file it describes",
      { ...BINDING, subject: { ...(BINDING.subject as object), file: "edited" } },
    ],
    ["row", { ...BINDING, rowId: "another-row" }],
  ] as const) {
    test(`a token is refused once its ${what} changed`, () => {
      const store = new ConfirmationStore();
      const { token } = store.issue(BINDING, CONTENT);
      expect(() => store.redeem(token, changed)).toThrow(
        expect.objectContaining({ reason: "stale_confirmation" }),
      );
      expect(() => store.redeem(token, BINDING)).toThrow();
    });
  }

  test("a token lives five minutes by the clock it was issued on", () => {
    let now = 1_000;
    const store = new ConfirmationStore(() => now);
    const first = store.issue(BINDING, CONTENT);
    const second = store.issue(BINDING, CONTENT);
    expect(first.expiresAt).toBe(new Date(1_000 + FIVE_MINUTES).toISOString());
    now += FIVE_MINUTES;
    expect(() => store.redeem(first.token, BINDING)).not.toThrow();
    now += 1;
    expect(() => store.redeem(second.token, BINDING)).toThrow(
      expect.objectContaining({ reason: "stale_confirmation" }),
    );
  });

  test("tokens die with the connection", () => {
    const store = new ConfirmationStore();
    const { token } = store.issue(BINDING, CONTENT);
    store.clear();
    expect(() => store.redeem(token, BINDING)).toThrow();
  });
});

function spec(overrides: Partial<OperationSpec> = {}): OperationSpec {
  return {
    area: "mcp",
    action: "check",
    rowIds: ["row"],
    title: "Checking files",
    step: "Connecting…",
    cancellable: true,
    reload: false,
    run: async () => ({ message: "Connected: 1 tool." }),
    ...overrides,
  };
}

/** Work that runs until its signal aborts, and says when it has begun. */
function untilAborted(begun: () => void): OperationSpec["run"] {
  return ({ signal }) =>
    new Promise((_, reject) => {
      begun();
      signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    });
}

describe("operations", () => {
  test("report each step and end with the work's sentence, after they are begun", async () => {
    const seen: ExtOperation[] = [];
    const store = new OperationStore((operation) => seen.push(operation));
    const done = Promise.withResolvers<void>();
    const { operation, begin } = store.start(
      spec({
        run: async ({ step }) => {
          step("Listing tools…");
          done.resolve();
          return { message: "Connected: 1 tool." };
        },
      }),
    );
    expect(operation).toMatchObject({ status: "running", step: "Connecting…", cancellable: true });
    expect(seen).toEqual([]);
    begin();
    await done.promise;
    await Bun.sleep(0);
    expect(seen.map((item) => [item.status, item.step, item.message])).toEqual([
      ["running", "Listing tools…", undefined],
      ["succeeded", undefined, "Connected: 1 tool."],
    ]);
    expect(seen.at(-1)?.cancellable).toBe(false);
  });

  test("a failure the work explains ends failed with its sentence", async () => {
    const final = Promise.withResolvers<ExtOperation>();
    const store = new OperationStore((operation) => final.resolve(operation));
    store
      .start(
        spec({
          run: async () => {
            throw new OperationFailure("Saving failed.");
          },
        }),
      )
      .begin();
    expect(await final.promise).toMatchObject({
      status: "failed",
      message: "Saving failed.",
      error: { message: "Saving failed." },
    });
  });

  test("one row has one operation, and a connection at most eight", () => {
    const store = new OperationStore(() => {});
    const { operation } = store.start(spec());
    expect(() => store.start(spec())).toThrow(
      expect.objectContaining({ reason: "busy", details: { operationId: operation.id } }),
    );
    for (let index = 1; index < 8; index++) store.start(spec({ rowIds: [`row-${index}`] }));
    expect(() => store.start(spec({ rowIds: ["row-9"] }))).toThrow(
      expect.objectContaining({ reason: "too_many_operations" }),
    );
  });

  test("cancel returns after the work stopped and cancelled was sent", async () => {
    const seen: ExtOperation[] = [];
    const store = new OperationStore((operation) => seen.push(operation));
    const begun = Promise.withResolvers<void>();
    let stopped = false;
    const { operation, begin } = store.start(
      spec({ run: untilAborted(begun.resolve), stop: async () => void (stopped = true) }),
    );
    begin();
    await begun.promise;
    await store.cancel(operation.id);
    expect(stopped).toBe(true);
    expect(seen.at(-1)).toMatchObject({ id: operation.id, status: "cancelled" });
    await expect(store.cancel(operation.id)).rejects.toMatchObject({
      reason: "unknown_operation",
    });
  });

  test("an operation that cannot be interrupted refuses cancel", async () => {
    const store = new OperationStore(() => {});
    const { operation } = store.start(spec({ cancellable: false }));
    await expect(store.cancel(operation.id)).rejects.toMatchObject({
      code: -32600,
      message: "This step cannot be interrupted; it will finish shortly.",
    });
  });

  test("closing cancels what runs, even work never begun, and sends nothing more", async () => {
    const seen: ExtOperation[] = [];
    const store = new OperationStore((operation) => seen.push(operation));
    const begun = Promise.withResolvers<void>();
    const stops: string[] = [];
    store
      .start(spec({ run: untilAborted(begun.resolve), stop: async () => void stops.push("a") }))
      .begin();
    let ran = false;
    store.start(
      spec({
        rowIds: ["other"],
        run: async () => {
          ran = true;
          return { message: "" };
        },
        stop: async () => void stops.push("b"),
      }),
    );
    await begun.promise;
    await store.close();
    expect(stops.sort()).toEqual(["a", "b"]);
    expect(ran).toBe(false);
    expect(seen).toEqual([]);
    expect(store.list().map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
  });

  test("lists finished operations for a minute", async () => {
    let now = 0;
    const store = new OperationStore(
      () => {},
      () => now,
    );
    const { begin } = store.start(spec());
    begin();
    await Bun.sleep(0);
    expect(store.list().map((item) => item.status)).toEqual(["succeeded"]);
    now += 60_001;
    expect(store.list()).toEqual([]);
  });

  test("an operation that is not waiting refuses pasted input", async () => {
    const store = new OperationStore(() => {});
    const { operation } = store.start(spec());
    for (const id of [operation.id, "op_unknown"])
      await expect(store.submit(id, "pasted")).rejects.toMatchObject({
        code: -32602,
        message: "This operation is not waiting for input.",
        reason: "not_waiting",
      });
  });
});

const PROMPT: OperationWaitPrompt = {
  kind: "browser",
  url: "https://auth.example.test/authorize",
  supportsPaste: true,
};
const TEN_MINUTES = 10 * 60 * 1000;

/**
 * Work that waits on the browser until its deadline: pasted "good" is accepted after `checking`
 * settles, anything else is refused with a sentence. It ends with what was accepted.
 */
function waitingWork(clock: () => number, checking: Promise<void> = Promise.resolve()) {
  const waiting = Promise.withResolvers<void>();
  const run: OperationSpec["run"] = ({ signal, wait, resume }) =>
    new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      wait({
        prompt: PROMPT,
        deadline: clock() + TEN_MINUTES,
        accept: async (input) => {
          await checking;
          if (input !== "good") return "Paste the full address your browser ended on.";
          resume("Finishing sign-in…");
          resolve({ message: `Accepted ${input}.` });
          return undefined;
        },
      });
      waiting.resolve();
    });
  return { run, waiting: waiting.promise };
}

describe("waiting operations", () => {
  test("wait with a prompt, then take accepted input and run on", async () => {
    const seen: ExtOperation[] = [];
    const store = new OperationStore((operation) => seen.push(operation));
    const work = waitingWork(Date.now);
    const { operation, begin } = store.start(spec({ action: "sign_in", run: work.run }));
    begin();
    await work.waiting;
    expect(store.list()[0]).toMatchObject({ status: "waiting", wait: PROMPT });
    expect(store.list()[0]?.step).toBeUndefined();
    await store.submit(operation.id, "good");
    await Bun.sleep(0);
    expect(seen.map((item) => [item.status, item.step, item.wait])).toEqual([
      ["waiting", undefined, PROMPT],
      ["running", "Finishing sign-in…", undefined],
      ["succeeded", undefined, undefined],
    ]);
    expect(seen.at(-1)?.message).toBe("Accepted good.");
  });

  test("refused input is answered with the work's sentence and the operation keeps waiting", async () => {
    const store = new OperationStore(() => {});
    const work = waitingWork(Date.now);
    const { operation, begin } = store.start(spec({ run: work.run }));
    begin();
    await work.waiting;
    await expect(store.submit(operation.id, "a bare code")).rejects.toMatchObject({
      code: -32602,
      message: "Paste the full address your browser ended on.",
      data: { reason: "field", field: "input" },
    });
    expect(store.list()[0]).toMatchObject({ status: "waiting", wait: PROMPT });
    await store.submit(operation.id, "good");
  });

  test("a second submission while the first is checked is refused", async () => {
    const store = new OperationStore(() => {});
    const checking = Promise.withResolvers<void>();
    const work = waitingWork(Date.now, checking.promise);
    const { operation, begin } = store.start(spec({ run: work.run }));
    begin();
    await work.waiting;
    const first = store.submit(operation.id, "good");
    const second = store.submit(operation.id, "good");
    await expect(second).rejects.toMatchObject({
      code: -32600,
      message: "Input was already submitted.",
      data: undefined,
    });
    checking.resolve();
    await first;
  });

  test("a wait past its deadline ends expired and takes no more input", async () => {
    let now = 1_000;
    const seen: ExtOperation[] = [];
    const store = new OperationStore(
      (operation) => seen.push(operation),
      () => now,
    );
    const work = waitingWork(() => now);
    const { operation, begin } = store.start(spec({ run: work.run }));
    begin();
    await work.waiting;
    now += TEN_MINUTES - 1;
    await expect(store.submit(operation.id, "wrong")).rejects.toMatchObject({ reason: "field" });
    now += 1;
    await expect(store.submit(operation.id, "good")).rejects.toMatchObject({
      reason: "not_waiting",
    });
    expect(seen.at(-1)).toMatchObject({
      id: operation.id,
      status: "expired",
      message: "Timed out waiting for the browser.",
      cancellable: false,
    });
    expect(seen.at(-1)?.wait).toBeUndefined();
  });

  test("a wait expires on its own once the deadline passes", async () => {
    const seen: ExtOperation[] = [];
    const store = new OperationStore((operation) => seen.push(operation));
    const work = waitingWork(() => Date.now() - TEN_MINUTES + 20);
    store.start(spec({ run: work.run })).begin();
    await work.waiting;
    for (let attempt = 0; attempt < 100 && seen.at(-1)?.status !== "expired"; attempt++)
      await Bun.sleep(10);
    expect(seen.at(-1)?.status).toBe("expired");
  });

  test("cancelling a waiting operation stops its work and ends it cancelled", async () => {
    const seen: ExtOperation[] = [];
    const store = new OperationStore((operation) => seen.push(operation));
    const work = waitingWork(Date.now);
    const { operation, begin } = store.start(spec({ run: work.run }));
    begin();
    await work.waiting;
    await store.cancel(operation.id);
    expect(seen.at(-1)).toMatchObject({ status: "cancelled", message: "Cancelled." });
    expect(seen.at(-1)?.wait).toBeUndefined();
    await expect(store.submit(operation.id, "good")).rejects.toMatchObject({
      reason: "not_waiting",
    });
  });
});
