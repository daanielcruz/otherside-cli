import USER_PRIVACY_SECTION from "@/harness/core/text-output/user-privacy.md" with { type: "text" };

/** Keeps what the agent learns about the user out of requests to outside services. */
export const USER_PRIVACY_NOTE = USER_PRIVACY_SECTION.trimEnd();
