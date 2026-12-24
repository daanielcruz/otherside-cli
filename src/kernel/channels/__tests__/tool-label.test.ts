import { describe, expect, it } from "bun:test";
import {
  _resetToolLabelResolverForTests,
  registerToolLabelResolver,
  toolLabelFor,
} from "@/kernel/channels/tool-label.ts";

describe("tool label kernel channel", () => {
  it("falls back to the raw tool name before registration", () => {
    _resetToolLabelResolverForTests();

    expect(toolLabelFor({ name: "Edit", args: {} })).toBe("Edit");
  });

  it("reads through the registered resolver", () => {
    _resetToolLabelResolverForTests();
    registerToolLabelResolver(({ name }) => `${name} title`);

    expect(toolLabelFor({ name: "Edit", args: {} })).toBe("Edit title");
    _resetToolLabelResolverForTests();
  });
});
