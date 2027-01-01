import { CommandIdentityError } from "@/features/workspace/pendingCommands";

/** Raise this when what is shared, or with whom, changes: everyone is then asked again. */
const VERSION = 1;

/** The owner's answer for one paired computer; null until they give one. */
export type AiConsent = "agreed" | "declined" | null;

export const consentRecord = (deviceId: string | undefined, agreed: boolean, at = Date.now()) =>
  JSON.stringify({ version: VERSION, deviceId, agreed, at });

/** The saved answer. One for another pairing or an older wording, or one that can't be read, doesn't count. */
export function savedConsent(raw: string | null, deviceId: string | undefined): AiConsent {
  try {
    const saved = raw ? JSON.parse(raw) : null;
    if (!deviceId || saved?.version !== VERSION || saved.deviceId !== deviceId || typeof saved.agreed !== "boolean") return null;
    return saved.agreed ? "agreed" : "declined";
  } catch {
    return null;
  }
}

/** Requests that make the computer pass something on to an AI provider. */
export const SHARES_WITH_AI: Record<string, (params: Record<string, unknown>) => boolean> = {
  "session.start": () => true,
  "conversation.send": () => true,
  "session.answerQuestion": () => true,
  "session.resumeUsage": () => true,
  "session.resumeUsageAtReset": (params) => params.enabled !== false,
  // Refusing a request must always work.
  "approvals.decide": (params) => params.decision !== "deny",
  // Writing a commit message sends the changes to a model; the other Git actions stay on the computer.
  "project.gitAction": (params) => params.action === "generate",
};

export const sharesWithAi = (method: string, params: object) =>
  Object.hasOwn(SHARES_WITH_AI, method) && SHARES_WITH_AI[method](params as Record<string, unknown>);

/** Nothing was sent: the owner hasn't agreed to share with AI providers through this computer. */
export class AiConsentError extends CommandIdentityError {
  constructor() {
    super("AI sharing is off for this phone. You can change it in Settings → AI data sharing.", "notAgreed");
    this.name = "AiConsentError";
  }
}

export function requireAiConsent(consent: AiConsent, method: string, params: object) {
  if (consent !== "agreed" && sharesWithAi(method, params)) throw new AiConsentError();
}
