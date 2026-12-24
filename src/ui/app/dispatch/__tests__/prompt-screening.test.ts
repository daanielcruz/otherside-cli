import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { UserConfig } from "@/kernel/config/config.ts";
import { getQueueMessages, type QueuedMessage, queueActions } from "@/store/queue-store/index.ts";
import {
  createEnterScreening,
  droppedPromptNotice,
  handedBackInput,
  screeningFingerprint,
  screeningStale,
} from "@/ui/app/dispatch/prompt-screening.ts";
import {
  activeDeliveryFixture,
  readFixtureScreening,
} from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";

const CONTEXT_HOOK = `printf '%s' '{"additionalContext":"context from Enter"}'`;
const BLOCKING_HOOK = `echo "fixture hook blocked this prompt" >&2; exit 2`;
const SILENT_BLOCKING_HOOK = "exit 2";

function hookConfig(command: string): UserConfig {
  return { hooks: { userPromptSubmit: [{ matcher: "", command }] } } as UserConfig;
}

let fixture: ReturnType<typeof activeDeliveryFixture>;
let handedBack: string[];
let notices: string[];
let wakes: number;

beforeEach(() => {
  fixture = activeDeliveryFixture("prompt-screening");
  handedBack = [];
  notices = [];
  wakes = 0;
});

afterEach(() => {
  queueActions.clear();
  fixture.dispose();
});

function screenWith(config: UserConfig) {
  return createEnterScreening({
    session: fixture.delivery.session,
    currentConfig: () => config,
    readScreening: readFixtureScreening,
    handBack: (entry) => handedBack.push(entry.text),
    showNotice: (text) => notices.push(text),
    showWarning: (text) => notices.push(text),
    requestBackgroundResume: () => {
      wakes += 1;
    },
  });
}

/** Resolves once the session holds a withdrawal record, which the screening writes unawaited. */
async function withdrawalWritten(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (fixture.delivery.session.records.some((record) => record.type === "injection_dequeued")) {
      return;
    }
    await Bun.sleep(5);
  }
}

function queuePrompt(text: string): QueuedMessage {
  const entry = { id: `q-${text}`, text, expanded: text };
  queueActions.push(entry);
  return entry;
}

describe("a prompt screened at Enter", () => {
  for (const failure of ["timeout", "non-blocking exit"]) {
    it(`warns and keeps the prompt on ${failure}`, async () => {
      const command = failure === "timeout" ? "exec /bin/sleep 2" : "exit 1";
      const config: UserConfig = {
        ...hookConfig(command),
        hooks: { userPromptSubmit: [{ matcher: "", command, timeout: 0.02 }] },
      };
      await screenWith(config)(queuePrompt("still delivered"));
      expect(getQueueMessages()[0]?.screening?.state).toBe("passed");
      expect(handedBack).toEqual([]);
      expect(notices).toHaveLength(1);
      if (failure === "timeout")
        expect(notices[0]).toBe(
          `UserPromptSubmit hook [${command}] timed out after 20ms — output discarded. Raise the hook's "timeout" to allow more time.`,
        );
    });
  }

  it("hands a blocked prompt back with image bytes instead of only placeholder text", async () => {
    const entry: QueuedMessage = {
      id: "image",
      text: "BLOCKME [Image #1]",
      expanded: "BLOCKME [Image #1]",
      pastedImages: [{ id: 1, data: "b2xkLWltYWdl", mediaType: "image/png" }],
    };
    queueActions.push(entry);
    let returned: unknown;
    await createEnterScreening({
      session: fixture.delivery.session,
      currentConfig: () => hookConfig(BLOCKING_HOOK),
      readScreening: readFixtureScreening,
      handBack: (prompt) => {
        returned = prompt;
      },
      showNotice: () => {},
      showWarning: () => {},
      requestBackgroundResume: () => {},
    })(entry);
    expect(returned).toEqual(entry);
  });
  it("waits in the queue while its hooks run, then keeps their answer for when it leaves", async () => {
    const entry = queuePrompt("queued while a turn runs");

    const screening = screenWith(hookConfig(CONTEXT_HOOK))(entry);
    expect(getQueueMessages()[0]?.screening).toEqual({ state: "pending" });
    await screening;

    expect(getQueueMessages()[0]?.screening).toEqual({
      state: "passed",
      additionalContext: ["context from Enter"],
      under: readFixtureScreening(),
    });
    expect(wakes).toBe(1);
    expect([handedBack, notices]).toEqual([[], []]);
  });

  it("never queues a prompt its hooks block: it goes back to the input with the hook's message", async () => {
    const entry = queuePrompt("BLOCKME q");
    queuePrompt("q ok one");

    await screenWith(hookConfig(BLOCKING_HOOK))(entry);
    await withdrawalWritten();

    expect(getQueueMessages().map((queued) => queued.text)).toEqual(["q ok one"]);
    expect(handedBack).toEqual(["BLOCKME q"]);
    expect(notices).toEqual([
      "UserPromptSubmit operation blocked by hook: fixture hook blocked this prompt",
    ]);
    expect(wakes).toBe(1);
    expect(
      fixture.delivery.session.records.flatMap((record) =>
        record.type === "injection_dequeued" ? [record.queueId] : [],
      ),
    ).toEqual(["q-BLOCKME q"]);
  });

  it("says the hook wrote nothing when it blocked without a message", async () => {
    await screenWith(hookConfig(SILENT_BLOCKING_HOOK))(queuePrompt("silent block"));

    expect(handedBack).toEqual(["silent block"]);
    expect(notices).toEqual(["UserPromptSubmit operation blocked by hook: No stderr output"]);
  });

  it("changes nothing for a prompt taken back out of the queue while its hooks ran", async () => {
    const entry = queuePrompt("taken back with Up");

    const screening = screenWith(hookConfig(BLOCKING_HOOK))(entry);
    queueActions.removeById(entry.id);
    await screening;

    expect([handedBack, notices, wakes]).toEqual([[], [], 0]);
    expect(getQueueMessages()).toEqual([]);
  });
});

describe("whether an Enter-time answer is still trusted", () => {
  const withHooks = screeningFingerprint(hookConfig(CONTEXT_HOOK), "default");
  const withoutHooks = screeningFingerprint({} as UserConfig, "default");

  it("goes stale when the hooks change", () => {
    expect(screeningStale(withHooks, withoutHooks)).toBe(true);
    expect(screeningStale(withoutHooks, withHooks)).toBe(true);
  });

  it("goes stale when the permission mode changes while there are hooks for it to matter to", () => {
    expect(screeningStale(withHooks, { ...withHooks, permissionMode: "plan" })).toBe(true);
  });

  it("stays trusted across a permission mode change with no hooks configured", () => {
    expect(screeningStale(withoutHooks, { ...withoutHooks, permissionMode: "plan" })).toBe(false);
  });
});

describe("where a dropped prompt lands", () => {
  it("fills an empty input", () => {
    expect(handedBackInput("", "BLOCKME q")).toBe("BLOCKME q");
    expect(handedBackInput("  ", "BLOCKME q")).toBe("BLOCKME q");
  });

  it("goes on the line after a draft typed since", () => {
    expect(handedBackInput("draft", "BLOCKME q")).toBe("draft\nBLOCKME q");
  });

  it("keeps a multi-line hook message on the notice's one row", () => {
    expect(
      droppedPromptNotice({ kind: "non_zero_exit", code: 2, stdout: "", stderr: "one\ntwo\n" }),
    ).toBe("UserPromptSubmit operation blocked by hook: one two");
  });
});
