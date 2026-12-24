import type { ComposedHarness, SystemTextBlock } from "@/harness/composer/injections.ts";
import type { CacheControl, ContentBlock, Message } from "@/kernel/std/types/message.ts";

// Z.AI takes a bare `{type:"ephemeral"}` on every system text block: no `ttl`,
// no `scope` (those are Anthropic 1h/global extensions).
const ZAI_EPHEMERAL: CacheControl = { type: "ephemeral" };

// Harness layers arrive as many small fragments (base instructions, tool
// guidance, memory, cwd, git status, ultracode reminders, ...). Cache-tagging
// each one individually burns through the Anthropic-family cache-breakpoint
// budget for zero benefit. Fold them into a small, bounded set — static-phase
// content into one block, dynamic-phase into another — mirroring the
// consolidation the Anthropic provider already does for the same reason.
function consolidateZaiSystemBlocks(blocks: SystemTextBlock[]): ContentBlock[] {
  if (blocks.length === 0) return [];
  const staticParts: string[] = [];
  const dynamicParts: string[] = [];
  for (const b of blocks) {
    if (b.phase === "dynamic") dynamicParts.push(b.text);
    else staticParts.push(b.text);
  }
  const out: ContentBlock[] = [];
  const staticJoined = staticParts.join("\n\n");
  if (staticJoined) out.push({ type: "text", text: staticJoined, cache_control: ZAI_EPHEMERAL });
  const dynamicJoined = dynamicParts.join("\n\n");
  if (dynamicJoined) out.push({ type: "text", text: dynamicJoined, cache_control: ZAI_EPHEMERAL });
  return out;
}

function stripUserCacheControl(msg: Message): Message {
  if (msg.role !== "user") return msg;
  return {
    ...msg,
    content: msg.content.map((b) => {
      if (b.type === "text" && b.cache_control) return { type: "text", text: b.text };
      return b;
    }),
  };
}

function applyLastUserCacheControl(messages: Message[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const block = msg.content[j];
      if (block && block.type === "text" && block.text.length > 0) {
        msg.content[j] = { ...block, cache_control: ZAI_EPHEMERAL };
        return;
      }
    }
  }
}

export function composeZaiMessages(harness: ComposedHarness, history: Message[]): Message[] {
  const out: Message[] = [];
  const systemBlocks = consolidateZaiSystemBlocks(harness.systemBlocks);
  if (systemBlocks.length > 0) {
    out.push({ role: "system", content: systemBlocks });
  } else if (harness.combined.length > 0) {
    out.push({
      role: "system",
      content: [{ type: "text", text: harness.combined, cache_control: ZAI_EPHEMERAL }],
    });
  }
  let prependedFirstUser = harness.userPrepend.length === 0;
  for (const msg of history) {
    const stripped = stripUserCacheControl(msg);
    if (!prependedFirstUser && msg.role === "user") {
      const prependBlocks: ContentBlock[] = harness.userPrepend.map((b) => ({
        type: "text",
        text: b.text,
      }));
      out.push({ ...stripped, content: [...prependBlocks, ...stripped.content] });
      prependedFirstUser = true;
    } else {
      out.push(stripped);
    }
  }
  applyLastUserCacheControl(out);
  // The beta mid-conversation-system-2026-04-07 lets later turns carry a
  // role:"system" message mid-array: mid-turn system content goes there.
  const midSystemBlocks = harness.midSystemBlocks ?? [];
  if (midSystemBlocks.length > 0) {
    const midJoined = midSystemBlocks.map((b) => b.text).join("\n\n");
    if (midJoined) {
      const firstUserIndex = out.findIndex((m) => m.role === "user");
      const midSystemMessage: Message = {
        role: "system",
        content: [{ type: "text", text: midJoined }],
      };
      if (firstUserIndex >= 0) out.splice(firstUserIndex + 1, 0, midSystemMessage);
      else out.push(midSystemMessage);
    }
  }
  return out;
}
