import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { listProviderChoices } from "@/engine/contract/registry.ts";
import { USER_REJECTED_TOOL_RESULT } from "@/engine/queue/runtime/rejection-text.ts";
import { EFFORT_LEVEL_VALUES } from "@/kernel/std/types/effort.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { parseArgs } from "@/modes/args.ts";
import {
  configOption,
  configOptions,
  modelGroups,
  modelOption,
  modelOptions,
  providerGroup,
  providerStatus,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP stdio entry", () => {
  test("parses the acp command without entering piped mode", () => {
    expect(parseArgs(["bun", "otherside", "acp"])).toEqual({ kind: "acp" });
  });
  test.each([
    1, 2,
  ])("negotiates protocol %i and advertises only implemented capabilities", async (version) => {
    const peer = new ProtocolPeer();
    const initialized = await peer.initialize(version);
    expect(initialized.protocolVersion).toBe(version);
    if (version === 2)
      expect(initialized.capabilities).toMatchObject({
        session: { fork: {}, prompt: { image: {}, embeddedContext: {} } },
      });
    else
      expect(initialized.agentCapabilities).toMatchObject({
        loadSession: true,
        sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} },
      });
    expect(initialized._meta).toMatchObject({
      "otherside/clientTools": { fs: false, terminal: false },
    });
    expect(initialized.authMethods).toEqual([]);
  });
  test.each([1, 2])("advertises the catalog capability on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    const initialized = await peer.initialize(version);
    const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
    expect(capabilities).toMatchObject({ _meta: { "otherside/catalog": true } });
    expect(initialized).not.toHaveProperty(version === 1 ? "capabilities" : "agentCapabilities");
    expect(initialized._meta).not.toHaveProperty("otherside/catalog");
  });
  test.each([1, 2])("reads the catalog before any session on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    expect((await peer.request("_otherside/catalog")).error).toMatchObject({ code: -32600 });
    await peer.initialize(version);
    const files = readdirSync(peer.root, { recursive: true }).sort();
    const catalog = await peer.result("_otherside/catalog");
    expect(Object.keys(catalog).sort()).toEqual(["defaults", "models"]);
    expect(catalog.defaults).toEqual({ model: "xai/acp-test-model", effort: null });
    expect((await peer.result("_otherside/catalog", {})).models).toEqual(catalog.models);
    const ids = listProviderChoices().map(({ id }) => id);
    expect(modelGroups(catalog).map((group) => group.groupId ?? group.group)).toEqual(ids);
    for (const [order, id] of ids.entries()) {
      const signedIn = ["xai", "anthropic"].includes(id);
      const group = providerGroup(catalog, id);
      expect(group).toMatchObject({
        [version === 2 ? "groupId" : "group"]: id,
        name: providerDisplayName(id),
        _meta: {
          "otherside/provider": {
            id,
            name: providerDisplayName(id),
            authStatus: signedIn ? "authenticated" : "unauthenticated",
            order,
          },
        },
      });
      expect(group).not.toHaveProperty(version === 2 ? "group" : "groupId");
      if (signedIn) expect(group.options).not.toEqual([]);
      else expect(group.options).toEqual([]);
    }
    expect(providerGroup(catalog, "xai").options).toContainEqual(
      expect.objectContaining({ value: "xai/acp-test-model", name: "Test model" }),
    );
    expect(JSON.stringify(catalog)).not.toMatch(/test-access|test-refresh|test-api-key/);
    expect(await peer.result("session/list")).toEqual({ sessions: [] });
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
    expect(readdirSync(peer.root, { recursive: true }).sort()).toEqual(files);
    expect(peer.updates()).toEqual([]);
    expect(peer.invalidLines).toEqual([]);
  });
  test.each([
    1, 2,
  ])("shares model groups between the catalog and sessions on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(catalog.models).toEqual(configOption(created, "model").options);
    expect((await peer.result("_otherside/catalog")).models).toEqual(catalog.models);
  });
  test.each(
    [1, 2].flatMap((version) =>
      [
        {
          config: { defaultModel: "acp-test-reasoning" },
          model: "xai/acp-test-reasoning",
          effort: "high",
        },
        {
          config: { defaultModel: "acp-test-reasoning", effortLevel: "low" },
          model: "xai/acp-test-reasoning",
          effort: "low",
        },
        {
          config: { defaultModel: "acp-test-compact", effortLevel: "xhigh" },
          model: "xai/acp-test-compact",
          effort: "high",
        },
        {
          config: { effortLevel: "low" },
          model: "xai/acp-test-model",
          effort: null,
        },
        {
          config: { defaultModel: "acp-test-reasoning-alias", effortLevel: "max" },
          model: "xai/acp-test-reasoning",
          effort: "max",
        },
        {
          config: { defaultModel: "" },
          model: "xai/grok-4.7",
          effort: "high",
        },
        {
          config: { defaultModel: "acp-test-removed", effortLevel: "xhigh" },
          model: "xai/grok-4.7",
          effort: "xhigh",
        },
        {
          config: {
            defaultModel: "acp-test-reasoning",
            effortLevel: "low",
            ultracode: true,
            ultracodeEffort: "xhigh",
          },
          model: "xai/acp-test-reasoning",
          effort: "xhigh",
        },
        {
          config: {
            defaultModel: "acp-test-compact",
            ultracode: true,
            ultracodeEffort: "xhigh",
          },
          model: "xai/acp-test-compact",
          effort: "high",
        },
      ].map((selection) => ({ version, ...selection })),
    ),
  )("reports catalog defaults equal to a fresh session on protocol $version with $config", async ({
    version,
    config,
    model,
    effort,
  }) => {
    const peer = new ProtocolPeer(config);
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    expect(catalog.defaults).toEqual({ model, effort });
    expect(modelOptions(catalog).map((option) => option.value)).toContain(model);
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    const effortOption = configOptions(created).find(
      (option) => (option.configId ?? option.id) === "effort",
    );
    expect(catalog.defaults).toEqual({
      model: configOption(created, "model").currentValue,
      effort: effortOption?.currentValue ?? null,
    });
    expect(peer.metadata(String(created.sessionId))).toMatchObject({
      provider: "xai",
      model: model.slice("xai/".length),
      ...(effort ? { effort } : {}),
    });
  });
  test.each([
    1, 2,
  ])("reports the signed-out configured default without substituting a provider on protocol %i", async (version) => {
    const peer = new ProtocolPeer({
      defaultProvider: "codex",
      defaultModel: "acp-test-compact",
      effortLevel: "xhigh",
    });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    expect(catalog.defaults).toEqual({ model: "codex/acp-test-compact", effort: "high" });
    expect(providerStatus(catalog, "codex")).toBe("unauthenticated");
    expect(providerGroup(catalog, "codex").options).toEqual([
      {
        value: "codex/acp-test-compact",
        name: "acp-test-compact",
        _meta: {
          "otherside/model": {
            efforts: EFFORT_LEVEL_VALUES.filter((level) => level !== "xhigh"),
            defaultEffort: "medium",
            ultracode: false,
          },
        },
      },
    ]);
    for (const { id } of listProviderChoices())
      if (id !== "codex" && providerStatus(catalog, id) === "unauthenticated")
        expect(providerGroup(catalog, id).options).toEqual([]);
    expect(providerStatus(catalog, "xai")).toBe("authenticated");
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(catalog.defaults).toEqual({
      model: configOption(created, "model").currentValue,
      effort: configOption(created, "effort").currentValue,
    });
  });
  test.each([
    1, 2,
  ])("fails a signed-out default at prompt time without changing the reported route on protocol %i", async (version) => {
    const peer = new ProtocolPeer({
      defaultProvider: "deepseek",
      defaultModel: "deepseek-v4-pro",
      effortLevel: "high",
    });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    expect(catalog.defaults).toEqual({ model: "deepseek/deepseek-v4-pro", effort: "high" });
    expect(providerStatus(catalog, "deepseek")).toBe("unauthenticated");
    const sessionId = await peer.session();
    const prompted = await peer.prompt(sessionId, "hello");
    const error = {
      code: -32603,
      message:
        "unknown (deepseek/deepseek-v4-pro): no deepseek API key found — set $OTHERSIDE_DEEPSEEK_API_KEY or sign in to DeepSeek in your client's account settings",
    };
    if (version === 1) expect(prompted.error).toEqual(error);
    else {
      expect(prompted.result).toEqual({});
      expect((await peer.idle(sessionId)).error).toEqual(error);
    }
    expect((await peer.result("_otherside/catalog")).defaults).toEqual(catalog.defaults);
  });
  test.each([
    1, 2,
  ])("notifies configured default route and effort changes on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning", effortLevel: "low" });
    await peer.initialize(version);
    for (const { config, defaults } of [
      {
        config: {
          defaultProvider: "codex",
          defaultModel: "acp-test-compact",
          effortLevel: "xhigh",
        },
        defaults: { model: "codex/acp-test-compact", effort: "high" },
      },
      {
        config: { effortLevel: "low" },
        defaults: { model: "codex/acp-test-compact", effort: "low" },
      },
    ]) {
      peer.frames.length = 0;
      peer.configure(config);
      const notification = await peer.wait(
        (frame) => frame.method === "_otherside/catalog_changed",
      );
      expect(notification).not.toHaveProperty("id");
      if (!isRecord(notification.params)) throw new Error("Missing catalog notification params");
      expect(notification.params.defaults).toEqual(defaults);
      expect(await peer.result("_otherside/catalog")).toEqual(notification.params);
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/catalog_changed"),
      ).toHaveLength(1);
      expect(await peer.result("session/list")).toEqual({ sessions: [] });
      expect(peer.updates()).toEqual([]);
    }
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(configOption(created, "model").currentValue).toBe("codex/acp-test-compact");
    expect(configOption(created, "effort").currentValue).toBe("low");
    peer.frames.length = 0;
    peer.configure({
      defaultProvider: "codex",
      defaultModel: "acp-test-reasoning",
      effortLevel: "max",
    });
    const changed = await peer.wait((frame) => frame.method === "_otherside/catalog_changed");
    if (!isRecord(changed.params)) throw new Error("Missing catalog notification params");
    expect(changed.params.defaults).toEqual({
      model: "codex/acp-test-reasoning",
      effort: "max",
    });
    expect(providerGroup(changed.params, "codex").options).toEqual([
      expect.objectContaining({ value: "codex/acp-test-reasoning" }),
    ]);
    const resumed = await peer.result("session/resume", {
      sessionId: created.sessionId,
      cwd: peer.cwd,
      mcpServers: [],
    });
    expect(configOption(resumed, "model").currentValue).toBe("codex/acp-test-compact");
    expect(configOption(resumed, "effort").currentValue).toBe("low");
    expect(providerGroup(resumed, "codex").options).toEqual([
      expect.objectContaining({ value: "codex/acp-test-compact" }),
    ]);
    expect(peer.updates().filter((update) => update.sessionUpdate !== "usage_update")).toEqual([]);
  });
  test.each([
    1, 2,
  ])("exposes effort metadata before any session on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning" });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    expect(modelOption(catalog, "xai/acp-test-reasoning")).toEqual({
      value: "xai/acp-test-reasoning",
      name: "acp-test-reasoning",
      _meta: {
        "otherside/model": {
          efforts: [...EFFORT_LEVEL_VALUES],
          defaultEffort: "high",
          ultracode: false,
        },
      },
    });
    expect(modelOption(catalog, "xai/acp-test-compact")).toMatchObject({
      _meta: {
        "otherside/model": {
          efforts: EFFORT_LEVEL_VALUES.filter((level) => level !== "xhigh"),
          defaultEffort: "medium",
        },
      },
    });
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(catalog.models).toEqual(configOption(created, "model").options);
    expect(configOption(created, "effort").options).toEqual(
      EFFORT_LEVEL_VALUES.map((value) => ({ value, name: value })),
    );
    expect(configOption(created, "effort").currentValue).toBe("high");
    const selected = await peer.result("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "xai/acp-test-compact",
      type: "id",
    });
    expect(selected.configOptions).toBeArray();
    expect(configOption(selected, "effort").options).toEqual(
      EFFORT_LEVEL_VALUES.filter((level) => level !== "xhigh").map((value) => ({
        value,
        name: value,
      })),
    );
    expect(catalog.models).toEqual(configOption(selected, "model").options);
  });
  test.each([
    1, 2,
  ])("exposes empty effort metadata for an effort-less model on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ effortLevel: "low" });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    expect(modelOption(catalog, "xai/acp-test-model")).toEqual({
      value: "xai/acp-test-model",
      name: "Test model",
      _meta: { "otherside/model": { efforts: [], defaultEffort: null, ultracode: false } },
    });
    expect(modelOption(catalog, "xai/acp-test-reasoning")).toMatchObject({
      _meta: { "otherside/model": { defaultEffort: "high" } },
    });
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(
      configOptions(created).some((option) => (option.configId ?? option.id) === "effort"),
    ).toBe(false);
    expect(catalog.models).toEqual(configOption(created, "model").options);
  });
  test.each(
    [1, 2].flatMap((version) => [false, true].map((ultracode) => ({ version, ultracode }))),
  )("advertises Ultracode availability independently of current state $ultracode on protocol $version", async ({
    version,
    ultracode,
  }) => {
    const peer = new ProtocolPeer({
      defaultModel: "acp-test-reasoning",
      enableWorkflows: true,
      ultracode,
    });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    for (const option of modelOptions(catalog))
      expect(option).toMatchObject({
        _meta: { "otherside/model": { efforts: expect.any(Array), ultracode: true } },
      });
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(configOption(created, "ultracode").currentValue).toBe(ultracode);
    expect(catalog.models).toEqual(configOption(created, "model").options);
  });
  test.each([
    1, 2,
  ])("makes Ultracode unavailable in model metadata when workflows are disabled on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning", enableWorkflows: false });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    for (const option of modelOptions(catalog))
      expect(option).toMatchObject({ _meta: { "otherside/model": { ultracode: false } } });
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(
      configOptions(created).some((option) => (option.configId ?? option.id) === "ultracode"),
    ).toBe(false);
    expect(catalog.models).toEqual(configOption(created, "model").options);
  });
  test.each([
    1, 2,
  ])("keeps effort metadata on a signed-out session's current model on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultProvider: "codex", defaultModel: "acp-test-reasoning" });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    expect(providerGroup(catalog, "codex").options).toHaveLength(1);
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(catalog.models).toEqual(configOption(created, "model").options);
    expect(modelOption(created, "codex/acp-test-reasoning")).toEqual({
      value: "codex/acp-test-reasoning",
      name: "acp-test-reasoning",
      _meta: {
        "otherside/model": {
          efforts: [...EFFORT_LEVEL_VALUES],
          defaultEffort: "high",
          ultracode: false,
        },
      },
    });
    expect(configOption(created, "effort").options).toEqual(
      EFFORT_LEVEL_VALUES.map((value) => ({ value, name: value })),
    );
  });
  test.each([
    1, 2,
  ])("keeps only the effort-less default in its signed-out catalog group on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultProvider: "codex" });
    await peer.initialize(version);
    const catalog = await peer.result("_otherside/catalog");
    expect(providerStatus(catalog, "codex")).toBe("unauthenticated");
    expect(providerGroup(catalog, "codex").options).toEqual([
      {
        value: "codex/acp-test-model",
        name: "Test model",
        _meta: { "otherside/model": { efforts: [], defaultEffort: null, ultracode: false } },
      },
    ]);
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(catalog.models).toEqual(configOption(created, "model").options);
    expect((await peer.result("_otherside/catalog")).models).toEqual(catalog.models);
  });
  test.each([
    1, 2,
  ])("notifies catalog changes without an open session on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    for (const [command, status] of [
      ["route-sign-in", "authenticated"],
      ["route-sign-out", "unauthenticated"],
    ]) {
      peer.frames.length = 0;
      peer.child.send(command);
      const notification = await peer.wait(
        (frame) => frame.method === "_otherside/catalog_changed",
      );
      expect(notification).not.toHaveProperty("id");
      if (!isRecord(notification.params)) throw new Error("Missing catalog notification params");
      expect(providerStatus(notification.params, "codex")).toBe(status);
      expect(notification.params.defaults).toEqual({ model: "xai/acp-test-model", effort: null });
      expect(providerGroup(notification.params, "codex").options).toEqual(
        status === "unauthenticated"
          ? []
          : expect.arrayContaining([
              expect.objectContaining({ value: "codex/acp-test-model", name: "Test model" }),
            ]),
      );
      expect(await peer.result("_otherside/catalog")).toEqual(notification.params);
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/catalog_changed"),
      ).toHaveLength(1);
      expect(peer.updates()).toEqual([]);
      expect(await peer.result("session/list")).toEqual({ sessions: [] });
      expect(existsSync(join(peer.root, "sessions"))).toBe(false);
    }
    expect(JSON.stringify(peer.frames)).not.toMatch(/test-access|test-refresh/);
    expect(peer.invalidLines).toEqual([]);
  });
  test.each([
    1, 2,
  ])("keeps method-not-found for unknown extensions on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    for (const method of ["_otherside/unknown", "_otherside/catalog_changed", "unknown"]) {
      expect((await peer.request(method)).error).toEqual({
        code: -32601,
        message: `Method not found: ${method}`,
      });
    }
    peer.notify("_otherside/unknown", {});
    expect(await peer.result("session/list")).toEqual({ sessions: [] });
  });
  test("streams a real engine turn and usage, with clean stdout", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    expect((await peer.prompt(sessionId, "hello")).result).toEqual({});
    const idle = await peer.idle(sessionId);
    expect(idle.stopReason).toBe("end_turn");
    expect(idle.usage).toMatchObject({
      totalTokens: 18,
      inputTokens: 12,
      outputTokens: 3,
      cachedReadTokens: 2,
      thoughtTokens: 1,
    });
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Considering the request." },
      }),
    );
    expect(
      peer
        .updates()
        .filter((update) => update.sessionUpdate === "agent_message_chunk")
        .map((update) => update.content),
    ).toEqual([
      { type: "text", text: "Hello " },
      { type: "text", text: "world" },
    ]);
    expect(
      peer.frames.filter(
        (frame) => typeof frame.method === "string" && /^(fs|terminal)\//.test(frame.method),
      ),
    ).toEqual([]);
    expect(peer.invalidLines).toEqual([]);
  });
  test.each(
    [1, 2].flatMap((version) =>
      ["allow_once", "allow_always", "reject_once"].map((optionId) => ({ version, optionId })),
    ),
  )("maps permission $optionId onto guarded Write execution on protocol $version", async ({
    version,
    optionId,
  }) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "write");
    const permission = await peer.wait((frame) => frame.method === "session/request_permission");
    const toolCall = {
      toolCallId: "tool-write",
      status: "pending",
      kind: "edit",
      locations: [{ path: join(peer.cwd, "write.txt") }],
    };
    expect(permission.params).toMatchObject({
      sessionId,
      ...(version === 2 ? { subject: { type: "tool_call", toolCall } } : { toolCall }),
      options: [
        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
        { optionId: "allow_always", kind: "allow_always", name: "Always allow this operation" },
        { optionId: "reject_once", kind: "reject_once", name: "Deny" },
      ],
    });
    peer.send({ id: permission.id, result: { outcome: { outcome: "selected", optionId } } });
    await prompting;
    if (version === 2) await peer.idle(sessionId);
    expect(existsSync(join(peer.cwd, "write.txt"))).toBe(optionId !== "reject_once");
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-write",
        status: optionId === "reject_once" ? "failed" : "completed",
      }),
    );
    if (optionId !== "reject_once") {
      expect(readFileSync(join(peer.cwd, "write.txt"), "utf8")).toBe("actual file content\n");
      expect(JSON.stringify(peer.updates())).toContain(
        version === 2 ? "git_patch" : '"type":"diff"',
      );
      expect(JSON.stringify(peer.updates())).toContain("+actual file content");
    }
    if (optionId === "allow_always")
      expect(readFileSync(join(peer.cwd, ".otherside/settings.local.json"), "utf8")).toContain(
        "Write",
      );
  });
  test.each([
    1, 2,
  ])("fails every call of a response whose first call is denied, each with the decline, on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "pair");
    const permission = await peer.wait((frame) => frame.method === "session/request_permission");
    peer.send({
      id: permission.id,
      result: { outcome: { outcome: "selected", optionId: "reject_once" } },
    });
    await prompting;
    if (version === 2) await peer.idle(sessionId);
    const calls = ["tool-pair-first", "tool-pair-second"];
    const settled = peer
      .updates()
      .filter((update) => update.status === "failed" || update.status === "completed");
    expect(settled.map((update) => [update.toolCallId, update.status])).toEqual(
      calls.map((id) => [id, "failed"]),
    );
    for (const update of settled) expect(update.rawOutput).toBe(USER_REJECTED_TOOL_RESULT);
    expect(
      peer.frames.filter((frame) => frame.method === "session/request_permission"),
    ).toHaveLength(1);
    const records = peer.records(sessionId);
    expect(
      records.flatMap((record) => (record.type === "tool_call" ? [record.call_id] : [])),
    ).toEqual(calls);
    expect(
      records.flatMap((record) =>
        record.type === "tool_result" ? [[record.call_id, record.result, record.is_error]] : [],
      ),
    ).toEqual(calls.map((id) => [id, USER_REJECTED_TOOL_RESULT, true]));
    expect(existsSync(join(peer.cwd, "first.txt"))).toBe(false);
    expect(existsSync(join(peer.cwd, "second.txt"))).toBe(false);
  });
  test.each([
    1, 2,
  ])("carries Edit permission kinds and Read locations on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    const filePath = join(peer.cwd, "edit.txt");
    writeFileSync(filePath, "before\n");
    const prompting = peer.prompt(sessionId, "edit");
    const permission = await peer.wait((frame) => frame.method === "session/request_permission");
    const toolCall = {
      toolCallId: "tool-edit",
      title: "Edit",
      kind: "edit",
      status: "pending",
      locations: [{ path: filePath }],
    };
    expect(permission.params).toMatchObject({
      sessionId,
      ...(version === 2 ? { subject: { type: "tool_call", toolCall } } : { toolCall }),
    });
    peer.send({
      id: permission.id,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    await prompting;
    if (version === 2) await peer.idle(sessionId);
    expect(readFileSync(filePath, "utf8")).toBe("after\n");
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({
        toolCallId: "tool-edit-read",
        kind: "read",
        locations: [{ path: filePath }],
      }),
    );
    expect(peer.invalidLines).toEqual([]);
  });
  test.each([1, 2])("carries a single-select question on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version, { elicitation: { form: {} } });
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "ask-single");
    const question = await peer.wait(
      (frame) => frame.method === (version === 2 ? "elicitation/create" : "session/elicitation"),
    );
    expect(question.params).toMatchObject({
      sessionId,
      mode: "form",
      requestedSchema: {
        type: "object",
        required: ["question_1"],
        properties: {
          question_1: {
            type: "string",
            title: "Runtime",
            description: "Which runtime?",
            enum: ["Bun", "Node"],
          },
        },
      },
    });
    peer.send({ id: question.id, result: { action: "accept", content: { question_1: "Node" } } });
    await prompting;
    if (version === 2) await peer.idle(sessionId);
    expect(peer.toolResult().content).toContain('"Which runtime?"="Node"');
    expect(peer.toolResult().is_error).not.toBe(true);
    expect(peer.frames.some((frame) => frame.method === "session/request_permission")).toBe(false);
  });
  test.each([1, 2])("keeps every multi-select answer on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version, { elicitation: { form: {} } });
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "ask-multi");
    const question = await peer.wait(
      (frame) => frame.method === (version === 2 ? "elicitation/create" : "session/elicitation"),
    );
    expect(question.params).toMatchObject({
      requestedSchema: {
        properties: {
          question_1: {
            type: "array",
            items: { type: "string", enum: ["Lint", "Types", "Tests"] },
          },
        },
      },
    });
    peer.send({
      id: question.id,
      result: { action: "accept", content: { question_1: ["Lint", "Tests", "Custom check"] } },
    });
    await prompting;
    if (version === 2) await peer.idle(sessionId);
    expect(peer.toolResult().content).toContain('"Which checks?"="Lint, Tests, Custom check"');
  });
  test("returns the free-text Other answer without substituting a choice", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, { elicitation: { form: {} } });
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "ask-other");
    const question = await peer.wait((frame) => frame.method === "elicitation/create");
    peer.send({
      id: question.id,
      result: { action: "accept", content: { question_1: "A custom runtime\nwith details" } },
    });
    await peer.idle(sessionId);
    expect(peer.toolResult().content).toContain(
      '"Which runtime?"="A custom runtime\nwith details"',
    );
  });
  test("answers several questions atomically in their original order", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, { elicitation: { form: {} } });
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "ask-many");
    const question = await peer.wait((frame) => frame.method === "elicitation/create");
    expect(question.params).toMatchObject({
      requestedSchema: { required: ["question_1", "question_2"] },
    });
    peer.send({
      id: question.id,
      result: { action: "accept", content: { question_2: ["Types", "Tests"], question_1: "Bun" } },
    });
    await peer.idle(sessionId);
    expect(peer.toolResult().content).toContain(
      '"Which runtime?"="Bun", "Which checks?"="Types, Tests"',
    );
    expect(peer.frames.filter((frame) => frame.method === "elicitation/create")).toHaveLength(1);
  });
  test.each([
    { action: "decline" },
    { action: "cancel" },
    { action: "accept", content: {} },
    { action: "accept", content: { question_1: 3 } },
    { action: "accept", content: { question_1: ["Bun", "Node"] } },
    { action: "accept", content: { question_1: "" } },
    { action: "unknown" },
  ])("closes questions without inventing answers for %j", async (result) => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, { elicitation: { form: {} } });
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "ask-single");
    const question = await peer.wait((frame) => frame.method === "elicitation/create");
    peer.send({ id: question.id, result });
    await peer.idle(sessionId);
    expect(peer.toolResult().content).toBe("The user cancelled the questions without answering.");
  });
  test.each([
    1, 2,
  ])("cancels a pending question and rejects its late answer during another question on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version, { elicitation: { form: {} } });
    const method = version === 2 ? "elicitation/create" : "session/elicitation";
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "ask-pending");
    const cancelled = await peer.wait((frame) => frame.method === method);
    peer.notify("session/cancel", { sessionId });
    const prompted = await prompting;
    expect(version === 2 ? (await peer.idle(sessionId)).stopReason : prompted.result).toEqual(
      version === 2 ? "cancelled" : expect.objectContaining({ stopReason: "cancelled" }),
    );
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-ask-pending",
        status: version === 2 ? "cancelled" : "failed",
      }),
    );
    peer.frames.length = 0;
    const nextPrompt = peer.prompt(sessionId, "ask-next");
    const next = await peer.wait((frame) => frame.method === method);
    expect(next.id).not.toBe(cancelled.id);
    peer.send({
      id: cancelled.id,
      result: { action: "accept", content: { question_1: "LATE ANSWER" } },
    });
    await peer.result("session/list", {});
    expect(peer.updates().some((update) => update.state === "idle")).toBe(false);
    peer.send({ id: next.id, result: { action: "accept", content: { question_1: "Node" } } });
    await nextPrompt;
    if (version === 2) await peer.idle(sessionId);
    expect(peer.toolResult().content).toContain('"Which runtime?"="Node"');
    peer.frames.length = 0;
    await peer.result("session/load", { sessionId, cwd: peer.cwd });
    expect(JSON.stringify(peer.frames)).not.toContain("LATE ANSWER");
  });
  test.each([
    {},
    { elicitation: { url: {} } },
  ])("uses the headless question denial without form capability %j", async (capabilities) => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, capabilities);
    const sessionId = await peer.session();
    await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
    await peer.prompt(sessionId, "ask-single");
    await peer.idle(sessionId);
    expect(peer.toolResult()).toMatchObject({
      is_error: true,
      content:
        "Permission denied: this tool needs interactive approval, unavailable in headless (--print) mode. Re-run with --permission-mode acceptEdits, --allowedTools, or --dangerously-skip-permissions to authorize it.",
    });
    expect(
      peer.frames.some(
        (frame) => typeof frame.method === "string" && frame.method.includes("elicitation"),
      ),
    ).toBe(false);
  });
  test("accepts embedded text and images and replays their saved content", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    const image = {
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
    };
    await peer.result("session/prompt", {
      sessionId,
      prompt: [
        { type: "text", text: "hello" },
        image,
        {
          type: "resource",
          resource: {
            uri: "file:///workspace/context.ts",
            text: "embedded context",
            mimeType: "text/plain",
          },
        },
      ],
    });
    expect(await peer.idle(sessionId)).not.toHaveProperty("error");
    peer.frames.length = 0;
    await peer.result("session/load", { sessionId, cwd: peer.cwd });
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({ sessionUpdate: "user_message_chunk", content: image }),
    );
    expect(JSON.stringify(peer.updates())).toContain("embedded context");
  });
  test.each([1, 2])("surfaces a failed provider request on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    const prompted = await peer.prompt(sessionId, "fail");
    if (version === 1)
      expect(prompted.error).toMatchObject({
        code: -32603,
        message: expect.stringContaining("Deterministic provider failure"),
      });
    else
      expect((await peer.idle(sessionId)).error).toMatchObject({
        code: -32603,
        message: expect.stringContaining("Deterministic provider failure"),
      });
  });
  test("cancels a pending permission without a client answer", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "write-pending");
    const permission = await peer.wait((frame) => frame.method === "session/request_permission");
    peer.notify("session/cancel", { sessionId });
    expect((await peer.idle(sessionId)).stopReason).toBe("cancelled");
    peer.send({
      id: permission.id,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    expect(existsSync(join(peer.cwd, "write-pending.txt"))).toBe(false);
  });
  test("cancels an in-flight provider stream and can prompt again", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "hold");
    await peer.wait((frame) => JSON.stringify(frame).includes('"text":"Waiting"'));
    peer.notify("session/cancel", { sessionId });
    expect((await peer.idle(sessionId)).stopReason).toBe("cancelled");
    peer.frames.length = 0;
    await peer.prompt(sessionId, "hello");
    expect((await peer.idle(sessionId)).stopReason).toBe("end_turn");
  });
  test("loads saved history, resumes without replay, lists, forks and closes", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "hello");
    await peer.idle(sessionId);
    await peer.result("session/close", { sessionId });
    peer.frames.length = 0;
    await peer.result("session/resume", { sessionId, cwd: peer.cwd, mcpServers: [] });
    expect(peer.updates().filter((update) => update.sessionUpdate !== "usage_update")).toEqual([]);
    await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "hello" },
      }),
    );
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello world" },
      }),
    );
    const fork = await peer.result("session/fork", { sessionId, cwd: peer.cwd, mcpServers: [] });
    expect(fork.sessionId).not.toBe(sessionId);
    const listed = await peer.result("session/list", { cwd: peer.cwd });
    expect(listed.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId }),
        expect.objectContaining({ sessionId: fork.sessionId }),
      ]),
    );
    await peer.result("session/close", { sessionId });
    expect((await peer.prompt(sessionId, "hello")).error).toBeDefined();
  });
  test("selects provider-qualified routes, rejects ambiguity, and persists permission modes", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    expect(
      (await peer.request("session/set_model", { sessionId, modelId: "acp-test-model" })).error,
    ).toMatchObject({ code: -32602 });
    await peer.result("session/set_model", { sessionId, modelId: "anthropic/acp-test-model" });
    await peer.prompt(sessionId, "route");
    await peer.idle(sessionId);
    expect(JSON.stringify(peer.updates())).toContain("anthropic/acp-test-model");
    await peer.result("session/set_config_option", {
      sessionId,
      configId: "model",
      type: "id",
      value: "xai/acp-test-model",
    });
    for (const modeId of ["accept-edits", "yolo", "default"]) {
      await peer.result("session/set_mode", { sessionId, modeId });
    }
    await peer.result("session/set_mode", { sessionId, modeId: "accept-edits" });
    await peer.result("session/close", { sessionId });
    const resumed = await peer.result("session/resume", { sessionId, cwd: peer.cwd });
    expect(resumed.configOptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ configId: "mode", currentValue: "accept-edits" }),
      ]),
    );
    peer.frames.length = 0;
    await peer.prompt(sessionId, "write-mode");
    await peer.idle(sessionId);
    expect(peer.frames.some((frame) => frame.method === "session/request_permission")).toBe(false);
    expect(existsSync(join(peer.cwd, "write-mode.txt"))).toBe(true);
  });
  test.each([
    1, 2,
  ])("groups models by provider with availability metadata on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    const groups = modelGroups(created);
    const ids = listProviderChoices().map(({ id }) => id);
    expect(groups.map((group) => group.groupId ?? group.group)).toEqual(ids);
    for (const [order, id] of ids.entries()) {
      const signedIn = ["xai", "anthropic"].includes(id);
      const group = providerGroup(created, id);
      expect(group).toMatchObject({
        [version === 2 ? "groupId" : "group"]: id,
        name: providerDisplayName(id),
        _meta: {
          "otherside/provider": {
            id,
            name: providerDisplayName(id),
            authStatus: signedIn ? "authenticated" : "unauthenticated",
            order,
          },
        },
      });
      expect(group).not.toHaveProperty(version === 2 ? "group" : "groupId");
      const options = group.options;
      if (!Array.isArray(options) || !options.every(isRecord)) throw new Error("Invalid models");
      if (!signedIn) expect(options).toEqual([]);
      else {
        expect(options.length).toBeGreaterThan(0);
        expect(options.every((option) => String(option.value).startsWith(`${id}/`))).toBe(true);
      }
    }
    expect(providerGroup(created, "xai").options).toContainEqual(
      expect.objectContaining({ value: "xai/acp-test-model", name: "Test model" }),
    );
    if (version === 1) {
      expect(created.models).toMatchObject({
        currentModelId: "xai/acp-test-model",
        availableModels: expect.arrayContaining([
          { modelId: "xai/acp-test-model", name: "Test model (xai)" },
        ]),
      });
      expect(JSON.stringify(created.models)).not.toContain("codex/");
    }
  });
  test.each([
    1, 2,
  ])("lists the current model when its provider is signed out at session open on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultProvider: "codex" });
    await peer.initialize(version);
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    const sessionId = String(created.sessionId);
    expect(configOption(created, "model").currentValue).toBe("codex/acp-test-model");
    expect(providerStatus(created, "codex")).toBe("unauthenticated");
    expect(providerGroup(created, "codex").options).toEqual([
      expect.objectContaining({ value: "codex/acp-test-model", name: "Test model" }),
    ]);
    await peer.result("session/close", { sessionId });
    const resumed = await peer.result("session/resume", { sessionId, cwd: peer.cwd });
    expect(configOption(resumed, "model").currentValue).toBe("codex/acp-test-model");
    expect(providerStatus(resumed, "codex")).toBe("unauthenticated");
    expect(providerGroup(resumed, "codex").options).toEqual([
      expect.objectContaining({ value: "codex/acp-test-model", name: "Test model" }),
    ]);
    const switched = await peer.result("session/set_config_option", {
      sessionId,
      configId: "model",
      type: "id",
      value: "xai/acp-test-model",
    });
    expect(providerGroup(switched, "codex").options).toEqual([]);
  });
  test.each([
    1, 2,
  ])("keeps the current model visible with an auth hint after provider sign-out on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "route-sign-in");
    if (version === 2) await peer.idle(sessionId);
    await peer.result("session/set_model", { sessionId, modelId: "codex/acp-test-model" });
    peer.frames.length = 0;
    await peer.prompt(sessionId, "route-sign-out");
    if (version === 2) await peer.idle(sessionId);
    await peer.wait(
      (frame) =>
        frame.method === "session/update" &&
        isRecord(frame.params) &&
        frame.params.sessionId === sessionId &&
        isRecord(frame.params.update) &&
        frame.params.update.sessionUpdate === "config_option_update",
    );
    const update = peer.updates().find((update) => update.sessionUpdate === "config_option_update");
    if (!update) throw new Error("Missing sign-out options update");
    expect(configOption(update, "model").currentValue).toBe("codex/acp-test-model");
    expect(providerStatus(update, "codex")).toBe("unauthenticated");
    expect(providerGroup(update, "codex").options).toEqual([
      expect.objectContaining({ value: "codex/acp-test-model", name: "Test model" }),
    ]);
    const rejected = await peer.request("session/set_model", {
      sessionId,
      modelId: "codex/acp-test-model",
    });
    expect(rejected.error).toMatchObject({ code: -32602 });
    const rebuilt = await peer.result("session/set_config_option", {
      sessionId,
      configId: "mode",
      type: "id",
      value: "default",
    });
    expect(configOption(rebuilt, "model").currentValue).toBe("codex/acp-test-model");
    expect(providerGroup(rebuilt, "codex").options).toEqual([
      expect.objectContaining({ value: "codex/acp-test-model", name: "Test model" }),
    ]);
  });
  test("uses configured environment availability", async () => {
    const peer = new ProtocolPeer({}, { OTHERSIDE_DEEPSEEK_API_KEY: "test-environment-key" });
    await peer.initialize();
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(providerStatus(created, "deepseek")).toBe("authenticated");
    expect(providerGroup(created, "deepseek").options).not.toEqual([]);
    expect(JSON.stringify(created)).not.toContain("test-environment-key");
    expect(JSON.stringify(created)).not.toContain("test-access");
  });
  test.each(
    [1, 2].flatMap((version) =>
      ["session/set_model", "session/set_config_option"].map((method) => ({ version, method })),
    ),
  )("rejects signed-out model selection through $method on protocol $version", async ({
    version,
    method,
  }) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    const before = peer.metadata(sessionId);
    const result = await peer.request(method, {
      sessionId,
      modelId: "codex/acp-test-model",
      configId: "model",
      value: "codex/acp-test-model",
      type: "id",
    });
    expect(result.error).toMatchObject({
      code: -32602,
      message: "Sign in to Codex before selecting a model.",
    });
    expect(peer.metadata(sessionId)).toEqual(before);
    expect(peer.updates().some((update) => update.sessionUpdate === "config_option_update")).toBe(
      false,
    );
  });
  test.each([
    1, 2,
  ])("refreshes all open sessions after credential changes on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    const otherSessionId = await peer.session();
    for (const [prompt, status] of [
      ["route-sign-in", "authenticated"],
      ["route-sign-out", "unauthenticated"],
    ]) {
      peer.frames.length = 0;
      await peer.prompt(sessionId, String(prompt));
      for (const id of [sessionId, otherSessionId]) {
        const frame = await peer.wait(
          (frame) =>
            frame.method === "session/update" &&
            isRecord(frame.params) &&
            frame.params.sessionId === id &&
            isRecord(frame.params.update) &&
            frame.params.update.sessionUpdate === "config_option_update",
        );
        if (!isRecord(frame.params) || !isRecord(frame.params.update))
          throw new Error("Invalid update");
        expect(providerStatus(frame.params.update, "codex")).toBe(status);
        expect(providerGroup(frame.params.update, "codex").options).toEqual(
          status === "unauthenticated"
            ? []
            : expect.arrayContaining([
                expect.objectContaining({ value: "codex/acp-test-model", name: "Test model" }),
              ]),
        );
      }
      const catalogUpdate = await peer.wait(
        (frame) => frame.method === "_otherside/catalog_changed",
      );
      if (!isRecord(catalogUpdate.params)) throw new Error("Missing catalog notification params");
      expect(providerStatus(catalogUpdate.params, "codex")).toBe(status);
      expect(
        peer.frames.filter((frame) => frame.method === "_otherside/catalog_changed"),
      ).toHaveLength(1);
      if (version === 2) await peer.idle(sessionId);
    }
    const rebuilt = await peer.result("session/set_config_option", {
      sessionId,
      configId: "mode",
      type: "id",
      value: "default",
    });
    expect(providerStatus(rebuilt, "codex")).toBe("unauthenticated");
    await peer.result("session/close", { sessionId: otherSessionId });
    peer.frames.length = 0;
    await peer.prompt(sessionId, "route-sign-in");
    if (version === 2) await peer.idle(sessionId);
    expect(
      peer.frames.some(
        (frame) =>
          frame.method === "session/update" &&
          isRecord(frame.params) &&
          frame.params.sessionId === otherSessionId,
      ),
    ).toBe(false);
    await peer.result("session/set_model", { sessionId, modelId: "codex/acp-test-model" });
    expect(peer.metadata(sessionId)).toMatchObject({ provider: "codex", model: "acp-test-model" });
  });
  test.each([
    1, 2,
  ])("offers route-specific effort separately from Ultracode on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning", enableWorkflows: true });
    await peer.initialize(version);
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    const sessionId = String(created.sessionId);
    expect(configOptions(created).map((option) => option.configId ?? option.id)).toEqual([
      "model",
      "effort",
      "ultracode",
      "mode",
    ]);
    expect(configOption(created, "effort")).toMatchObject({
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: EFFORT_LEVEL_VALUES.map((value) => ({ value, name: value })),
    });
    expect(configOption(created, "ultracode")).toMatchObject({
      name: "Ultracode",
      type: "boolean",
      currentValue: false,
    });
    expect(configOption(created, "ultracode")).not.toHaveProperty("category");
    const compact = await peer.result("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "xai/acp-test-compact",
      type: "id",
    });
    expect(configOption(compact, "effort")).toMatchObject({
      currentValue: "medium",
      options: EFFORT_LEVEL_VALUES.filter((value) => value !== "xhigh").map((value) => ({
        value,
        name: value,
      })),
    });
    expect(
      (
        await peer.request("session/set_config_option", {
          sessionId,
          configId: "effort",
          type: "id",
          value: "xhigh",
        })
      ).error,
    ).toMatchObject({ code: -32602 });
    const effortless = await peer.result("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "xai/acp-test-model",
      type: "id",
    });
    expect(configOptions(effortless).map((option) => option.configId ?? option.id)).toEqual([
      "model",
      "ultracode",
      "mode",
    ]);
  });
  test.each([
    { state: "by default", config: {} },
    { state: "when workflows are disabled", config: { enableWorkflows: false } },
  ])("hides and rejects Ultracode $state", async ({ config }) => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning", ...config });
    await peer.initialize();
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(configOptions(created).map((option) => option.configId)).toEqual([
      "model",
      "effort",
      "mode",
    ]);
    expect(
      (
        await peer.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "ultracode",
          type: "boolean",
          value: true,
        })
      ).error,
    ).toMatchObject({ code: -32602 });
  });
  test.each([
    1, 2,
  ])("keeps effort across Ultracode changes and persists the resulting state on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning", enableWorkflows: true });
    const configPath = join(peer.root, "config/settings.json");
    const originalConfig = readFileSync(configPath, "utf8");
    await peer.initialize(version);
    const sessionId = await peer.session();
    const set = (configId: string, value: string | boolean): Promise<Frame> =>
      peer.result("session/set_config_option", {
        sessionId,
        configId,
        value,
        type: typeof value === "boolean" ? "boolean" : "id",
      });
    await set("effort", "max");
    const enabled = await set("ultracode", true);
    expect(configOption(enabled, "effort").currentValue).toBe("max");
    expect(configOption(enabled, "ultracode").currentValue).toBe(true);
    const adjusted = await set("effort", "low");
    expect(configOption(adjusted, "effort").currentValue).toBe("low");
    expect(configOption(adjusted, "ultracode").currentValue).toBe(true);
    expect(peer.metadata(sessionId)).toMatchObject({ effort: "low", ultracode: true });
    const switched = await set("model", "xai/acp-test-compact");
    expect(configOption(switched, "effort").currentValue).toBe("medium");
    expect(configOption(switched, "ultracode").currentValue).toBe(true);
    expect(peer.metadata(sessionId)).toMatchObject({
      model: "acp-test-compact",
      effort: "medium",
      ultracode: true,
    });
    await set("effort", "low");
    const disabled = await set("ultracode", false);
    expect(configOption(disabled, "effort").currentValue).toBe("low");
    expect(configOption(disabled, "ultracode").currentValue).toBe(false);
    expect(peer.metadata(sessionId)).toMatchObject({ effort: "low", ultracode: false });
    await peer.result("session/close", { sessionId });
    const resumed = await peer.result("session/resume", { sessionId, cwd: peer.cwd });
    expect(configOption(resumed, "effort").currentValue).toBe("low");
    expect(configOption(resumed, "ultracode").currentValue).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(originalConfig);
  });
  test.each([
    {
      config: { defaultModel: "acp-test-compact", effortLevel: "xhigh" },
      effort: "high",
      ultracode: false,
    },
    {
      config: {
        defaultModel: "acp-test-reasoning",
        effortLevel: "low",
        ultracode: true,
        ultracodeEffort: "xhigh",
      },
      effort: "xhigh",
      ultracode: true,
    },
  ])("seeds a fresh session from its effort and Ultracode configuration %j", async ({
    config,
    effort,
    ultracode,
  }) => {
    const peer = new ProtocolPeer({ ...config, enableWorkflows: true });
    await peer.initialize();
    const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers: [] });
    expect(configOption(created, "effort").currentValue).toBe(effort);
    expect(configOption(created, "ultracode").currentValue).toBe(ultracode);
    expect(peer.metadata(String(created.sessionId))).toMatchObject({ effort, ultracode });
  });
  test.each([
    1, 2,
  ])("changes effort and Ultracode without cancelling an active turn on protocol %i", async (version) => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning", enableWorkflows: true });
    await peer.initialize(version);
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "hold");
    await peer.wait((frame) => JSON.stringify(frame).includes('"text":"Waiting"'));
    const changed = await peer.result("session/set_config_option", {
      sessionId,
      configId: "effort",
      type: "id",
      value: "low",
    });
    expect(configOption(changed, "effort").currentValue).toBe("low");
    const enabled = await peer.result("session/set_config_option", {
      sessionId,
      configId: "ultracode",
      type: "boolean",
      value: true,
    });
    expect(configOption(enabled, "effort").currentValue).toBe("low");
    expect(configOption(enabled, "ultracode").currentValue).toBe(true);
    expect(peer.updates()).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "config_option_update",
        configOptions: enabled.configOptions,
      }),
    );
    peer.notify("session/cancel", { sessionId });
    const result = await prompting;
    expect(version === 2 ? (await peer.idle(sessionId)).stopReason : result.result).toEqual(
      version === 2 ? "cancelled" : expect.objectContaining({ stopReason: "cancelled" }),
    );
  });
  test("persists the broker state after selection subscribers have run", async () => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning" });
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "hold-selection");
    await peer.wait((frame) => JSON.stringify(frame).includes('"text":"Waiting"'));
    const changed = await peer.result("session/set_config_option", {
      sessionId,
      configId: "effort",
      type: "id",
      value: "low",
    });
    expect(configOption(changed, "effort").currentValue).toBe("high");
    expect(peer.metadata(sessionId).effort).toBe("high");
    peer.notify("session/cancel", { sessionId });
    await peer.idle(sessionId);
  });
  test("rejects effort and Ultracode values of the wrong type", async () => {
    const peer = new ProtocolPeer({ defaultModel: "acp-test-reasoning", enableWorkflows: true });
    await peer.initialize();
    const sessionId = await peer.session();
    for (const input of [
      { configId: "effort", type: "id", value: "unknown" },
      { configId: "effort", type: "boolean", value: true },
      { configId: "ultracode", type: "id", value: "true" },
    ])
      expect(
        (await peer.request("session/set_config_option", { sessionId, ...input })).error,
      ).toMatchObject({ code: -32602 });
  });
  test("returns v1 stop reasons in the prompt response", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(1);
    const sessionId = await peer.session();
    expect((await peer.prompt(sessionId, "hello")).result).toMatchObject({
      stopReason: "end_turn",
    });
    expect(peer.updates().some((update) => update.sessionUpdate === "state_update")).toBe(false);
  });
  test("reports a provider refusal to the user without making it model context", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "refuse");
    expect(await peer.idle(sessionId)).toMatchObject({
      stopReason: "refusal",
      error: { message: "This request was declined by the provider." },
    });
    peer.frames.length = 0;
    await peer.prompt(sessionId, "hello");
    expect(await peer.idle(sessionId)).not.toHaveProperty("error");
    await peer.result("session/close", { sessionId });
    await peer.result("session/resume", { sessionId, cwd: peer.cwd });
    peer.frames.length = 0;
    await peer.prompt(sessionId, "hello again");
    expect(await peer.idle(sessionId)).not.toHaveProperty("error");
  });
  test("rejects malformed, uninitialized, unknown and unsupported requests", async () => {
    const peer = new ProtocolPeer();
    expect((await peer.request("session/new", { cwd: peer.cwd })).error).toMatchObject({
      code: -32600,
    });
    peer.child.stdin.write("not-json\n");
    expect((await peer.wait((frame) => frame.id === null)).error).toMatchObject({ code: -32700 });
    await peer.initialize();
    expect((await peer.request("missing", {})).error).toMatchObject({ code: -32601 });
    expect((await peer.request("session/new", { cwd: "relative" })).error).toMatchObject({
      code: -32602,
    });
    const sessionId = await peer.session();
    expect(
      (
        await peer.request("session/prompt", {
          sessionId,
          prompt: [{ type: "audio", data: "AA==", mimeType: "audio/wav" }],
        })
      ).error,
    ).toMatchObject({ code: -32602 });
    expect(
      (await peer.request("session/set_mode", { sessionId, modeId: "unknown" })).error,
    ).toMatchObject({ code: -32602 });
  });
  test.each(
    [1, 2].flatMap((version) =>
      ["invalid-option", "cancelled"].map((answer) => ({ version, answer })),
    ),
  )("fails closed for permission $answer on protocol $version", async ({ version, answer }) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "write-closed");
    const permission = await peer.wait((frame) => frame.method === "session/request_permission");
    peer.send({
      id: permission.id,
      result: {
        outcome:
          answer === "cancelled"
            ? { outcome: "cancelled" }
            : { outcome: "selected", optionId: answer },
      },
    });
    await prompting;
    if (version === 2) await peer.idle(sessionId);
    expect(existsSync(join(peer.cwd, "write-closed.txt"))).toBe(false);
    expect(existsSync(join(peer.cwd, ".otherside/settings.local.json"))).toBe(false);
  });
  test.each([
    1, 2,
  ])("reports actual edit data on protocol %i and replays the diff", async (version) => {
    const peer = new ProtocolPeer();
    await peer.initialize(version);
    writeFileSync(join(peer.cwd, "edit.txt"), "header\r\nbefore\r\nfooter\r\n");
    const sessionId = await peer.session();
    const prompting = peer.prompt(sessionId, "edit");
    const permission = await peer.wait((frame) => frame.method === "session/request_permission");
    peer.send({
      id: permission.id,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    await prompting;
    if (version === 2) await peer.idle(sessionId);
    const updated = readFileSync(join(peer.cwd, "edit.txt"), "utf8");
    expect(updated).toBe("header\r\nafter\r\nfooter\r\n");
    const encoded = JSON.stringify(peer.updates());
    expect(encoded).toContain(
      version === 1 ? '"oldText":"header\\r\\nbefore' : '"format":"git_patch"',
    );
    peer.frames.length = 0;
    await peer.result("session/load", { sessionId, cwd: peer.cwd });
    expect(JSON.stringify(peer.updates())).toContain(
      version === 1 ? '"newText":"header\\r\\nafter' : "+after",
    );
  });
  test("connects client MCP servers only to their owning session", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const created = await peer.result("session/new", {
      cwd: peer.cwd,
      mcpServers: [
        {
          type: "stdio",
          name: "test",
          command: process.execPath,
          args: [join(import.meta.dir, "mcp-fixture.ts")],
          env: [],
        },
      ],
    });
    const sessionId = String(created.sessionId);
    await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
    await peer.prompt(sessionId, "mcp");
    expect(await peer.idle(sessionId)).not.toHaveProperty("error");
    expect(JSON.stringify(peer.updates())).toContain("MCP session result");
    const otherSession = await peer.session();
    peer.frames.length = 0;
    await peer.prompt(otherSession, "mcp");
    await peer.idle(otherSession);
    expect(JSON.stringify(peer.updates())).not.toContain("MCP session result");
  });
  test("prevents concurrent prompts from sharing engine state", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const first = await peer.session();
    const second = await peer.session();
    await peer.prompt(first, "hold");
    await peer.wait((frame) => JSON.stringify(frame).includes('"text":"Waiting"'));
    expect((await peer.prompt(second, "hello")).error).toMatchObject({ code: -32600 });
    peer.notify("session/cancel", { sessionId: first });
    await peer.idle(first);
    await peer.prompt(second, "hello");
    expect((await peer.idle(second)).stopReason).toBe("end_turn");
  });
  test("waits for background completion and drains its engine auto-turn", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "async");
    expect((await peer.idle(sessionId)).stopReason).toBe("end_turn");
    expect(JSON.stringify(peer.updates())).toContain("async complete");
  });
  test("preserves provider output limits instead of claiming a completed reply", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "limit");
    expect((await peer.idle(sessionId)).stopReason).toBe("max_tokens");
  });
  // Windows ends a signalled process at once, so nothing of its own shutdown can run there.
  test.each(
    process.platform === "win32" ? ["cancel", "eof"] : ["cancel", "eof", "signal"],
  )("stops owned Bash processes on %s", async (ending) => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
    const started = new Promise<number>((resolvePid, reject) => {
      const timer = setTimeout(() => {
        watcher.close();
        reject(new Error("Bash did not start"));
      }, 15_000);
      const watcher = watch(peer.cwd, () => {
        const path = join(peer.cwd, "owned.pid");
        if (!existsSync(path)) return;
        const pid = Number(readFileSync(path, "utf8"));
        if (!pid) return;
        clearTimeout(timer);
        watcher.close();
        resolvePid(pid);
      });
    });
    await peer.prompt(sessionId, "shell");
    const pid = await started;
    if (ending === "cancel") {
      peer.notify("session/cancel", { sessionId });
      await peer.idle(sessionId);
      expect(() => process.kill(pid, 0)).not.toThrow();
      await peer.result("session/close", { sessionId });
    }
    if (ending === "eof") {
      peer.child.stdin.end();
      await peer.child.exited;
    }
    if (ending === "signal") {
      peer.child.kill("SIGTERM");
      await peer.child.exited;
    }
    expect(() => process.kill(pid, 0)).toThrow();
  });
  test.each(["eof", "signal"])("shuts down cleanly on %s during a turn", async (ending) => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "hold");
    await peer.wait((frame) => JSON.stringify(frame).includes('"text":"Waiting"'));
    if (ending === "eof") peer.child.stdin.end();
    else peer.child.kill("SIGTERM");
    const exit = await Promise.race([
      peer.child.exited,
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 2500)),
    ]);
    expect(exit).toBe(ending === "signal" ? 143 : 0);
    await peer.reading;
    expect(peer.invalidLines).toEqual([]);
  });
});
