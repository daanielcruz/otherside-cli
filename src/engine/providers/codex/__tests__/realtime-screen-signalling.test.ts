import { describe, expect, test } from "bun:test";
import {
  realtimeScreenUrl,
  sessionAnswer,
  sessionCreateBody,
  sessionCreateHeaders,
} from "../realtime-screen/signalling.ts";

const identity = { accessToken: "fixture-token", accountId: "fixture-account" };
const ids = { history: "00000000-0000-4000-8000-00000000000B", update: "update-fixture" };

describe("session create request", () => {
  test("posts to the realtime screen endpoint", () => {
    expect(realtimeScreenUrl()).toBe("https://chatgpt.com/realtime/sd");
  });

  test("headers go out in wire order with the body's byte length", () => {
    const body = sessionCreateBody("v=0\r\n", { width: 720, height: 508 }, ids);
    expect(sessionCreateHeaders(identity, body)).toEqual([
      ["content-type", "application/json"],
      ["accept", "*/*"],
      ["authorization", "Bearer fixture-token"],
      ["oai-client-version", "26.1217.1002610"],
      ["priority", "u=3"],
      ["accept-encoding", "gzip, deflate, br"],
      ["accept-language", "en-GB,en-US;q=0.9,en;q=0.8"],
      ["content-length", String(Buffer.byteLength(body))],
      ["user-agent", "Skydive/1.0 (macOS) SkydiveEvents/1"],
      ["chatgpt-account-id", "fixture-account"],
    ]);
  });

  test("the context declares the stream size for screen and inspect", () => {
    const body = JSON.parse(sessionCreateBody("v=0\r\n", { width: 720, height: 508 }, ids));
    expect(body.session.context.split("\n")[0]).toBe("Screen 720×508, inspect 720×508.");
  });

  test("a new session starts with no history and an empty state without deferred tasks", () => {
    const body = JSON.parse(sessionCreateBody("v=0\r\n", { width: 720, height: 508 }, ids));
    expect(body.session.history).toEqual({
      number: 1,
      retention_days: 30,
      resume: false,
      remaining_items: 0,
      id: ids.history,
    });
    expect(body.session.input).toEqual([]);
    expect(body.session.state_snapshot).toEqual({
      tasks: [],
      last_update_id: ids.update,
      revision: 0,
      version: 1,
      deferred_files: [],
      next_task_id: 1,
      files: [],
    });
  });

  test("session and transport keys keep their wire order", () => {
    const body = JSON.parse(sessionCreateBody("v=0\r\nsdp", { width: 2, height: 2 }, ids));
    expect(Object.keys(body.session)).toEqual([
      "type",
      "computer",
      "model",
      "context",
      "history",
      "input",
      "frame_telemetry",
      "state_snapshot",
    ]);
    expect(body.transport).toEqual({
      sdp: "v=0\r\nsdp",
      dcid: 0,
      type: "webrtc",
      instant_connect: true,
    });
    expect([body.session.type, body.session.model]).toEqual(["skydive", "sd-fast"]);
  });

  test("fresh sessions get an upper-case history id", () => {
    const body = JSON.parse(sessionCreateBody("v=0\r\n", { width: 2, height: 2 }));
    expect(body.session.history.id).toMatch(/^[0-9A-F-]{36}$/);
  });
});

describe("session create reply", () => {
  test("a created session carries its answer SDP", () => {
    const reply = JSON.stringify({
      session: { id: "rtc_fixture" },
      transport: { type: "webrtc", sdp: "v=0\r\nanswer" },
    });
    expect(sessionAnswer(reply)).toBe("v=0\r\nanswer");
  });

  test("a reply without an answer is not a session", () => {
    for (const reply of ["{}", "not json", JSON.stringify({ transport: { type: "webrtc" } })])
      expect(sessionAnswer(reply)).toBeNull();
  });
});
