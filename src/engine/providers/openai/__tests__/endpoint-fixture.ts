import { isRecord } from "@/kernel/std/value-guards.ts";

export interface EndpointScript {
  models?: readonly { id: string; context_window?: number }[];
  discoveryStatus?: number;
  testStatus?: number;
  error?: string;
  holdDiscovery?: boolean;
  holdTest?: boolean;
}

export function startCustomEndpointFixture(script: EndpointScript = {}) {
  const requests: { method: string; path: string; authorization: string | null; body: unknown }[] =
    [];
  const release = Promise.withResolvers<void>();
  const discovery = Promise.withResolvers<void>();
  const testing = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body: unknown = request.method === "POST" ? await request.json() : null;
      requests.push({
        method: request.method,
        path,
        authorization: request.headers.get("authorization"),
        body,
      });
      if (request.method === "GET" && path.endsWith("/models")) {
        discovery.resolve();
        if (script.holdDiscovery) await release.promise;
        if (script.discoveryStatus)
          return new Response(script.error ?? "Fixture model discovery unavailable", {
            status: script.discoveryStatus,
          });
        return Response.json({
          data: script.models ?? [{ id: "fixture-model", context_window: 32000 }],
        });
      }
      if (request.method === "POST" && path.endsWith("/chat/completions")) {
        testing.resolve();
        if (script.holdTest) await release.promise;
        if (script.testStatus)
          return new Response(script.error ?? "Fixture test refused", {
            status: script.testStatus,
          });
        if (isRecord(body) && body.stream) {
          const data = JSON.stringify({
            id: "fixture-reply",
            choices: [{ index: 0, delta: { content: "Fixture answer." }, finish_reason: null }],
          });
          const end = JSON.stringify({
            id: "fixture-reply",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          });
          return new Response(`data: ${data}\n\ndata: ${end}\n\ndata: [DONE]\n\n`, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
      }
      return new Response("Fixture route not found", { status: 404 });
    },
  });
  return {
    url: `${server.url}v1`,
    requests,
    discovery: discovery.promise,
    testing: testing.promise,
    release: release.resolve,
    stop() {
      release.resolve();
      server.stop(true);
    },
  };
}
