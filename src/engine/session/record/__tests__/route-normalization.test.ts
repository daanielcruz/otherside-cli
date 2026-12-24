import { describe, expect, it } from "bun:test";
import { recordsFromParsedLine } from "@/engine/session/record/reader.ts";
import { normalizeRecordRoute } from "@/engine/session/record/schema.ts";

describe("record route normalization", () => {
  it("resumes Z.AI routes and account pins without renaming GLM models", () => {
    const legacy = { provider: "glm", model: "glm-5.3" };
    const route = { ...legacy, provider: "zai" } as const;
    const ts = "2030-01-01T00:00:00.000Z";
    expect(normalizeRecordRoute(legacy)).toEqual({ ...route, route });
    expect(normalizeRecordRoute({ route: legacy })).toEqual({ ...route, route });
    const meta = {
      type: "session_meta",
      ts,
      cwd: "/fixture",
      ...legacy,
      route: legacy,
      signIns: { glm: "second" },
    };
    for (const row of [meta, { _os: meta }]) {
      expect(recordsFromParsedLine(row)).toEqual([
        { type: "session_meta", ts, cwd: "/fixture", ...route, route, signIns: { zai: "second" } },
      ]);
    }
    expect(meta.route.provider).toBe("glm");
  });

  it("forms a route from the separate fields a record written before routes carries", () => {
    expect(normalizeRecordRoute({ provider: "anthropic", model: "claude-opus-5-5" })).toEqual({
      route: { provider: "anthropic", model: "claude-opus-5-5" },
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
  });

  it("lets an explicit route settle a disagreement with the separate fields", () => {
    expect(
      normalizeRecordRoute({
        route: { provider: "codex", model: "gpt-6.1-terra" },
        provider: "anthropic",
        model: "claude-opus-5-5",
      }),
    ).toEqual({
      route: { provider: "codex", model: "gpt-6.1-terra" },
      provider: "codex",
      model: "gpt-6.1-terra",
    });
  });

  it("keeps what it was given when the pair is incomplete", () => {
    // A model with no provider names nothing on its own, so no route is invented.
    expect(normalizeRecordRoute({ model: "claude-opus-5-5" })).toEqual({
      model: "claude-opus-5-5",
    });
    expect(normalizeRecordRoute({ provider: "anthropic" })).toEqual({
      provider: "anthropic",
    });
    expect(normalizeRecordRoute({})).toEqual({});
  });

  it("refuses a provider it does not recognise rather than forming a false route", () => {
    expect(normalizeRecordRoute({ provider: "retired-provider", model: "some-model" })).toEqual({
      provider: "retired-provider",
      model: "some-model",
    });
  });
});
