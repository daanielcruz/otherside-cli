import { isAbsolute } from "node:path";
import { z } from "zod";
import { MAX_JOB_CHOICES } from "@/kernel/config/job-lists.ts";
import { IMAGE_MEDIA_TYPES } from "@/kernel/std/types/image.ts";
import { PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";
import { MAX_DICTATION_CHUNK_BYTES } from "./constants.ts";

export const usageParams = z.object({
  refresh: z.boolean().optional(),
  /** Reads the accounts that answer for this open session; without it, the standard sign-ins. */
  sessionId: z.string().min(1).optional(),
});
export const usageResetParams = z
  .object({ provider: z.string().min(1).max(64), offer: z.string().min(1).max(1024) })
  .strict();
export const usageHistoryParams = z
  .object({ since: z.iso.datetime({ offset: true }), until: z.iso.datetime({ offset: true }) })
  .strict()
  .refine(({ since, until }) => Date.parse(since) < Date.parse(until), "since must precede until");
export const settingsParams = z.object({
  /** The session in view, `provider/model`: the job rows resolve for it. */
  anchor: z.string().min(1).max(256).optional(),
  /** Adds the pages and each provider's cheapest and strongest model to the reply. */
  describe: z.literal(true).optional(),
});
export const settingsUpdateParams = z
  .object({
    id: z.string().min(1).max(128),
    value: z.union([
      z.string().max(1024),
      z.boolean(),
      z.array(z.string().max(256)).max(MAX_JOB_CHOICES),
      z.null(),
    ]),
  })
  .strict();
export const extAreasParams = z.object({});
const extName = z.string().min(1).max(128);
const extDirectory = z.string().min(1).max(4096).refine(isAbsolute);
export const extListParams = z.object({
  area: extName,
  view: extName.optional(),
  directory: extDirectory.optional(),
  folders: z.array(extDirectory).max(512).optional(),
  query: z.string().max(200).optional(),
  cursor: z.string().max(1024).optional(),
});
const extPairValue = z.union([
  z.object({ key: z.string().max(256), value: z.string().max(8192) }).strict(),
  z.object({ key: z.string().max(256), keep: z.literal(true) }).strict(),
]);
const extFieldValue = z.union([
  z.string().max(262_144),
  z.boolean(),
  z.array(z.string().max(4096)).max(256),
  z.array(extPairValue).max(128),
]);
export const extActionParams = z.object({
  area: extName,
  action: extName,
  id: z.string().min(1).max(1024).optional(),
  directory: extDirectory.optional(),
  view: extName.optional(),
  input: z
    .record(z.string().min(1).max(64), extFieldValue)
    .refine((input) => Object.keys(input).length <= 32)
    .optional(),
  confirm: z.string().min(1).max(256).optional(),
});
export const extOperationsParams = z.object({});
export const extOperationParams = z.object({ operationId: z.string().min(1).max(128) });
export const extOperationSubmitParams = extOperationParams.extend({
  input: z.string().min(1).max(8192),
});
export const extDetailParams = z.object({
  area: extName,
  id: z.string().min(1).max(1024),
  view: extName.optional(),
  directory: extDirectory.optional(),
});
const providerParams = z.object({ provider: z.enum(PROVIDER_ID_VALUES) }).strict();
const signInId = z.string().min(1).max(64);
/** A label is checked by the agent, so a refusal can name the field. */
const extraSignInLabel = z.string().max(1024);
export const signOutParams = providerParams.extend({ id: signInId.optional() });
export const signInParams = providerParams.extend({
  method: z.string().min(1).max(64),
  extra: z.union([z.literal("add"), z.object({ renew: signInId }).strict()]).optional(),
  label: extraSignInLabel.optional(),
});
export const signInUseParams = providerParams.extend({ id: signInId });
export const signInUpdateParams = providerParams.extend({
  id: signInId,
  label: extraSignInLabel.nullable(),
});
export const signInFlowParams = z.object({ flowId: z.string().min(1).max(128) }).strict();
export const signInSubmitParams = signInFlowParams.extend({
  input: z.string().min(1).max(32768).optional(),
  apiKey: z.string().min(1).max(32768).optional(),
  workspaceId: z.string().max(1024).optional(),
  fields: z.record(z.string().min(1).max(64), z.string().max(32768)).optional(),
  verified: z.literal(true).optional(),
});
export const dictationParams = z
  .object({ provider: z.enum(PROVIDER_ID_VALUES).optional(), sessionId: z.uuid().optional() })
  .strict();
export const conversationParams = z
  .object({ sessionId: z.uuid(), confirmedProvider: z.enum(PROVIDER_ID_VALUES).optional() })
  .strict();
export const conversationStartParams = conversationParams
  .extend({ levels: z.boolean().optional() })
  .strict();
const conversationTarget = { conversationId: z.uuid() };
export const conversationStopParams = z.object(conversationTarget).strict();
export const conversationUpdateParams = z
  .object({
    ...conversationTarget,
    microphone: z.enum(["open", "muted"]).optional(),
    speaker: z.enum(["on", "off"]).optional(),
    speed: z.number().positive().optional(),
    silence: z.literal(true).optional(),
  })
  .strict();
export const dictationTargetParams = z.object({ dictationId: z.uuid() }).strict();
export const dictationAudioParams = dictationTargetParams.extend({
  audio: z
    .base64()
    .max(Math.ceil(MAX_DICTATION_CHUNK_BYTES / 3) * 4)
    .refine((audio) => {
      const bytes = Buffer.byteLength(audio, "base64");
      return bytes >= 2 && bytes % 2 === 0;
    }, "Expected whole PCM16 samples."),
});

const absolutePath = z.string().min(1).refine(isAbsolute, "Expected an absolute path");
const namedValue = z.object({ name: z.string(), value: z.string() });
const mcpServer = z.union([
  z.object({
    type: z.literal("stdio").optional(),
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(namedValue).default([]),
  }),
  z.object({
    type: z.enum(["http", "sse"]),
    name: z.string().min(1),
    url: z.url(),
    headers: z.array(namedValue).default([]),
  }),
]);
const image = z.object({
  type: z.literal("image"),
  data: z.string(),
  mimeType: z.enum(IMAGE_MEDIA_TYPES),
});
const content = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  image,
  z.object({
    type: z.literal("resource_link"),
    uri: z.string(),
    name: z.string(),
    description: z.string().nullish(),
  }),
  z.object({
    type: z.literal("resource"),
    resource: z.union([
      z.object({ uri: z.string(), mimeType: z.string().nullish(), text: z.string() }),
      z.object({ uri: z.string(), mimeType: z.enum(IMAGE_MEDIA_TYPES), blob: z.string() }),
    ]),
  }),
]);

const clientCapabilities = z.object({
  elicitation: z.object({ form: z.object({}).nullish() }).nullish(),
  _meta: z.object({ "otherside/sessionTitles": z.boolean().optional() }).nullish().catch(null),
});
const clientInfo = z
  .object({ name: z.string().min(1).max(128) })
  .nullish()
  .catch(null);
export const initializeParams = z.object({
  protocolVersion: z.number().int().nonnegative(),
  info: clientInfo,
  clientInfo,
  capabilities: clientCapabilities.nullish(),
  clientCapabilities: clientCapabilities.nullish(),
});
export const sessionParams = z.object({ sessionId: z.uuid() });
const MAX_CLIENT_CONTEXT_BYTES = 8192;
const clientContext = z
  .string()
  .refine(
    (value) => Buffer.byteLength(value, "utf8") <= MAX_CLIENT_CONTEXT_BYTES,
    `otherside/clientContext must not exceed ${MAX_CLIENT_CONTEXT_BYTES} UTF-8 bytes.`,
  );
export const completeParams = z.object({
  /** The session the completion is for: its sign-ins sign the request. */
  sessionId: z.uuid().optional(),
  prompt: z.string(),
  system: z.string().optional(),
  model: z.string().min(1).optional(),
  effort: z.string().optional(),
  maxOutputTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
export const newSessionParams = z.object({
  cwd: absolutePath,
  mcpServers: z.array(mcpServer).default([]),
  _meta: z
    .object({
      "otherside/clientContext": clientContext.optional(),
      "otherside/model": z.string().min(1).optional(),
      /** The extra sign-in a new session or a fork starts on; a fork may name `standard`. */
      "otherside/signIn": z.string().min(1).max(64).optional(),
    })
    .nullish(),
});
export const resumeSessionParams = newSessionParams.extend({
  sessionId: z.uuid(),
  replayFrom: z.object({ type: z.literal("start") }).nullish(),
});
export const listSessionParams = z.object({
  cwd: absolutePath.optional(),
  cursor: z.string().nullish(),
  _meta: z
    .object({
      "otherside/list": z.object({ limit: z.number().int().positive().optional() }).optional(),
    })
    .nullish(),
});
export type SessionListQuery = z.infer<typeof listSessionParams>;
export const promptParams = sessionParams.extend({
  prompt: z.array(content).min(1),
  _meta: z
    .object({
      "otherside/messageId": z.uuid().optional(),
      /** The spoken conversation's request this prompt carries out. */
      "otherside/voiceWork": z.string().min(1).max(128).optional(),
    })
    .nullish(),
});
export const sessionReadParams = sessionParams
  .extend({
    agentId: z.string().min(1).max(128).optional(),
    after: z
      .object({ bytes: z.number().int().nonnegative(), seam: z.string().max(512) })
      .optional(),
    before: z.object({ bytes: z.number().int().nonnegative() }).optional(),
    limit: z.number().int().min(1).max(2000).optional(),
    outline: z.boolean().optional(),
    images: z.enum(["omit", "inline"]).optional(),
  })
  .refine((value) => !(value.after && value.before), "Use either after or before, not both.");
export const MAX_SESSION_TITLE_CHARS = 200;
export const sessionUpdateParams = sessionParams
  .extend({
    title: z.string().trim().min(1).max(MAX_SESSION_TITLE_CHARS).optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) => value.title !== undefined || value.archived !== undefined,
    "Give a title, an archived state, or both.",
  );
export type SessionMetadataUpdate = z.infer<typeof sessionUpdateParams>;
export const sessionMessageParams = sessionParams.extend({ messageId: z.uuid() });
export const steerParams = sessionMessageParams.extend({ prompt: promptParams.shape.prompt });
/** The sign-in the person switches a session to with its model: an extra one's id, or `standard`. */
const signInChoice = z
  .object({ "otherside/signIn": z.string().min(1).max(64).optional() })
  .nullish();
export const modelParams = sessionParams.extend({
  modelId: z.string().min(1),
  _meta: signInChoice,
});
export const modeParams = sessionParams.extend({ modeId: z.string().min(1) });
export const configParams = z.discriminatedUnion("configId", [
  sessionParams.extend({
    configId: z.enum(["model", "effort", "mode"]),
    value: z.string().min(1),
    type: z.literal("id").optional(),
    _meta: signInChoice,
  }),
  sessionParams.extend({
    configId: z.enum(["ultracode", "fastMode"]),
    value: z.boolean(),
    type: z.literal("boolean"),
  }),
]);
export const permissionResponse = z.object({
  outcome: z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal("cancelled") }),
    z.object({ outcome: z.literal("selected"), optionId: z.string() }),
  ]),
});

export const elicitationResponse = z.discriminatedUnion("action", [
  z.object({ action: z.literal("cancel") }),
  z.object({ action: z.literal("decline") }),
  z.object({
    action: z.literal("accept"),
    content: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  }),
]);

export type SessionSetup = z.infer<typeof newSessionParams>;
export type PromptContent = z.infer<typeof content>;
