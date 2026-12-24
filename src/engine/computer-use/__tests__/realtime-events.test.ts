import { describe, expect, test } from "bun:test";
import {
  commandResultEvent,
  createStateAssembler,
  parseRealtimeEvent,
  stateAppliedEvent,
  typedInputEvent,
} from "../realtime-events.ts";

const ID = "00000000-0000-4000-8000-00000000000A";

describe("service events", () => {
  test("only ready updates become commands, in order", () => {
    const event = parseRealtimeEvent(
      JSON.stringify({
        type: "computer.commands",
        batch_seq: 6,
        updates: [
          { op: "begin", command_id: "cmd_a", command_type: "computer.text" },
          { op: "delta", command_id: "cmd_a", field: "text", append: "Ca" },
          {
            op: "ready",
            command_id: "cmd_a",
            input_video_capture_ntp_ms: 3900000000000,
            command: { type: "computer.text", text: "Café" },
          },
          { op: "ready", command_id: "cmd_b", command: { type: "computer.click" } },
        ],
      }),
    );
    expect(event).toEqual({
      kind: "commands",
      ready: [
        {
          id: "cmd_a",
          frameNtpMs: 3900000000000,
          command: { type: "computer.text", text: "Café" },
        },
        { id: "cmd_b", frameNtpMs: 0, command: { type: "computer.click" } },
      ],
    });
  });

  test("a ready update without a command body still names its command", () => {
    const event = parseRealtimeEvent(
      JSON.stringify({
        type: "computer.commands",
        updates: [{ op: "ready", command_id: "cmd_c" }],
      }),
    );
    expect(event).toEqual({
      kind: "commands",
      ready: [{ id: "cmd_c", frameNtpMs: 0, command: undefined }],
    });
  });

  test("an error carries its code and message", () => {
    const event = parseRealtimeEvent(
      JSON.stringify({
        type: "error",
        error: {
          code: "invalid_event",
          message: "Expected a valid computer-profile event.",
          param: null,
        },
      }),
    );
    expect(event).toEqual({
      kind: "error",
      code: "invalid_event",
      message: "Expected a valid computer-profile event.",
    });
  });

  test("the typed request acknowledgement names the request", () => {
    const event = parseRealtimeEvent(
      JSON.stringify({ type: "input.accepted", client_event_id: ID, submission_id: ID }),
    );
    expect(event).toEqual({ kind: "accepted", inputId: ID });
  });

  test("a state update names the revision it produces and the tasks it opens or closes", () => {
    const update = {
      update_id: "update-7",
      base_revision: 6,
      upsert_tasks: [
        { id: 1, state: "done", title: "" },
        { id: 2, state: "active", title: "" },
        { id: 4, state: "queued", title: "" },
      ],
      delete_task_ids: [3],
      upsert_items: [{ id: "item", kind: "reasoning", ciphertext: "sealed" }],
    };
    expect(parseRealtimeEvent(JSON.stringify({ type: "memory.update", update }))).toEqual({
      kind: "state",
      update: { id: "update-7", revision: 7, opened: [2, 4], closed: [1, 3] },
    });
  });

  test("a state update in parts is one update once every part arrived in order", () => {
    const body = JSON.stringify({
      update_id: "update-9",
      base_revision: 8,
      upsert_tasks: [{ id: 1, state: "done" }],
    });
    const data = [body.slice(0, 20), body.slice(20)].map((text) =>
      Buffer.from(text).toString("base64"),
    );
    const part = (index: number) => {
      const chunk = { update_id: "update-9", index, count: 2, data: data[index] };
      const event = parseRealtimeEvent(JSON.stringify({ type: "memory.update", chunk }));
      if (event?.kind !== "state_part") throw new Error("not a state part");
      return event.part;
    };
    const assemble = createStateAssembler();
    expect(assemble(part(1))).toBeNull();
    expect(assemble(part(0))).toBeNull();
    expect(assemble(part(1))).toEqual({ id: "update-9", revision: 9, opened: [], closed: [1] });
    expect(assemble({ ...part(0), id: "other" })).toBeNull();
    expect(assemble(part(1))).toBeNull();
  });

  test("other events are recognized by type and anything else is not an event", () => {
    expect(parseRealtimeEvent(JSON.stringify({ type: "memory.update", update: {} }))).toEqual({
      kind: "other",
      type: "memory.update",
    });
    expect(parseRealtimeEvent("not json")).toBeNull();
    expect(parseRealtimeEvent("[]")).toBeNull();
  });
});

describe("client events", () => {
  test("the typed request repeats one id as submission and event id", () => {
    expect(typedInputEvent("Open the form", ID)).toBe(
      `{"text":"Open the form","source":"typed","submission_id":"${ID}","type":"input.text.append","event_id":"${ID}"}`,
    );
  });

  test("a state confirmation names the update and its revision", () => {
    expect(stateAppliedEvent({ id: "update-7", revision: 7, opened: [], closed: [] }, ID)).toBe(
      `{"type":"memory.updated","event_id":"${ID}","update_id":"update-7","outcome":"committed","revision":7}`,
    );
  });

  test("generated ids are upper-case UUIDs", () => {
    const { event_id } = JSON.parse(typedInputEvent("x"));
    expect(event_id).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
  });

  test("a success reports its finishing time in seconds", () => {
    expect(commandResultEvent("cmd_a", { status: "succeeded" }, 162300.33, ID)).toBe(
      `{"results":[{"command_id":"cmd_a","status":"succeeded","timestamp":162300.33}],"type":"computer.command.results","event_id":"${ID}"}`,
    );
  });

  test("a failure reports its code instead of a time", () => {
    expect(commandResultEvent("cmd_b", { status: "interrupted", code: "user_input" }, 1, ID)).toBe(
      `{"results":[{"command_id":"cmd_b","status":"interrupted","code":"user_input"}],"type":"computer.command.results","event_id":"${ID}"}`,
    );
  });
});
