import { expect, test } from "bun:test";
import schema from "@/harness/tools/ComputerUse/tool.json" with { type: "json" };
import { computerUseInput as taskInput } from "../input.ts";

const frame = "af3de5c023bee72c";
const examples = [
  { action: "observe", waitMs: 10_000 },
  { action: "check", frame, question: "Is the editor ready?" },
  { action: "press", frame, element: 1 },
  { action: "focus", frame, element: 2 },
  { action: "type", frame, element: 1, text: "a".repeat(2000) },
  { action: "key", frame, key: "cmd+shift+alt+ctrl+9" },
  { action: "click", frame, x: 0, y: 0 },
  { action: "double_click", frame, x: 1, y: 0 },
  { action: "scroll", frame, x: 1, y: 2, deltaX: -1200, deltaY: 1200 },
  { action: "drag", frame, x: 1, y: 2, endX: 3, endY: 4 },
];

test("public task controls never accept gestures, approval or native authority", () => {
  const taskId = "cu_123";
  const controls = [
    { action: "run", goal: "Find orders" },
    { action: "status", taskId },
    { action: "steer", taskId, instruction: "Third row" },
    { action: "stop", taskId },
  ];
  expect(controls.map((input) => input.action)).toEqual(schema.inputSchema.properties.action.enum);
  for (const control of controls) {
    expect(taskInput.safeParse({ ...control }).success).toBeTrue();
    for (const extra of [
      { pid: 123 },
      { frame },
      { approved: true },
      { x: 4 },
      { provider: "codex" },
      { window: 3 },
    ])
      expect(taskInput.safeParse({ ...control, ...extra }).success).toBeFalse();
  }
  for (const example of examples) expect(taskInput.safeParse({ ...example }).success).toBeFalse();
});

test("constraints may name protected categories without supplying values or authorizing input", () => {
  const task = { action: "run", goal: "Read the title" };
  const constraints = [
    "Do not read or copy credentials, account details or private messages.",
    "Não use senhas nem credenciais.",
    "Ne pas saisir de mot de passe ou de secret.",
  ];
  expect(taskInput.parse({ ...task, constraints })).toMatchObject({ constraints });
  for (const value of ["password: fixture-only", "PIN=0000", "1234 0000 0000 0000"]) {
    expect(taskInput.safeParse({ ...task, constraints: [value] }).success).toBeFalse();
  }
  expect(
    taskInput.safeParse({ ...task, goal: "Enter a password", constraints }).success,
  ).toBeFalse();
  expect(taskInput.safeParse({ ...task, constraints: ["line\nbreak"] }).success).toBeFalse();
});

test("requires the goal or task identity for each action", () => {
  for (const value of [
    { action: "run" },
    { action: "steer", taskId: "t" },
    { action: "stop" },
    { action: "status" },
    { action: "run", goal: "Open orders", taskId: "t" },
  ])
    expect(taskInput.safeParse(value).success).toBeFalse();
  expect(taskInput.parse({ action: "run", goal: "Open orders" })).toMatchObject({
    constraints: [],
  });
});
