import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { extraSignInSupport } from "@/engine/accounts/login.ts";
import {
  chooseSessionSignIn,
  closeSessionSignIns,
  openSessionSignIns,
  pickExtraSignIn,
  releaseRemovedSignIns,
  resolveSessionSignIn,
  SessionSignInStop,
  SignInRefusal,
  sessionHasCredential,
  sessionSignInDetails,
  sessionSignInId,
  sessionSignInIds,
  sessionSignInNumber,
  signOutOfSessionSignIn,
} from "@/engine/accounts/session-sign-in.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { recordsFromParsedLine } from "@/engine/session/record/reader.ts";
import type { SessionMetaRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { Session, SessionChain } from "@/engine/session/record/state.ts";
import { releaseSession } from "@/engine/session/registry.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import { loadAll, saveFor } from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  extraSignInNumberOf,
  removeExtraSignIn,
  setExtraSignInLabel,
} from "@/kernel/storage/extra-sign-ins.ts";
import { parseArgs } from "@/modes/args.ts";

const BROKER_STATE: Parameters<typeof sessionMetaFromBrokerState>[1] = {
  provider: "anthropic",
  model: "claude-fable-5-2",
  effort: null,
  fastMode: false,
  ultracode: false,
  multiProvider: true,
};

let root: string;
let previousConfig: string | undefined;
let previousSessions: string | undefined;
const opened: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-sign-in-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  previousSessions = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "sessions");
});

afterEach(() => {
  for (const id of opened.splice(0)) {
    closeSessionSignIns(id);
    releaseSession(id);
  }
  restoreEnvVar("OTHERSIDE_CONFIG_DIR", previousConfig);
  restoreEnvVar("OTHERSIDE_EPHEMERAL_SESSIONS_DIR", previousSessions);
  delete process.env.OTHERSIDE_USE_BEDROCK;
  removeScratch(root);
});

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

function addKeyEntry(apiKey: string): Promise<string> {
  return addExtraSignIn("anthropic", () => ({
    kind: "api_key",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "d".repeat(64) },
    credential: { apiKey },
  }));
}

function metaLine(sessionId: string, cwd: string, signIns: Record<string, string>): string {
  const meta = sessionMetaFromBrokerState(
    { cwd, storageCwd: cwd, signIns },
    BROKER_STATE,
    "2026-11-12T00:00:00.000Z",
  );
  return serializeRecord(meta, new SessionChain(), { sessionId, cwd });
}

describe("session sign-ins in the record", () => {
  test("a session_meta keeps the session's extra sign-ins through write and read", () => {
    const line = metaLine("s1", "/tmp/project", { anthropic: "x1" });
    const restored = recordsFromParsedLine(JSON.parse(line) as Record<string, unknown>).find(
      (record): record is SessionMetaRecord => record.type === "session_meta",
    );
    expect(restored?.signIns).toEqual({ anthropic: "x1" });
    const session = new Session("s1", "/tmp/project");
    if (restored) session.pushRecord(restored);
    expect(session.signIns).toEqual({ anthropic: "x1" });
  });

  test("a session on standard sign-ins writes nothing new", () => {
    expect(metaLine("s1", "/tmp/project", {})).not.toContain("signIns");
  });

  test("a record that names a field this version no longer writes still loads", () => {
    const line = JSON.parse(metaLine("s1", "/tmp/project", { anthropic: "x2" })) as {
      _os: Record<string, unknown>;
    };
    line._os.signInChoiceOpen = ["anthropic"];
    const restored = recordsFromParsedLine(line).find(
      (record): record is SessionMetaRecord => record.type === "session_meta",
    );
    expect(restored).toMatchObject({ provider: "anthropic", signIns: { anthropic: "x2" } });
    expect(restored).not.toHaveProperty("signInChoiceOpen");
    const session = new Session("s1", "/tmp/project");
    if (restored) session.pushRecord(restored);
    expect(session.signIns).toEqual({ anthropic: "x2" });
  });
});

describe("the session's sign-in", () => {
  test("is the standard sign-in for a session id with no record and for no session", async () => {
    expect(resolveSessionSignIn({ sessionId: "no-record", cwd: root }, "anthropic")).toEqual({
      kind: "standard",
    });
    expect(resolveSessionSignIn(undefined, "anthropic")).toEqual({ kind: "standard" });
  });

  test("is the entry an open session is fixed to, and the standard one on another provider", async () => {
    const id = await addKeyEntry("fixture-entry-key-1");
    openSessionSignIns("open-1", { anthropic: id });
    opened.push("open-1");
    const resolved = resolveSessionSignIn({ sessionId: "open-1" }, "anthropic");
    expect(resolved).toMatchObject({
      kind: "extra",
      entry: { id, credential: { apiKey: "fixture-entry-key-1" } },
    });
    expect(resolveSessionSignIn({ sessionId: "open-1" }, "codex")).toEqual({
      kind: "standard",
    });
  });

  test("checks only the chosen sign-in, including after its removal", async () => {
    const id = await addKeyEntry("fixture-only-key");
    const ref = { sessionId: "only-extra" };
    openSessionSignIns(ref.sessionId, { anthropic: id });
    opened.push(ref.sessionId);
    expect(sessionHasCredential(ref, "anthropic", () => false)).toBe(true);
    expect(sessionHasCredential(ref, "codex", () => false)).toBe(false);
    expect(sessionHasCredential(ref, "codex", () => true)).toBe(true);
    await removeExtraSignIn("anthropic", id);
    expect(sessionHasCredential(ref, "anthropic", () => true)).toBe(false);
  });

  test("is read from the record of a session that is not open here", async () => {
    const id = await addKeyEntry("fixture-entry-key-2");
    const cwd = join(root, "workspace");
    const path = sessionPathForCwd(cwd, "closed-1");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${metaLine("closed-1", cwd, { anthropic: id })}\n`);
    expect(resolveSessionSignIn({ sessionId: "closed-1", cwd }, "anthropic")).toMatchObject({
      kind: "extra",
      entry: { id },
    });
  });

  test("stops with gone once the entry is removed, never falling to the standard sign-in", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const id = await addKeyEntry("fixture-entry-key-3");
    openSessionSignIns("open-2", { anthropic: id });
    opened.push("open-2");
    await removeExtraSignIn("anthropic", id);
    const stop = thrown(() => resolveSessionSignIn({ sessionId: "open-2" }, "anthropic"));
    expect(stop).toBeInstanceOf(SessionSignInStop);
    expect(stop).toMatchObject({ reason: "gone", provider: "anthropic", signIn: id });
    expect((stop as Error).message).toBe(
      "This session's Anthropic sign-in was removed, so it cannot continue on it. Choose another sign-in or model in the model picker.",
    );
  });

  test("a session lets go of a removed sign-in and runs the provider on the standard one", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const id = await addKeyEntry("fixture-entry-key-5");
    const session = new Session("open-5", join(root, "workspace"));
    session.signIns = { anthropic: id };
    openSessionSignIns(session.id, session.signIns);
    opened.push(session.id);
    expect(releaseRemovedSignIns(session)).toBe(false);

    await removeExtraSignIn("anthropic", id);

    expect(releaseRemovedSignIns(session)).toBe(true);
    expect(session.signIns).toEqual({});
    expect(resolveSessionSignIn({ sessionId: session.id }, "anthropic")).toEqual({
      kind: "standard",
    });
  });

  test("the person switches a session between sign-ins as often as they like", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const first = await addKeyEntry("fixture-entry-key-9");
    const second = await addKeyEntry("fixture-entry-key-10");
    const session = new Session("open-10", join(root, "workspace"));
    session.signIns = { anthropic: first };
    openSessionSignIns(session.id, session.signIns);
    opened.push(session.id);
    const signsWith = (sessionId: string) => resolveSessionSignIn({ sessionId }, "anthropic");

    expect(chooseSessionSignIn(session, "anthropic", second)).toBe(true);
    expect(session.signIns).toEqual({ anthropic: second });
    expect(signsWith(session.id)).toMatchObject({ kind: "extra", entry: { id: second } });
    expect(chooseSessionSignIn(session, "anthropic", null)).toBe(true);
    expect(session.signIns).toEqual({});
    expect(signsWith(session.id)).toEqual({ kind: "standard" });
    expect(chooseSessionSignIn(session, "anthropic", first)).toBe(true);
    expect(chooseSessionSignIn(session, "anthropic", first)).toBe(false);

    expect(signsWith(session.id)).toMatchObject({ kind: "extra", entry: { id: first } });
    expect(sessionSignInIds({ sessionId: session.id })).toEqual({ anthropic: first });
  });

  test("an agent the session launches after a switch signs with the new sign-in", async () => {
    const first = await addKeyEntry("fixture-entry-key-11");
    const second = await addKeyEntry("fixture-entry-key-12");
    const session = new Session("open-11", join(root, "workspace"));
    session.signIns = { anthropic: first };
    openSessionSignIns(session.id, session.signIns);
    opened.push(session.id);

    chooseSessionSignIn(session, "anthropic", second);

    expect(resolveSessionSignIn({ sessionId: `${session.id}/agent-1` }, "anthropic")).toMatchObject(
      { kind: "extra", entry: { id: second } },
    );
    expect(sessionSignInId({ sessionId: `${session.id}/agent-1` }, "anthropic")).toBe(second);
  });

  test("a switch refuses an entry that is not stored, cannot be used or is held, and keeps the sign-in", async () => {
    const id = await addKeyEntry("fixture-entry-key-13");
    const session = new Session("open-12", join(root, "workspace"));
    expect(thrown(() => chooseSessionSignIn(session, "anthropic", "x9"))).toMatchObject({
      reason: "not_stored",
      message: "That sign-in is no longer stored.",
    });
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    const held = thrown(() => chooseSessionSignIn(session, "anthropic", id));
    expect(held).toBeInstanceOf(SignInRefusal);
    expect(held).toMatchObject({ reason: "held" });
    expect(session.signIns).toEqual({});
  });

  test("a switch is recorded, and a resume opens on the sign-in switched to", async () => {
    const id = await addKeyEntry("fixture-entry-key-14");
    const cwd = join(root, "workspace");
    const session = new Session("closed-3", cwd);
    session.signIns = { anthropic: id };
    chooseSessionSignIn(session, "anthropic", null);
    const path = sessionPathForCwd(cwd, "closed-3");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${metaLine("closed-3", cwd, { anthropic: id })}\n${metaLine("closed-3", cwd, session.signIns)}\n`,
    );
    closeSessionSignIns(session.id);
    expect(resolveSessionSignIn({ sessionId: "closed-3", cwd }, "anthropic")).toEqual({
      kind: "standard",
    });
  });

  test("a record written after a sign-in was let go names none, whatever came before", () => {
    const cwd = join(root, "workspace");
    const path = sessionPathForCwd(cwd, "closed-2");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${metaLine("closed-2", cwd, { anthropic: "x1" })}\n${metaLine("closed-2", cwd, {})}\n`,
    );
    expect(resolveSessionSignIn({ sessionId: "closed-2", cwd }, "anthropic")).toEqual({
      kind: "standard",
    });
  });

  test("lists, adds and renews by id, skipping invalid credentials before numbering", async () => {
    const support = extraSignInSupport("anthropic");
    if (!support) throw new Error("Missing Anthropic sign-in support");
    const invalid = await addExtraSignIn("anthropic", () => ({
      kind: "api_key",
      addedAt: "",
      install: {},
      credential: {},
    }));
    const first = await addKeyEntry("fixture-key-2");
    await setExtraSignInLabel("anthropic", first, "Work");
    await removeExtraSignIn("anthropic", await addKeyEntry("fixture-key-3"));
    const add = support.open({ kind: "add" });
    const keyForm = add.forms.find((form) => form.method === "api_key");
    if (!keyForm?.save) throw new Error("Missing API key form");
    await keyForm.save({ apiKey: "fixture-key-4" });
    expect(add.stored()).toEqual({ id: "x4", number: 3, label: "API key 3" });
    const listed = support.list();
    expect(listed.map(({ id, number, label }) => [id, number, label])).toEqual([
      ["x2", 2, "Work"],
      ["x4", 3, "API key 3"],
    ]);
    const bundle = await loadAll();
    expect(extraSignInNumberOf(bundle, "anthropic", invalid)).toBeNull();
    for (const entry of listed) {
      expect(extraSignInNumberOf(bundle, "anthropic", entry.id)).toBe(entry.number);
    }
    expect(releaseRemovedSignIns({ id: "held-invalid", signIns: { anthropic: invalid } })).toBe(
      false,
    );
    const renew = support.open({ kind: "renew", id: "x4" });
    await removeExtraSignIn("anthropic", first);
    const form = renew.forms[0];
    if (!form?.save) throw new Error("Missing renewal form");
    await form.save({ apiKey: "fixture-renewed-4" });
    expect(renew.stored()).toEqual({ id: "x4", number: 2, label: "API key 2" });
    expect(add.stored()).toEqual(renew.stored());
    await removeExtraSignIn("anthropic", "x4");
    expect(renew.stored()).toBeNull();
  });

  test("a removed pin never borrows another sign-in's number or logs it out", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const first = await addKeyEntry("fixture-key-1");
    const id = await addKeyEntry("fixture-key-2");
    const sessionId = "open-renumbered";
    openSessionSignIns(sessionId, { anthropic: id });
    opened.push(sessionId);
    await removeExtraSignIn("anthropic", first);
    expect(sessionSignInNumber(sessionId, "anthropic")).toBe(2);
    expect(await signOutOfSessionSignIn(sessionId, "anthropic")).toBe(2);
    const newId = await addKeyEntry("fixture-key-2");
    expect(newId).toBe("x3");
    expect(sessionSignInNumber(sessionId, "anthropic")).toBeNull();
    expect(sessionSignInDetails(sessionSignInIds({ sessionId }))).toEqual({
      anthropic: { id, number: null, label: "Removed sign-in" },
    });
    await expect(signOutOfSessionSignIn(sessionId, "anthropic")).rejects.toMatchObject({
      reason: "not_stored",
    });
    const bundle = await loadAll();
    expect(bundle.anthropic).toEqual({ apiKey: "fixture-standard-key" });
    expect(extraSignInNumberOf(bundle, "anthropic", newId)).toBe(2);
  });

  test("signing out removes the session's extra sign-in and keeps the standard one", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const id = await addKeyEntry("fixture-entry-key-6");
    openSessionSignIns("open-6", { anthropic: id });
    opened.push("open-6");

    expect(await signOutOfSessionSignIn("open-6", "anthropic")).toBe(2);

    const stored = await loadAll();
    expect(stored.anthropic).toEqual({ apiKey: "fixture-standard-key" });
    expect(thrown(() => resolveSessionSignIn({ sessionId: "open-6" }, "anthropic"))).toMatchObject({
      reason: "gone",
    });
  });

  test("signing out of a session on the standard sign-in removes it and keeps the extra ones", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const id = await addKeyEntry("fixture-entry-key-7");

    expect(await signOutOfSessionSignIn("open-7", "anthropic")).toBeNull();

    const stored = await loadAll();
    expect(stored.anthropic).toBeUndefined();
    openSessionSignIns("open-8", { anthropic: id });
    opened.push("open-8");
    expect(resolveSessionSignIn({ sessionId: "open-8" }, "anthropic")).toMatchObject({
      kind: "extra",
    });
  });

  test("stops with held while the environment holds the provider", async () => {
    const id = await addKeyEntry("fixture-entry-key-4");
    openSessionSignIns("open-3", { anthropic: id });
    opened.push("open-3");
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    expect(thrown(() => resolveSessionSignIn({ sessionId: "open-3" }, "anthropic"))).toMatchObject({
      reason: "held",
    });
  });
});

describe("naming the sign-in a session starts on", () => {
  test("finds an entry by id or label and refuses an unknown, ambiguous or held name", async () => {
    const first = await addKeyEntry("fixture-entry-key-5");
    const second = await addKeyEntry("fixture-entry-key-6");
    await setExtraSignInLabel("anthropic", first, "Work");
    expect(pickExtraSignIn("anthropic", first)).toBe(first);
    expect(pickExtraSignIn("anthropic", "work")).toBe(first);
    expect(pickExtraSignIn("anthropic", "standard")).toBeNull();
    expect(() => pickExtraSignIn("anthropic", "Home")).toThrow(
      'No extra sign-in of Anthropic is named "Home".',
    );
    await setExtraSignInLabel("anthropic", second, "Work");
    expect(() => pickExtraSignIn("anthropic", "Work")).toThrow(
      `More than one extra sign-in of Anthropic is named "Work"; name it by id (${first}, ${second}).`,
    );
    expect(() => pickExtraSignIn("openai", "x1")).toThrow("OpenAI Custom takes no extra sign-in.");
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    expect(() => pickExtraSignIn("anthropic", first)).toThrow(
      "This process was started with its own Anthropic credential",
    );
  });

  test("a generated label never selects the sign-in that currently occupies its position", async () => {
    const first = await addKeyEntry("fixture-key-1");
    const second = await addKeyEntry("fixture-key-2");
    const third = await addKeyEntry("fixture-key-3");
    expect([first, second, third]).toEqual(["x1", "x2", "x3"]);
    const pick = (value: string) => pickExtraSignIn("anthropic", value);
    const generated = () => pick("API key 3");
    const label = (id: string) => sessionSignInDetails({ anthropic: id }).anthropic?.label;
    expect(label(second)).toBe("API key 3");
    expect(generated).toThrow("Use the sign-in ID or a label you set yourself.");
    expect(pick(second)).toBe(second);
    await removeExtraSignIn("anthropic", first);
    expect(label(third)).toBe("API key 3");
    expect(generated).toThrow("Use the sign-in ID or a label you set yourself.");
    expect(pick(second)).toBe(second);
    expect(pick(third)).toBe(third);
    await setExtraSignInLabel("anthropic", second, "API key 3");
    expect(pick("api KEY 3")).toBe(second);
  });

  test("a removed id cannot start selecting a different sign-in through its label", async () => {
    const first = await addKeyEntry("fixture-key-1");
    const second = await addKeyEntry("fixture-key-2");
    await setExtraSignInLabel("anthropic", second, first);
    expect(pickExtraSignIn("anthropic", first)).toBe(first);
    await removeExtraSignIn("anthropic", first);
    expect(() => pickExtraSignIn("anthropic", first)).toThrow(
      'No extra sign-in of Anthropic is named "x1".',
    );
  });

  test("is read from --sign-in at an interactive or print start", () => {
    expect(parseArgs(["--sign-in", "Work", "-p", "hello"])).toMatchObject({
      kind: "print",
      prompt: "hello",
      signIn: "Work",
    });
    const interactive = parseArgs(["--resume", "s1", "--fork-session", "--sign-in", "x2"]);
    expect(interactive).toMatchObject({ signIn: "x2", forkSession: true });
  });
});
