import type { Catalog } from "./ConnectionProvider";
import versionOne from "../../../compatibility/protocol-v1.json";

export const previousAnteRoute = versionOne.route;
export const previousPreferences = versionOne.preferences;
export const previousInvitationProtocol = `${versionOne.invitationScheme}:`;

// A phone may still scan and paste invitations created by previous hosts.
const invitationSchemes = `(?:ante-mobile|${versionOne.invitationScheme})`;
export const invitationLink = new RegExp(`^${invitationSchemes}://`, "i");
export const pairingLink = new RegExp(`^(${invitationSchemes}://|/)pair([?/]|$)`, "i");

/**
 * Protocol 1 conversation IDs are opaque. They also identify pending command
 * receipts, drafts and native transcript snapshots. A renamed ID would split
 * the history and could make a retry look like a new send.
 */
export const anteConversationId = (id: string) => versionOne.conversationPrefix + id;

export function anteForConversation(conversationId?: string): string | undefined {
  return conversationId?.startsWith(versionOne.conversationPrefix)
    ? conversationId.slice(versionOne.conversationPrefix.length)
    : undefined;
}

/** Accept a v1 property when the current name is absent. Preserve explicit empty values. */
function property(value: unknown, key: string, oldKey: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : record[oldKey];
}

export const catalogAntes = (value: unknown) => property(value, "antes", versionOne.catalog);
export const selectedAnteIds = (value: unknown) => property(value, "anteIds", versionOne.selection);
export const anteForAlert = (value: unknown) => {
  const id = property(value, "anteId", versionOne.anteId);
  return typeof id === "string" ? id : undefined;
};

/** Normalize host and cached catalogs at ingress. Keep canonical objects by reference. */
export function readAnteCatalog(value: unknown): Catalog | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const antes = catalogAntes(raw);
  if (!Array.isArray(antes) || !Array.isArray(raw.projects) || !Array.isArray(raw.sessions)) return null;
  let sessions = raw.sessions;
  if (sessions.some((s) => s && typeof s === "object" && versionOne.anteId in s)) {
    sessions = sessions.map((s) => {
      if (!s || typeof s !== "object" || !(versionOne.anteId in s)) return s;
      const { [versionOne.anteId]: previous, ...session } = s;
      return "anteId" in session ? session : { ...session, anteId: previous };
    });
  }
  if (!(versionOne.catalog in raw) && sessions === raw.sessions) return value as Catalog;
  const { [versionOne.catalog]: _, ...catalog } = raw;
  return { ...catalog, antes, sessions } as Catalog;
}
