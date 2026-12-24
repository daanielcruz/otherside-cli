import type { MidSystemPromotion, SystemTextBlock } from "@/harness/composer/injections.ts";
import { stripSystemReminderWrapper } from "@/harness/composer/reminder-wrapper.ts";
import { AVAILABILITY_NOTICE_CONTINUED } from "@/kernel/std/types/availability-notice.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";

type TextBlock = Extract<ContentBlock, { type: "text" }>;

/** The blocks one delivered notice reached the model as, in order. */
export type NoticeGroup = readonly TextBlock[];

/** A user message cut where its notices sit: user text and notices, in their order. */
export type MessagePiece =
  | { readonly kind: "user"; readonly content: ContentBlock[] }
  | { readonly kind: "notices"; readonly groups: NoticeGroup[] };

/** The harness reminder that server instructions follow in the opening system message. */
const INSTRUCTIONS_FOLLOW_LAYER = "agent-listing";

function isNoticeBlock(block: ContentBlock): block is TextBlock {
  return (
    block.type === "text" &&
    (block.availabilityNotice !== undefined || block.openingNotice !== undefined)
  );
}

function isInstructionNotice(block: TextBlock): boolean {
  return block.availabilityNotice?.instructions !== undefined;
}

/**
 * Cuts a user message where its availability notices sit, keeping everything
 * in place: the user content before a run of notices, the run, what follows.
 * A message without notices, or a model that keeps reminders in the user turn,
 * gives the message back whole.
 */
export function splitAtNotices(message: Message, promotion: MidSystemPromotion): MessagePiece[] {
  if (message.role !== "user" || promotion === "off" || !message.content.some(isNoticeBlock)) {
    return [{ kind: "user", content: message.content }];
  }
  const pieces: MessagePiece[] = [];
  for (const block of message.content) {
    const last = pieces.at(-1);
    if (!isNoticeBlock(block)) {
      if (last?.kind === "user") last.content.push(block);
      else pieces.push({ kind: "user", content: [block] });
    } else if (last?.kind !== "notices") {
      pieces.push({ kind: "notices", groups: [[block]] });
    } else {
      joinGroups(last.groups, block);
    }
  }
  return pieces;
}

/** A block going on with the notice before it joins that notice; any other opens one. */
function joinGroups(groups: NoticeGroup[], block: TextBlock): void {
  const lastGroup = groups.at(-1);
  if (block.reminder_type === AVAILABILITY_NOTICE_CONTINUED && lastGroup !== undefined) {
    groups[groups.length - 1] = [...lastGroup, block];
    return;
  }
  groups.push([block]);
}

function noticeText(block: TextBlock, promotion: MidSystemPromotion): string {
  return promotion === "unwrapped" ? stripSystemReminderWrapper(block.text) : block.text;
}

/** One notice as one text, its parts in the order they were told. */
function groupText(group: NoticeGroup, promotion: MidSystemPromotion): string {
  return group.map((block) => noticeText(block, promotion)).join("\n\n");
}

/**
 * Notices as one system message, each notice its own text block, so a notice
 * told later is a block added after the ones already sent rather than a change
 * to them. The last notice's cache breakpoint stays with it.
 */
export function noticeSystemMessage(
  groups: readonly NoticeGroup[],
  promotion: MidSystemPromotion,
): Message {
  return {
    role: "system",
    content: groups.map((group) => {
      const cacheControl = group.at(-1)?.cache_control;
      return {
        type: "text",
        text: groupText(group, promotion),
        ...(cacheControl ? { cache_control: cacheControl } : {}),
      };
    }),
  };
}

/**
 * Where a model reads reminders as system messages, each run of notices in a
 * user message becomes a system message where it stands, between the user
 * content around it. Other messages pass through unchanged.
 */
export function liftAvailabilityNotices(
  messages: Message[],
  promotion: MidSystemPromotion,
): Message[] {
  if (promotion === "off") return messages;
  return messages.flatMap((message) =>
    splitAtNotices(message, promotion).map((piece) =>
      piece.kind === "user"
        ? { ...message, content: piece.content }
        : noticeSystemMessage(piece.groups, promotion),
    ),
  );
}

/**
 * The system message after the first user turn. Its first block is fixed when
 * the conversation opens: what the first notice says about tools and servers,
 * the harness reminders through the agent listing, that notice's server
 * instructions, then the remaining harness reminders. Any notice told later
 * follows as a block of its own.
 */
export function openingSystemMessage(
  groups: readonly NoticeGroup[],
  harnessBlocks: readonly SystemTextBlock[],
  promotion: MidSystemPromotion,
): Message | null {
  const [first = [], ...later] = groups;
  const listingEnd =
    harnessBlocks.findIndex((block) => block.bundleKey === INSTRUCTIONS_FOLLOW_LAYER) + 1;
  const opening = [
    ...first.filter((block) => !isInstructionNotice(block)).map((b) => noticeText(b, promotion)),
    ...harnessBlocks.slice(0, listingEnd).map((block) => block.text),
    ...first.filter(isInstructionNotice).map((block) => noticeText(block, promotion)),
    ...harnessBlocks.slice(listingEnd).map((block) => block.text),
  ]
    .filter((text) => text.length > 0)
    .join("\n\n");
  const blocks: ContentBlock[] = [
    ...(opening.length > 0 ? [{ type: "text" as const, text: opening }] : []),
    ...later.map((group) => ({ type: "text" as const, text: groupText(group, promotion) })),
  ];
  return blocks.length > 0 ? { role: "system", content: blocks } : null;
}
