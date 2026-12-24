import { afterEach, expect, it } from "bun:test";
import { socketProxyAgent, socketProxyOptions } from "@/engine/transport/socket-proxy.ts";

const saved = { upper: process.env.HTTPS_PROXY, lower: process.env.https_proxy };

afterEach(() => {
  for (const [key, value] of [
    ["HTTPS_PROXY", saved.upper],
    ["https_proxy", saved.lower],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("carries a socket through the proxy the environment names, and none without one", () => {
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  expect(socketProxyAgent()).toBeUndefined();
  expect(socketProxyOptions()).not.toHaveProperty("agent");
  process.env.https_proxy = "http://127.0.0.1:18000";
  expect(socketProxyAgent()?.proxy.href).toBe("http://127.0.0.1:18000/");
  process.env.HTTPS_PROXY = "http://127.0.0.1:18001";
  expect(socketProxyAgent()?.proxy.href).toBe("http://127.0.0.1:18001/");
  expect(socketProxyOptions().agent?.proxy.href).toBe("http://127.0.0.1:18001/");
});
