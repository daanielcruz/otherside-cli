import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

// The extension map as a client released before extension management decodes it.
const olderCapabilities = z.object({
  "otherside/signIn": z.boolean(),
  "otherside/signInSubmit": z.boolean(),
  "otherside/signInCancel": z.boolean(),
  "otherside/signOut": z.boolean(),
  "otherside/usage": z.boolean(),
  "otherside/settings": z.boolean(),
  "otherside/catalog": z.boolean(),
});

const MCP_DECLARATION = {
  id: "mcp",
  label: "MCP servers",
  description: "Servers that give the agent extra tools.",
  views: [{ id: "servers", label: "Servers" }],
  scopes: [
    {
      id: "user",
      label: "User",
      description: "Available in every project on this machine.",
      needsDirectory: false,
      writable: true,
    },
    {
      id: "project",
      label: "Project",
      description: "Shared with everyone who uses this repository (.mcp.json).",
      needsDirectory: true,
      writable: true,
    },
    {
      id: "local",
      label: "Local",
      description: "Only for you, only in this project.",
      needsDirectory: true,
      writable: true,
    },
    {
      id: "plugin",
      label: "Plugin",
      description: "Provided by an installed plugin.",
      needsDirectory: false,
      writable: false,
    },
  ],
  search: false,
};

const TRUST_DECLARATION = {
  id: "trust",
  label: "Folder trust",
  description: "Whether a folder may apply what its own files carry: hooks, rules and approvals.",
  views: [{ id: "folder", label: "Folders" }],
  scopes: [
    {
      id: "user",
      label: "Your settings",
      description: "Each folder's trust is kept in your own settings.",
      needsDirectory: false,
      writable: false,
    },
    {
      id: "project",
      label: "Project",
      description: "Carried by the folder's own files, shared with the repository.",
      needsDirectory: true,
      writable: false,
    },
  ],
  search: false,
};

describe("ACP extension family", () => {
  afterEach(closeProtocolPeers);

  for (const version of [1, 2]) {
    test(`protocol ${version} advertises extensions, not session extensions, in a map older clients decode`, async () => {
      const peer = new ProtocolPeer();
      const initialized = await peer.initialize(version);
      const holder = version === 2 ? initialized.capabilities : initialized.agentCapabilities;
      const capabilities = isRecord(holder) ? holder._meta : undefined;
      expect(olderCapabilities.safeParse(capabilities).success).toBe(true);
      expect(capabilities).toMatchObject({ "otherside/extensions": true });
      expect(capabilities).not.toHaveProperty(["otherside/sessionExtensions"]);
    });
  }

  test("lists the MCP and trust areas with their views and scopes, without a session", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    expect(await peer.result("_otherside/ext_areas", {})).toEqual({
      areas: [MCP_DECLARATION, TRUST_DECLARATION],
    });
    expect((await peer.request("_otherside/ext_areas", { unexpected: 1 })).error).toBeUndefined();
  });
});
