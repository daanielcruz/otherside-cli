import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { ProtocolPeer } from "./protocol-peer.ts";

const serverScript = `
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const server = http.createServer((request, response) => {
  response.end(request.url === '/close' ? 'stopped' : 'LOCAL_HTTP_OK');
  if (request.url === '/close') {
    clearTimeout(deadline);
    server.close(() => process.exit(0));
  }
});
const deadline = setTimeout(() => server.close(() => process.exit(0)), 15000);
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(__dirname, 'http-state.json'), JSON.stringify({
    port: server.address().port,
    sandbox: process.env.SANDBOX_RUNTIME,
  }));
});
`;
const clientScript = `
const fs = require('node:fs');
const path = require('node:path');
const state = JSON.parse(fs.readFileSync(path.join(__dirname, 'http-state.json'), 'utf8'));
fetch('http://127.0.0.1:' + state.port + '/' + (process.argv[2] === 'close' ? 'close' : ''))
  .then(async response => console.log(response.status + ' ' + await response.text()));
`;

describe.skipIf(process.platform !== "darwin")("sandboxed HTTP between ACP turns", () => {
  for (const version of [1, 2]) {
    test(`keeps a loopback server accessible after an ACP v${version} turn`, async () => {
      const root = mkdtempSync(join(tmpdir(), "otherside-acp-http-"));
      const peer = new ProtocolPeer(
        {
          sandbox: {
            enabled: true,
            filesystem: { allowWrite: [root] },
            network: { enabled: false, allowLocalBinding: true },
          },
        },
        {
          TMPDIR: root,
          OTHERSIDE_XAI_API_KEY: undefined,
          XAI_API_KEY: undefined,
          HTTP_PROXY: "http://127.0.0.1:9",
          HTTPS_PROXY: "http://127.0.0.1:9",
          ALL_PROXY: "http://127.0.0.1:9",
          NO_PROXY: "127.0.0.1,localhost",
        },
        root,
      );
      writeFileSync(join(peer.cwd, "fixture-http.cjs"), serverScript);
      writeFileSync(join(peer.cwd, "fixture-client.cjs"), clientScript);
      let port: number | undefined;
      try {
        await peer.initialize(version);
        const sessionId = await peer.session();
        await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
        for (const prompt of ["activity-http-start", "activity-http-fetch", "activity-http-stop"]) {
          const firstFrame = peer.frames.length;
          const response = await peer.prompt(sessionId, prompt);
          expect(response.error).toBeUndefined();
          if (version === 2) {
            await peer.wait(
              (frame) =>
                peer.frames.indexOf(frame) >= firstFrame &&
                frame.method === "session/update" &&
                isRecord(frame.params) &&
                frame.params.sessionId === sessionId &&
                isRecord(frame.params.update) &&
                frame.params.update.sessionUpdate === "state_update" &&
                frame.params.update.state === "idle",
            );
          }
          if (prompt === "activity-http-start") {
            const statePath = join(peer.cwd, "http-state.json");
            const deadline = Date.now() + 3000;
            while (!existsSync(statePath) && Date.now() < deadline) await Bun.sleep(20);
            if (!existsSync(statePath)) {
              const tasks = peer.frames.flatMap((frame) =>
                isRecord(frame.params) && Array.isArray(frame.params.tasks)
                  ? frame.params.tasks
                  : [],
              );
              const task = tasks.findLast(
                (task) => isRecord(task) && typeof task.outputFile === "string",
              );
              throw new Error(
                task ? readFileSync(task.outputFile, "utf8") : "HTTP server did not become ready",
              );
            }
            const state: unknown = JSON.parse(readFileSync(statePath, "utf8"));
            if (!isRecord(state) || typeof state.port !== "number")
              throw new Error("Missing HTTP port");
            expect(state.sandbox).toBe("1");
            port = state.port;
          } else {
            const output = peer
              .updates()
              .find(
                (update) =>
                  update.sessionUpdate === "tool_call_update" &&
                  update.toolCallId === `tool-${prompt}` &&
                  update.status === "completed",
              );
            expect(String(output?.rawOutput).split("\n")[0]).toBe(
              prompt === "activity-http-fetch" ? "200 LOCAL_HTTP_OK" : "200 stopped",
            );
          }
          if (prompt !== "activity-http-stop") {
            const response = await fetch(`http://127.0.0.1:${port}/`, {
              signal: AbortSignal.timeout(1000),
            });
            expect(response.status).toBe(200);
            expect(await response.text()).toBe("LOCAL_HTTP_OK");
          }
        }
      } finally {
        if (port)
          await fetch(`http://127.0.0.1:${port}/close`, {
            signal: AbortSignal.timeout(1000),
          }).catch(() => {});
        peer.child.stdin.end();
        const exitCode = await Promise.race([peer.child.exited, Bun.sleep(5000).then(() => null)]);
        const evidence = process.env.OTHERSIDE_ACP_ACTIVITY_EVIDENCE;
        if (evidence)
          writeFileSync(
            join(evidence, `sandbox-http-v${version}.json`),
            JSON.stringify({ frames: peer.frames, exitCode }, null, 2),
          );
        expect(exitCode).toBe(0);
        await peer.close();
      }
    }, 30000);
  }
});
