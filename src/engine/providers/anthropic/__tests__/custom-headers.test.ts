import { describe, expect, it } from "bun:test";
import { anthropicCustomHeaders } from "@/engine/providers/anthropic/_infra/custom-headers.ts";

describe("ANTHROPIC_CUSTOM_HEADERS", () => {
  it("parses curl-style lines, trims them and keeps the last duplicate", () => {
    const environment = {
      ANTHROPIC_CUSTOM_HEADERS: [
        "  X-First :  fixture-one  ",
        "",
        "not a header line",
        "X-First: fixture-two",
      ].join("\n"),
    };
    expect(anthropicCustomHeaders(environment)).toEqual({ "X-First": "fixture-two" });
  });

  it("accepts CRLF line breaks and a header with an empty value", () => {
    const environment = {
      ANTHROPIC_CUSTOM_HEADERS: "X-First: fixture\r\nX-Empty:",
    };
    expect(anthropicCustomHeaders(environment)).toEqual({ "X-First": "fixture", "X-Empty": "" });
  });

  it("never lets an override replace the credential headers", () => {
    const environment = {
      ANTHROPIC_CUSTOM_HEADERS: [
        "Authorization: Bearer fixture",
        "x-api-key: fixture-key",
        "X-Kept: fixture",
      ].join("\n"),
    };
    expect(anthropicCustomHeaders(environment)).toEqual({ "X-Kept": "fixture" });
  });

  it("drops an invalid workspace header while keeping the rest", () => {
    const environment = {
      ANTHROPIC_CUSTOM_HEADERS: [
        "anthropic-workspace-id: bad workspace",
        "anthropic-beta: fixture-beta",
      ].join("\n"),
    };
    expect(anthropicCustomHeaders(environment)).toEqual({ "anthropic-beta": "fixture-beta" });
  });

  it("returns nothing when the variable is absent or blank", () => {
    expect(anthropicCustomHeaders({})).toEqual({});
    expect(anthropicCustomHeaders({ ANTHROPIC_CUSTOM_HEADERS: "  \n " })).toEqual({});
  });
});
