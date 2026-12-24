import INSTRUCTIONS from "./instructions.md" with { type: "text" };
import NEXT_LINE_FROM_VOICE from "./next-line-from-voice.md" with { type: "text" };
import RECORD_FOLLOWS from "./record-follows.md" with { type: "text" };
import RECORD_RESULT_PREAMBLE from "./record-result-preamble.md" with { type: "text" };
import SPOKEN_LANGUAGE_FOLLOWS_USER from "./spoken-language-follows-user.md" with { type: "text" };
import SPOKEN_LANGUAGE_SET from "./spoken-language-set.md" with { type: "text" };

const PROJECT_FOLDER = "{{projectFolder}}";
const SPOKEN_LANGUAGE = "{{spokenLanguage}}";
const LANGUAGE = "{{language}}";
const ENGLISH_LANGUAGE_NAMES = new Intl.DisplayNames(["en"], {
  type: "language",
  fallback: "none",
});

/** Software-made tool call carrying the background record of a spoken conversation turn. */
export const VOICE_CALL_RECORD_TOOL = "VoiceCallRecord";

/** One finished line of the call, as the voice or the user said it. */
export interface SpokenLine {
  speaker: "user" | "model";
  text: string;
}

/** The session a call's instructions are written for. */
export interface VoiceInstructionsSession {
  projectFolder: string;
  /** BCP-47 tag of the language the voice opens the call in; without one it follows the user's. */
  language?: string | undefined;
}

/**
 * What the voice model is told at call start: who it is, the session's project folder, which
 * language to speak, when to hand work over or ask instead, and how replies arrive.
 */
export function voiceConversationInstructions(session: VoiceInstructionsSession): string {
  return INSTRUCTIONS.trim()
    .replaceAll(SPOKEN_LANGUAGE, () => spokenLanguageSentence(session.language))
    .replaceAll(PROJECT_FOLDER, session.projectFolder);
}

function spokenLanguageSentence(language: string | undefined): string {
  const label = language === undefined ? null : languageLabel(language);
  if (label === null) return SPOKEN_LANGUAGE_FOLLOWS_USER.trim();
  return SPOKEN_LANGUAGE_SET.trim().replaceAll(LANGUAGE, () => label);
}

/** The tag with its English name when there is one; null for text that is not a language tag. */
function languageLabel(language: string): string | null {
  const tag = canonicalLanguageTag(language);
  if (tag === null) return null;
  const name = ENGLISH_LANGUAGE_NAMES.of(tag);
  return name === undefined ? tag : `${name} (${tag})`;
}

function canonicalLanguageTag(language: string): string | null {
  try {
    return Intl.getCanonicalLocales(language)[0] ?? null;
  } catch (error) {
    // Only an ill-formed tag is refused here, and such text must not reach the instructions.
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/** How every id of a software-made `VoiceCallRecord` call begins. */
export const VOICE_CALL_RECORD_ID_PREFIX = "voicecallrecord_";

/** Tool call id for the software-made call carrying the talk that begins with `lineId`. */
export function voiceCallRecordId(lineId: string): string {
  return `${VOICE_CALL_RECORD_ID_PREFIX}${lineId}`;
}

/** Whether a tool call id names a software-made `VoiceCallRecord` call. */
export function isVoiceCallRecordId(id: string): boolean {
  return id.startsWith(VOICE_CALL_RECORD_ID_PREFIX);
}

/** Reminder preceding the software-made `VoiceCallRecord` tool call. */
export function voiceRecordFollowsReminder(): string {
  return `<system-reminder>\n${RECORD_FOLLOWS.trim()}\n</system-reminder>`;
}

const TALK_OPEN = "<voice-call-talk>\n";
const TALK_CLOSE = "\n</voice-call-talk>";
const USER_SPEAKER = "User";
/** A block of talk with words in it; an emptied block holds none and never matches. */
const TALK_BLOCK_WITH_WORDS =
  /<voice-call-talk>\n(?:(?!<\/?voice-call-talk>)[\s\S])+?\n<\/voice-call-talk>/g;
/** A block of talk the voice said, not the user. */
const TALK_BLOCK_OF_VOICE = new RegExp(
  `${TALK_OPEN}(?!${USER_SPEAKER} \\(voice\\): )[^\\n<]* \\(voice\\): `,
);

/** A block of talk whose words expired: it keeps its place in the record and says nothing. */
export const EMPTY_VOICE_CALL_TALK_BLOCK = `${TALK_OPEN.trimEnd()}${TALK_CLOSE}`;

/** One line of talk as the record frames it; `providerLabel` names the voice. */
export function voiceCallTalkBlock(line: SpokenLine, providerLabel: string): string {
  const speaker = line.speaker === "user" ? USER_SPEAKER : providerLabel;
  return `${TALK_OPEN}${speaker} (voice): ${escapeTalkText(line.text)}${TALK_CLOSE}`;
}

/** `text` with every block of talk emptied of its words; the rest of it as it was. */
export function withoutVoiceCallTalkWords(text: string): string {
  return text.replace(TALK_BLOCK_WITH_WORDS, EMPTY_VOICE_CALL_TALK_BLOCK);
}

/** Whether `text` holds a block of talk the voice said. */
export function holdsTalkOfVoice(text: string): boolean {
  return TALK_BLOCK_OF_VOICE.test(text);
}

/** Tool result body for `VoiceCallRecord` opening with its first block of talk. */
export function voiceCallRecordResult(firstBlock: string): string {
  return `${RECORD_RESULT_PREAMBLE.trim()}\n${firstBlock}`;
}

/** The record's result with one more block of talk after the ones it holds. */
export function withVoiceCallTalk(result: string, block: string): string {
  return `${result}\n${block}`;
}

/** The record's result with its last copy of the block `earlier` replaced by `block`; null when it holds none. */
export function withVoiceCallTalkReplaced(
  result: string,
  earlier: string,
  block: string,
): string | null {
  const at = result.lastIndexOf(earlier);
  if (at === -1) return null;
  return `${result.slice(0, at)}${block}${result.slice(at + earlier.length)}`;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Talk is quoted, never markup: angle brackets and ampersands are escaped, and each line stays one line. */
function escapeTalkText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(CONTROL_CHARACTERS, (character) => `&#${character.charCodeAt(0)};`);
}

const SPOKEN_REQUEST_BODY =
  "came from a voice call that the user started from this session. Speech recognition transcribed it, and the call's voice assistant passed it on. It may join several things said in a row, and a word that makes no sense here may be a misheard one. The user may call you the agent or Claude Code: in that line either name most likely means you yourself, unless the line plainly names another agent or session.";
const SPOKEN_REQUEST_CONTEXT =
  " The caller may not know of the latest messages above, so do not take that line for an answer to them.";

/** Reminder immediately before the user text block holding a spoken request's words. */
export function voiceNextLineReminder(): string {
  return `<system-reminder>\n${NEXT_LINE_FROM_VOICE.trim()}\n</system-reminder>`;
}

/** Notice appended after a mid-turn user message that arrived from a voice call. */
export function voiceMidTurnNotice(options?: { callerMayNotKnow?: boolean }): string {
  const context = options?.callerMayNotKnow === true ? SPOKEN_REQUEST_CONTEXT : "";
  return `The user's line above ${SPOKEN_REQUEST_BODY}${context}`;
}

export const WORK_PROGRESS_PREFIX = "[STATUS] ";
export const WORK_ANSWER_PREFIX = "[COMPLETE] ";
export const WORK_SILENT_PREFIX = "[SILENT] ";
