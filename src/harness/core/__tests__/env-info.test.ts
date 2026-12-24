import { afterEach, describe, expect, test } from "bun:test";
import type { LayerContext } from "@/harness/composer/types.ts";
import { envInfoLayer } from "@/harness/core/env-info.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";

const shellFolder = getTrackedCwd();

function environmentAt(cwd: string): string {
  return envInfoLayer.render({ cwd, sessionId: "sess-fixture" } as unknown as LayerContext) ?? "";
}

describe("the environment section", () => {
  afterEach(() => setTrackedCwd(shellFolder));

  test("names the session's folder and stays the same when the shell moves", () => {
    const before = environmentAt("/workspace/project");
    expect(before).toContain("Primary working directory: /workspace/project\n");
    setTrackedCwd("/workspace/project/packages/app");
    expect(environmentAt("/workspace/project")).toBe(before);
  });
});
