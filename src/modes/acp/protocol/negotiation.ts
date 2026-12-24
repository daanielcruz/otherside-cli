import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import type { ProtocolObject, ProtocolVersion } from "./types.ts";

/** `conversationAudio`: this agent can open a microphone and speaker for a spoken conversation. */
export function initializeResponse(
  version: ProtocolVersion,
  agent: { conversationAudio: boolean },
): ProtocolObject {
  const info = { name: "otherside", version: OTHERSIDE_VERSION };
  const prompt = { image: true, audio: false, embeddedContext: true };
  const _meta = {
    "otherside/clientTools": { fs: false, terminal: false },
    "otherside/concurrentPrompts": false,
  };
  const extensions = {
    "otherside/usage": true,
    "otherside/usageHistory": true,
    "otherside/usageResets": true,
    "otherside/usageBalances": true,
    "otherside/signIn": true,
    "otherside/signInSubmit": true,
    "otherside/signInCancel": true,
    "otherside/signInForms": true,
    "otherside/signOut": true,
    "otherside/storedSignIns": true,
    "otherside/extraSignIns": true,
    "otherside/catalog": true,
    "otherside/complete": true,
    "otherside/investigate": true,
    "otherside/clientContext": true,
    "otherside/sessionActivity": true,
    "otherside/sessionCwd": true,
    "otherside/turnWaiting": true,
    "otherside/sessionList": true,
    "otherside/sessionSteer": true,
    "otherside/sessionSendNow": true,
    "otherside/sessionRewind": true,
    "otherside/sessionRead": true,
    "otherside/sessionUpdate": true,
    "otherside/promptHooks": true,
    "otherside/quotaStop": true,
    "otherside/settings": true,
    "otherside/jobs": true,
    "otherside/dictation": true,
    "otherside/conversation": true,
    ...(agent.conversationAudio ? { "otherside/conversationAudio": true } : {}),
    "otherside/extensions": true,
  };
  if (version === 2) {
    return {
      protocolVersion: version,
      info,
      capabilities: {
        _meta: extensions,
        session: {
          prompt: { image: {}, embeddedContext: {} },
          mcp: { stdio: {}, http: {} },
          fork: {},
          delete: {},
        },
      },
      authMethods: [],
      _meta,
    };
  }
  return {
    protocolVersion: version,
    agentInfo: info,
    agentCapabilities: {
      _meta: extensions,
      loadSession: true,
      promptCapabilities: prompt,
      mcpCapabilities: { http: true, sse: true },
      sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {}, delete: {} },
    },
    authMethods: [],
    _meta,
  };
}
