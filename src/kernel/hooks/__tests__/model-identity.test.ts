import { expect, test } from "bun:test";
import { modelHookIdentity } from "../model-identity.ts";

test.each([
  ["claude-sonnet-4-5-20250929", "claude-sonnet-4-5"],
  ["us.anthropic.claude-sonnet-4-5-20250929-v1:0[1m]", "claude-sonnet-4-5"],
  ["anthropic.claude-opus-4-20250514-v1:0", "claude-opus-4-0"],
  ["claude-opus-4-6[1m]", "claude-opus-4-6"],
  ["claude-sonnet-4-5@20250929", "claude-sonnet-4-5"],
  ["claude-3-5-haiku-20241022", "claude-3-5-haiku"],
  ["FICTIONAL-MODEL[1m]", "fictional-model"],
])("model hook identity %s is %s", (model, expected) => {
  expect(modelHookIdentity(model)).toBe(expected);
});
