import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  credentialsPath,
  credentialsSnapshot,
  deleteFor,
  loadAll,
  saveAnthropicSignIn,
  saveFor,
  selectAnthropicSignIn,
  subscribeCredentialChanges,
} from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  type ExtraSignInEntry,
  ExtraSignInRefusal,
  extraSignInNumberOf,
  listExtraSignIns,
  readExtraSignIn,
  removeExtraSignIn,
  replaceExtraSignInCredential,
  setExtraSignInLabel,
} from "@/kernel/storage/extra-sign-ins.ts";

const DEVICE_ID = "f".repeat(64);

function keyEntry(apiKey: string, label?: string): ExtraSignInEntry {
  return {
    kind: "api_key",
    ...(label !== undefined ? { label } : {}),
    addedAt: "2026-01-01T00:00:00.000Z",
    install: { deviceId: DEVICE_ID },
    credential: { apiKey },
  };
}

function fileText(): string {
  return readFileSync(credentialsPath(), "utf8");
}

describe("extra sign-ins in the credential store", () => {
  let root: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "otherside-extra-sign-ins-"));
    isolatedEnv = isolateTestEnv({ root, configDir: root, remoteHomeDir: root });
    mkdirSync(root, { recursive: true });
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(root);
  });

  it("reads a file without extra sign-ins and leaves its bytes as they were", async () => {
    const original = '{"anthropic":{"apiKey":"fixture-standard-key"},"custom":1}';
    writeFileSync(credentialsPath(), original, { mode: 0o600 });
    expect(listExtraSignIns(await loadAll(), "anthropic")).toEqual([]);
    expect(listExtraSignIns(credentialsSnapshot(), "anthropic")).toEqual([]);
    expect(readExtraSignIn(await loadAll(), "anthropic", "x1")).toBeNull();
    expect(fileText()).toBe(original);
  });

  it("keeps the entries through every writer of the standard sign-in", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const id = await addExtraSignIn("anthropic", () => keyEntry("fixture-extra-key", "Work"));
    const before = listExtraSignIns(await loadAll(), "anthropic");
    expect(before.map((entry) => entry.id)).toEqual([id]);

    await saveFor("anthropic", { apiKey: "fixture-standard-key-2" });
    await saveAnthropicSignIn({
      lane: "bedrock",
      credential: { apiKey: "fixture-bedrock-key", region: "us-east-1" },
    });
    await selectAnthropicSignIn("oauth");
    await saveFor("xai", { accessToken: "fixture-a", refreshToken: "fixture-r", expiresAt: 4e12 });
    await deleteFor("anthropic");

    const after = await loadAll();
    expect(after.anthropic).toBeUndefined();
    expect(after.anthropicBedrock).toBeUndefined();
    expect(listExtraSignIns(after, "anthropic")).toEqual(before);
  });

  it("never gives an id twice, also after the last entry is removed", async () => {
    const first = await addExtraSignIn("anthropic", () => keyEntry("fixture-key-1"));
    const second = await addExtraSignIn("anthropic", () => keyEntry("fixture-key-2"));
    expect([first, second]).toEqual(["x1", "x2"]);
    await removeExtraSignIn("anthropic", second);
    expect(await addExtraSignIn("anthropic", () => keyEntry("fixture-key-3"))).toBe("x3");
    await removeExtraSignIn("anthropic", "x1");
    await removeExtraSignIn("anthropic", "x3");
    expect(listExtraSignIns(await loadAll(), "anthropic")).toEqual([]);
    expect(await addExtraSignIn("anthropic", () => keyEntry("fixture-key-4"))).toBe("x4");
  });

  it("compacts display positions after removal without reusing or storing them as ids", async () => {
    const first = await addExtraSignIn("anthropic", () => keyEntry("fixture-key-1"));
    const second = await addExtraSignIn("anthropic", () => keyEntry("fixture-key-2", "Work"));
    await removeExtraSignIn("anthropic", first);
    const third = await addExtraSignIn("anthropic", () => keyEntry("fixture-key-1"));
    expect(third).toBe("x3");
    const bundle = await loadAll();
    expect(extraSignInNumberOf(bundle, "anthropic", first)).toBeNull();
    expect(readExtraSignIn(bundle, "anthropic", second)).toMatchObject({
      number: 2,
      label: "Work",
    });
    expect(extraSignInNumberOf(bundle, "anthropic", third)).toBe(3);
    expect(fileText()).not.toContain('"number"');
  });

  it("ignores stored numbers and invalid entries, ordering ids numerically without writes", async () => {
    const entries = {
      x10: keyEntry("fixture-key-10"),
      x4: { ...keyEntry("fixture-key-4"), number: 5 },
      x3: { ...keyEntry("fixture-key-3"), install: null },
      x2: { ...keyEntry("fixture-key-2"), number: 3 },
      x0: keyEntry("fixture-key-0"),
    };
    const before = JSON.stringify({ extraSignIns: { anthropic: { next: 11, entries } } });
    writeFileSync(credentialsPath(), before);
    const bundle = credentialsSnapshot();
    const listed = listExtraSignIns(bundle, "anthropic");
    expect(listed.map(({ id, number }) => [id, number])).toEqual([
      ["x2", 2],
      ["x4", 3],
      ["x10", 4],
    ]);
    expect(extraSignInNumberOf(bundle, "anthropic", "x3")).toBeNull();
    expect(JSON.stringify(bundle)).toBe(before);
    expect(fileText()).toBe(before);
    const renewed = await replaceExtraSignInCredential("anthropic", "x4", (current) => {
      expect(current.number).toBe(3);
      return { apiKey: "fixture-renewed" };
    });
    expect(renewed.number).toBe(3);
    expect(JSON.parse(fileText()).extraSignIns.anthropic.entries.x4.number).toBe(5);
  });

  it("keeps an old id reserved even when the counter trails the entries", async () => {
    const entries = { x2: keyEntry("fixture-key-2"), x4: keyEntry("fixture-key-4") };
    writeFileSync(
      credentialsPath(),
      JSON.stringify({ extraSignIns: { anthropic: { next: 2, entries } } }),
    );
    await removeExtraSignIn("anthropic", "x4");
    expect(await addExtraSignIn("anthropic", () => keyEntry("fixture-key-5"))).toBe("x5");
    expect(readExtraSignIn(await loadAll(), "anthropic", "x2")?.credential).toEqual(
      entries.x2.credential,
    );
  });

  it("hands the build the id the entry takes and stores nothing when it refuses", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    const original = fileText();
    const refused = addExtraSignIn("anthropic", (all) => {
      if (all.anthropic && "apiKey" in all.anthropic)
        throw new ExtraSignInRefusal("already_stored", "Already stored.");
      return keyEntry("unused");
    });
    await expect(refused).rejects.toMatchObject({ reason: "already_stored" });
    expect(fileText()).toBe(original);
    const seen: string[] = [];
    await addExtraSignIn("anthropic", (_all, id) => {
      seen.push(id);
      return keyEntry("fixture-extra-key");
    });
    expect(seen).toEqual(["x1"]);
  });

  it("replaces a credential and a label by id, and refuses an id that is not stored", async () => {
    const id = await addExtraSignIn("anthropic", () => keyEntry("fixture-key-old", "Work"));
    const replaced = await replaceExtraSignInCredential("anthropic", id, () => ({
      apiKey: "fixture-key-new",
    }));
    expect(replaced.credential).toEqual({ apiKey: "fixture-key-new" });
    expect(readExtraSignIn(await loadAll(), "anthropic", id)?.install).toEqual({
      deviceId: DEVICE_ID,
    });
    await setExtraSignInLabel("anthropic", id, "  Personal ");
    expect(readExtraSignIn(await loadAll(), "anthropic", id)?.label).toBe("Personal");
    await setExtraSignInLabel("anthropic", id, null);
    expect(readExtraSignIn(await loadAll(), "anthropic", id)?.label).toBeUndefined();
    await expect(setExtraSignInLabel("anthropic", id, "a\nb")).rejects.toMatchObject({
      reason: "label",
    });
    await expect(setExtraSignInLabel("anthropic", id, "x".repeat(41))).rejects.toMatchObject({
      reason: "label",
    });
    await expect(
      replaceExtraSignInCredential("anthropic", "x9", () => ({ apiKey: "unused" })),
    ).rejects.toMatchObject({ reason: "not_stored" });
    await expect(removeExtraSignIn("anthropic", "x9")).rejects.toMatchObject({
      reason: "not_stored",
    });
  });

  it("leaves a value that is not an object alone, lists nothing and refuses an add", async () => {
    const original = '{"extraSignIns":{"anthropic":"not an object"}}';
    writeFileSync(credentialsPath(), original, { mode: 0o600 });
    expect(listExtraSignIns(await loadAll(), "anthropic")).toEqual([]);
    const refused = addExtraSignIn("anthropic", () => keyEntry("unused"));
    await expect(refused).rejects.toMatchObject({ reason: "unreadable" });
    await expect(refused).rejects.toThrow(credentialsPath());
    expect(fileText()).toBe(original);
  });

  it("does not list an entry without its kind, install identity or credential", async () => {
    writeFileSync(
      credentialsPath(),
      JSON.stringify({
        extraSignIns: {
          anthropic: {
            next: 4,
            entries: {
              x1: { install: { deviceId: DEVICE_ID }, credential: { apiKey: "k" } },
              x2: { kind: "api_key", credential: { apiKey: "k" } },
              x3: {
                kind: "api_key",
                install: { deviceId: DEVICE_ID },
                credential: { apiKey: "k" },
              },
            },
          },
        },
      }),
    );
    expect(listExtraSignIns(await loadAll(), "anthropic").map((entry) => entry.id)).toEqual(["x3"]);
  });

  it("notifies the provider's change listeners on every write", async () => {
    const seen: string[] = [];
    const stop = subscribeCredentialChanges((provider) => seen.push(provider));
    try {
      const id = await addExtraSignIn("anthropic", () => keyEntry("fixture-key"));
      await setExtraSignInLabel("anthropic", id, "Work");
      await removeExtraSignIn("anthropic", id);
    } finally {
      stop();
    }
    expect(seen).toEqual(["anthropic", "anthropic", "anthropic"]);
  });
});
