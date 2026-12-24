import { commandInvocationHeader } from "@/engine/session/command-invocation.ts";
import { answeredCallInputs, inputText } from "@/engine/tools/call-inputs.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { get, list, type Skill } from "./registry.ts";

const SKILL_TOOL_NAME = "Skill";

/**
 * The tools brought by the skills this conversation invoked. A skill counts
 * while its invocation is in the messages: a Skill call that came back without
 * error, or a user turn that ran it as a slash command. Once compaction or a
 * rewind drops the invocation, its instructions and its tools leave together.
 */
export function invokedSkillTools(messages: readonly Message[]): Set<string> {
  const bringing = list().filter((skill) => (skill.tools ?? []).length > 0);
  if (bringing.length === 0) return new Set();
  const invoked = new Set([
    ...calledSkillNames(messages),
    ...slashInvokedSkillNames(messages, bringing),
  ]);
  return new Set(
    bringing.filter((skill) => invoked.has(skill.name)).flatMap((skill) => skill.tools ?? []),
  );
}

function calledSkillNames(messages: readonly Message[]): string[] {
  return answeredCallInputs(messages, SKILL_TOOL_NAME).flatMap((input) => {
    const skill = get(inputText(input, "skill"));
    return skill ? [skill.name] : [];
  });
}

function slashInvokedSkillNames(messages: readonly Message[], skills: readonly Skill[]): string[] {
  const userText = messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content)
    .flatMap((block) => (block.type === "text" ? [block.text] : []));
  return skills
    .filter((skill) => {
      const mark = commandInvocationHeader({ name: skill.name, args: "" }).trimEnd();
      return userText.some((text) => text.includes(mark));
    })
    .map((skill) => skill.name);
}
