import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as login from "@/engine/accounts/login.ts";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { setTaskOutputSession } from "@/engine/background/tasks/output-files.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { Session } from "@/engine/session/record/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn, removeExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import { createModelPanel, type ModelPanelProps } from "@/ui/panels/model/string-view.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

registerAllProviders();

const SESSION = "00000000-0000-4000-8000-00000000c001";
const initialBroker = appStore.getState().engine.broker;
let root: string;
let previousConfig: string | undefined;
let previousSessions: string | undefined;
let panel: StringViewPanel | undefined;

const key = (name: string | undefined, sequence = ""): KeyEventData => ({
  kind: "key",
  fn: false,
  name,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence,
  raw: sequence,
  isPasted: false,
});

function entry(apiKey: string, label?: string) {
  return () => ({
    kind: "api_key",
    ...(label !== undefined ? { label } : {}),
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "c".repeat(64) },
    credential: { apiKey },
  });
}

/** Mounts the picker and resolves at its `renders`th frame request. */
async function mounted(renders: number, props?: ModelPanelProps): Promise<StringViewPanel> {
  panel = createModelPanel(() => {}, props);
  let requested = 0;
  await new Promise<void>((resolve) => {
    panel?.mount?.({
      requestRender: () => {
        requested += 1;
        if (requested === renders) resolve();
      },
      pushFocus: () => {},
      popFocus: () => {},
      terminalRows: () => 60,
    });
  });
  return panel;
}

const open = (): Promise<StringViewPanel> => mounted(1);

/** The picker of a running session, once it has read the stored sign-ins. */
const openRunning = (props: ModelPanelProps): Promise<StringViewPanel> => mounted(2, props);

function lines(view: StringViewPanel): string[] {
  return view
    .render(120)
    .map(stripAnsi)
    .map((line) =>
      line
        .replace(/[│╭╮╰╯─]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    );
}

/** Opens the provider list from the model list's "Change provider" row. */
function showProviders(view: StringViewPanel): StringViewPanel {
  // A list long enough to search opens with the search box focused; down leaves it.
  view.handleKey(key("down"));
  view.handleKey(key("end"));
  for (let step = 0; step < 40; step++) {
    if (lines(view).some((line) => line.startsWith("❯ Change provider"))) break;
    view.handleKey(key("up"));
  }
  view.handleKey(key("return"));
  return view;
}

const providerList = async (): Promise<StringViewPanel> => showProviders(await open());

function row(view: StringViewPanel, name: string): string | undefined {
  return lines(view).find((line) => line.replace(/^❯ /, "").startsWith(name));
}

function moveTo(view: StringViewPanel, name: string): void {
  const prefix = `❯ ${name}`;
  for (let step = 0; step < 40; step++) {
    if (lines(view).some((line) => line === prefix || line.startsWith(`${prefix} `))) return;
    view.handleKey(key("down"));
  }
  throw new Error(`Could not select ${name}`);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "model-extra-sign-ins-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  previousSessions = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "sessions");
  delete process.env.OTHERSIDE_USE_BEDROCK;
  await saveFor("anthropic", { apiKey: "fixture-picker-standard" });
  await addExtraSignIn("anthropic", entry("fixture-picker-one", "Work"));
  await addExtraSignIn("anthropic", entry("fixture-picker-two"));
  await addExtraSignIn("anthropic", entry("fixture-picker-three"));
  await removeExtraSignIn("anthropic", "x2");
  setTaskOutputSession({ sessionId: SESSION, cwd: root });
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: { ...readStringViewBrokerState(), provider: "anthropic", model: "claude-opus-5-5" },
  });
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  closeSessionSignIns(SESSION);
  dispatch({ type: "engine/setSlice", key: "broker", value: initialBroker });
  process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = previousSessions;
  removeScratch(root);
});

describe("the model picker lists each extra sign-in as its own provider", () => {
  it("marks a removed sign-in instead of naming the standard sign-in or another extra", async () => {
    openSessionSignIns(SESSION, { anthropic: "x2" });
    expect(lines(await open()).join("\n")).toContain("Anthropic · Removed sign-in");
  });

  it("numbers extras consecutively after the provider with custom labels beside them", async () => {
    const view = await providerList();
    const names = lines(view)
      .map((line) => line.replace(/^❯ /, ""))
      .filter((line) => line.startsWith("Anthropic"));
    expect(names).toHaveLength(3);
    expect(names[0]).toMatch(/^Anthropic( |$)/);
    expect(names[1]).toStartWith("Anthropic₂ Work ");
    expect(names[2]).toStartWith("Anthropic₃ · ✓");
    expect(lines(view)[lines(view).findIndex((line) => line.endsWith("Anthropic")) + 1]).toContain(
      "Anthropic₂",
    );
  });

  it("keeps an extra sign-in that cannot be used unpickable, with why", async () => {
    const extra = login.extraSignInSupport("anthropic");
    if (!extra) throw new Error("Anthropic takes extra sign-ins");
    const support = spyOn(login, "extraSignInSupport").mockImplementation((provider) =>
      provider !== "anthropic"
        ? null
        : {
            ...extra,
            list: () =>
              extra.list().map((entry) =>
                entry.id === "x3"
                  ? {
                      ...entry,
                      usable: false,
                      unusable: { reason: "expired" as const, text: "Fixture sign-in expired." },
                    }
                  : entry,
              ),
          },
    );
    try {
      const view = await providerList();
      expect(row(view, "Anthropic₃")).toContain("expired");
      expect(row(view, "Anthropic₂")).not.toContain("expired");
      moveTo(view, "Anthropic₃");
      view.handleKey(key("return"));
      expect(lines(view).join("\n")).toContain("Fixture sign-in expired.");
      expect(lines(view).join("\n")).toContain("Choose a provider");
    } finally {
      support.mockRestore();
    }
  });

  it("opens the session's own sign-in with its number and takes its model for that sign-in", async () => {
    openSessionSignIns(SESSION, { anthropic: "x1" });
    const view = await open();
    expect(lines(view).join("\n")).toContain("Anthropic₂");
    view.handleKey(key("down"));
    view.handleKey(key("number", "2"));
    expect(readStringViewBrokerState().provider).toBe("anthropic");
    expect(readStringViewBrokerState().model).not.toBe("claude-opus-5-5");
  });

  it("adds nothing for a person with only the standard sign-in", async () => {
    await removeExtraSignIn("anthropic", "x1");
    await removeExtraSignIn("anthropic", "x3");
    const view = await providerList();
    const anthropic = lines(view).filter((line) => line.replace(/^❯ /, "").startsWith("Anthropic"));
    expect(anthropic).toHaveLength(1);
    expect(lines(view).join("\n")).not.toMatch(/[₀-₉]/);
  });
});

describe("a running session switches its sign-in in the picker", () => {
  /** The running session, on Anthropic's extra sign-in x1. */
  function runningSession(): ModelPanelProps {
    const session = new Session(SESSION, join(root, "workspace"));
    session.signIns = { anthropic: "x1" };
    openSessionSignIns(SESSION, session.signIns);
    return { session, broker: { read: readStringViewBrokerState } };
  }

  /** Picks the first model listed under the sign-in `name`. */
  async function pick(props: ModelPanelProps, name: string): Promise<void> {
    const view = showProviders(await openRunning(props));
    moveTo(view, name);
    view.handleKey(key("return"));
    expect(lines(view).join("\n")).toContain(name);
    if (lines(view).some((line) => line.includes("type filter"))) view.handleKey(key("down"));
    view.handleKey(key("return"));
  }

  it("lists every sign-in of the session's provider as pickable", async () => {
    const view = showProviders(await openRunning(runningSession()));
    for (const name of ["Anthropic ", "Anthropic₂", "Anthropic₃"])
      expect(row(view, name)).not.toContain("this session is on");
  });

  it("takes another sign-in, then the standard one, then the first again", async () => {
    const props = runningSession();
    await pick(props, "Anthropic₃");
    expect(props.session.signIns).toEqual({ anthropic: "x3" });
    expect(readStringViewBrokerState().provider).toBe("anthropic");
    await pick(props, "Anthropic");
    expect(props.session.signIns).toEqual({});
    await pick(props, "Anthropic₂");
    expect(props.session.signIns).toEqual({ anthropic: "x1" });
  });
});
