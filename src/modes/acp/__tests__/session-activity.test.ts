import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  activityRows,
  activitySnapshots,
  activityTurn,
  initializeActivityRepo,
  openActivityPeer,
  waitForActivity,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP session activity", () => {
  for (const version of [1, 2]) {
    test(`v${version} advertises activity and directory capabilities and serves empty snapshots`, async () => {
      const peer = new ProtocolPeer();
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({
        _meta: { "otherside/sessionActivity": true, "otherside/sessionCwd": true },
      });
      const sessionId = await peer.session();
      expect(await peer.result("_otherside/session_activity", { sessionId })).toEqual({
        sessionId,
        cwd: peer.cwd,
        agents: [],
        tasks: [],
        workflows: [],
      });
      expect(
        (await peer.request("_otherside/session_activity", { sessionId: "missing" })).error,
      ).toMatchObject({ code: -32602 });
    });

    test(`v${version} projects agent lifecycle, route, usage and bounded activity without reasoning`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      const turn = activityTurn(peer, version, sessionId, "activity-agent");
      const running = await waitForActivity(
        peer,
        "agents",
        (agent) => agent.status === "running" && agent.model === "acp-test-model",
      );
      expect(running).toMatchObject({
        parentToolCallId: "tool-activity-agent",
        agentType: "general-purpose",
        description: "Activity worker",
        provider: "xai",
        background: false,
      });
      expect(typeof running.startedAt).toBe("number");
      expect(typeof running.id).toBe("string");
      await turn;
      const completed = await waitForActivity(
        peer,
        "agents",
        (agent) => agent.id === running.id && agent.status === "completed",
      );
      expect(completed.endedAt).toBeGreaterThanOrEqual(Number(running.startedAt));
      expect(completed.usage).toMatchObject({ inputTokens: 11, outputTokens: 7 });
      expect(typeof completed.summary).toBe("string");
      expect(JSON.stringify(activitySnapshots(peer))).not.toContain("PRIVATE_ACTIVITY_REASONING");
      expect(JSON.stringify(activitySnapshots(peer))).not.toContain("progress-99");
      expect(activitySnapshots(peer).length).toBeLessThanOrEqual(8);
      const snapshot = await peer.result("_otherside/session_activity", { sessionId });
      expect(activityRows(snapshot, "agents")).toContainEqual(completed);
    });

    test(`v${version} reports an agent call that moved to the background as completed`, async () => {
      const peer = new ProtocolPeer({ enableWorkflows: true });
      await peer.initialize(version);
      const sessionId = await peer.session();
      await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
      await activityTurn(peer, version, sessionId, "activity-agent");
      const calls = peer
        .updates()
        .filter((update) => update.toolCallId === "tool-activity-agent" && "status" in update);
      expect(calls.at(-1)).toMatchObject({ kind: "other", status: "completed" });
      expect(JSON.stringify(calls.at(-1)?.content)).toContain("agentId");
      expect(calls.map((update) => update.status)).not.toContain("failed");
    });

    test(`v${version} attaches a command's forked agent to the call that ran it`, async () => {
      const peer = new ProtocolPeer({ enableWorkflows: true });
      await peer.initialize(version);
      const sessionId = await peer.session();
      await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
      await activityTurn(peer, version, sessionId, "activity-command");
      const completed = await waitForActivity(
        peer,
        "agents",
        (agent) => agent.name === "dream" && agent.status === "completed",
      );
      expect(completed).toMatchObject({
        parentToolCallId: "tool-activity-command",
        background: true,
        description: "/dream",
      });
      expect(typeof completed.summary).toBe("string");
    });

    test(`v${version} reports failed agents and retry and quota state`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      await activityTurn(peer, version, sessionId, "activity-failure");
      const failed = await waitForActivity(peer, "agents", (agent) => agent.status === "failed");
      expect(failed.parentToolCallId).toBe("tool-activity-failure");
      expect(typeof failed.summary).toBe("string");
      const retryTurn = activityTurn(peer, version, sessionId, "activity-retry");
      await waitForActivity(
        peer,
        "agents",
        (agent) => isRecord(agent.retry) && agent.retry.attempt === 1,
      );
      await retryTurn;
      await activityTurn(peer, version, sessionId, "activity-quota");
      expect(await waitForActivity(peer, "agents", (agent) => isRecord(agent.quota))).toMatchObject(
        {
          parentToolCallId: "tool-activity-quota",
          quota: { resetEpochMs: 4e12, reason: "quota" },
        },
      );
    });

    test(`v${version} retains nested parent identity`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      await activityTurn(peer, version, sessionId, "activity-nested");
      await waitForActivity(
        peer,
        "agents",
        (agent) =>
          agent.parentToolCallId === "tool-activity-nested-child" && agent.status === "completed",
      );
      const snapshot = await peer.result("_otherside/session_activity", { sessionId });
      const agents = activityRows(snapshot, "agents");
      const parent = agents.find((agent) => agent.parentToolCallId === "tool-activity-nested");
      const child = agents.find((agent) => agent.parentToolCallId === "tool-activity-nested-child");
      expect(parent).toBeDefined();
      expect(child?.parentId).toBe(parent?.id);
    });

    test(`v${version} observes shell completion while idle and reloads the replacement snapshot`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      await activityTurn(peer, version, sessionId, "activity-shell");
      const running = await waitForActivity(
        peer,
        "tasks",
        (task) => task.kind === "shell" && task.status === "running",
      );
      expect(running.parentToolCallId).toBe("tool-activity-shell");
      expect(typeof running.outputFile).toBe("string");
      const idleIndex = peer.frames.length;
      writeFileSync(join(peer.cwd, "release-shell"), "release");
      const completed = await waitForActivity(
        peer,
        "tasks",
        (task) => task.id === running.id && task.status === "completed",
      );
      expect(completed.exitCode).toBe(0);
      expect(typeof completed.summary).toBe("string");
      expect(
        peer.frames
          .slice(idleIndex)
          .some((frame) => frame.method === "_otherside/session_activity_changed"),
      ).toBe(true);
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      expect(
        activityRows(await peer.result("_otherside/session_activity", { sessionId }), "tasks"),
      ).toContainEqual(completed);
    });

    test(`v${version} reports workflow phases, counts and completion`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      const turn = activityTurn(peer, version, sessionId, "activity-workflow");
      await waitForActivity(peer, "workflows", (workflow) => workflow.status === "running");
      await turn;
      const completed = await waitForActivity(
        peer,
        "workflows",
        (workflow) => workflow.status === "completed",
      );
      expect(completed).toMatchObject({
        name: "activity-flow",
        counts: { completed: 2, running: 0, waiting: 0 },
        totalTokens: 14,
      });
      expect(
        activityRows(completed, "phases").map((phase) => ({
          title: phase.title,
          status: phase.status,
        })),
      ).toEqual([
        { title: "Inspect", status: "done" },
        { title: "Verify", status: "done" },
      ]);
      expect(typeof completed.runId).toBe("string");
      expect(typeof completed.endedAt).toBe("number");
    });

    test(`v${version} publishes worktree entry and return with current snapshot directories`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      initializeActivityRepo(peer);
      await activityTurn(peer, version, sessionId, "activity-enter");
      const snapshot = await peer.result("_otherside/session_activity", { sessionId });
      expect(snapshot.cwd).not.toBe(peer.cwd);
      expect(snapshot.worktree).toMatchObject({ path: snapshot.cwd });
      expect(isRecord(snapshot.worktree) && typeof snapshot.worktree.branch).toBe("string");
      expect(isRecord(snapshot.worktree) && typeof snapshot.worktree.baseSha).toBe("string");
      const entered = await peer.wait(
        (frame) =>
          frame.method === "_otherside/session_cwd_changed" &&
          isRecord(frame.params) &&
          frame.params.cwd === snapshot.cwd,
      );
      expect(entered.params).toMatchObject({
        sessionId,
        cwd: snapshot.cwd,
        worktree: snapshot.worktree,
      });
      await peer.result("session/load", { sessionId, cwd: snapshot.cwd, mcpServers: [] });
      expect(await peer.result("_otherside/session_activity", { sessionId })).toMatchObject({
        cwd: snapshot.cwd,
        worktree: snapshot.worktree,
      });
      await activityTurn(peer, version, sessionId, "activity-exit");
      // Leaving the worktree lands on the original folder with its links resolved.
      const returned = realpathSync(peer.cwd);
      await peer.wait(
        (frame) =>
          frame.method === "_otherside/session_cwd_changed" &&
          isRecord(frame.params) &&
          frame.params.cwd === returned,
      );
      expect(await peer.result("_otherside/session_activity", { sessionId })).toMatchObject({
        cwd: returned,
      });
      expect(
        (await peer.result("_otherside/session_activity", { sessionId })).worktree,
      ).toBeUndefined();
    });

    test(`v${version} reads recorded worktree metadata after reopening a session`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      initializeActivityRepo(peer);
      await activityTurn(peer, version, sessionId, "activity-enter");
      const snapshot = await peer.result("_otherside/session_activity", { sessionId });
      await peer.result("session/close", { sessionId });
      await peer.result("session/load", { sessionId, cwd: snapshot.cwd, mcpServers: [] });
      expect(await peer.result("_otherside/session_activity", { sessionId })).toMatchObject({
        cwd: snapshot.cwd,
        worktree: snapshot.worktree,
      });
    });

    test(`v${version} follows effective shell directory changes`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      mkdirSync(join(peer.cwd, "child"));
      await activityTurn(peer, version, sessionId, "activity-cd");
      // The shell reports the directory it moved to physically, with its links resolved.
      const child = join(realpathSync(peer.cwd), "child");
      expect((await peer.result("_otherside/session_activity", { sessionId })).cwd).toBe(child);
      await peer.wait(
        (frame) =>
          frame.method === "_otherside/session_cwd_changed" &&
          isRecord(frame.params) &&
          frame.params.cwd === child,
      );
    });

    test(`v${version} observes idle agent completion and stops publishing after close`, async () => {
      const { peer, sessionId } = await openActivityPeer(version);
      await activityTurn(peer, version, sessionId, "activity-agent");
      peer.child.send({ kind: "activity-idle", sessionId });
      const completed = await waitForActivity(
        peer,
        "agents",
        (agent) => agent.parentToolCallId === "idle-agent-tool" && agent.status === "completed",
      );
      expect(completed.background).toBe(true);
      expect(typeof completed.summary).toBe("string");
      await peer.result("session/close", { sessionId });
      const count = activitySnapshots(peer).length;
      peer.child.send({ kind: "activity-idle", sessionId });
      await Bun.sleep(450);
      expect(activitySnapshots(peer).length).toBe(count);
    });

    // Windows ends a signalled process at once, so nothing of its own shutdown can run there.
    test.each(
      process.platform === "win32" ? ["eof"] : ["eof", "signal"],
    )(`v${version} shuts down with live background work on %s`, async (ending) => {
      const { peer, sessionId } = await openActivityPeer(version);
      await activityTurn(peer, version, sessionId, "activity-shell");
      await waitForActivity(peer, "tasks", (task) => task.status === "running");
      const pid = Number(readFileSync(join(peer.cwd, "activity.pid"), "utf8"));
      expect(pid).toBeGreaterThan(0);
      if (ending === "eof") peer.child.stdin.end();
      else peer.child.kill("SIGTERM");
      expect(await peer.child.exited).toBe(ending === "eof" ? 0 : 143);
      await peer.reading;
      expect(() => process.kill(pid, 0)).toThrow();
      expect(peer.invalidLines).toEqual([]);
    });
  }
});
