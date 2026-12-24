import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forkSpecPathForCwd } from "@/engine/session/paths.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  readDurableForkSpec,
  serializeDurableForkSpec,
  writeDurableForkSpec,
} from "../durable-spec.ts";
import type { ForkSpec } from "../types.ts";

describe("durable fork spec", () => {
  test("round-trips the resume fields through the adjacent sidecar", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "otherside-fork-spec-"));
    const ctx: RequestContext = {
      provider: "durable-spec-test" as RequestContext["provider"],
      model: "durable-model",
      effort: null,
      permissionMode: "default",
      cwd,
      originalCwd: cwd,
      sessionId: "durable-session",
      worktreeRoot: join(cwd, "worktree"),
    };
    const spec: ForkSpec = {
      ctx,
      name: "durable-worker",
      body: "runtime-only body",
      allowSet: new Set(["Write", "Read"]),
      deferredAllow: new Set(["WebFetch"]),
      prompt: "Original directive.",
      description: "Durable worker",
      agentId: "general-purpose",
      parentToolCallId: "agent-call",
      permissionMode: "accept-edits",
      permissionModeIsDefinitionPinned: true,
      isolation: "worktree",
    };
    const durable = serializeDurableForkSpec(spec, "fork-durable", ctx);
    const ref = { cwd, sessionId: ctx.sessionId, forkId: durable.forkId };

    await writeDurableForkSpec(ref, durable);

    expect(await readDurableForkSpec(ref)).toEqual(durable);
    expect(durable.parentAgentId).toBe(ctx.sessionId);
    expect(durable.permissionMode).toBe("accept-edits");
    expect(durable.permissionModeIsDefinitionPinned).toBe(true);
    expect(durable.effort).toBeNull();
    const {
      permissionMode: _override,
      permissionModeIsDefinitionPinned: _pinned,
      ...inheritedSpec
    } = spec;
    const inherited = serializeDurableForkSpec(inheritedSpec, "fork-inherited", ctx);
    expect(inherited.permissionMode).toBe("default");
    expect(inherited.permissionModeIsDefinitionPinned).toBe(false);
    expect(durable.allowSet).toEqual(["Read", "Write"]);
    expect(durable.deferredAllow).toEqual(["WebFetch"]);
  });

  test("reads a spec persisted with plan mode as the asking mode", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "otherside-fork-spec-"));
    const ref = { cwd, sessionId: "durable-session", forkId: "fork-legacy-plan" };
    const stored = {
      version: 1,
      forkId: ref.forkId,
      kind: "fork",
      agentId: "fork",
      prompt: "Original directive.",
      permissionMode: "plan",
      effort: null,
      cwd,
      provider: "anthropic",
      model: "claude-opus-5-5",
      sessionId: ref.sessionId,
      allowSet: null,
    };
    const path = forkSpecPathForCwd(cwd, ref.sessionId, ref.forkId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(stored), "utf8");

    expect((await readDurableForkSpec(ref))?.permissionMode).toBe("default");
  });

  test("rejects a path-like fork id before resolving a sidecar path", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "otherside-fork-spec-id-"));
    expect(
      await readDurableForkSpec({
        cwd,
        sessionId: "durable-session",
        forkId: "../../outside",
      }),
    ).toBeNull();
  });
});
