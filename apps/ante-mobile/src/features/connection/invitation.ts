import { previousInvitationProtocol } from "./anteIdentity";
import type { Desktop, Identity } from "./nativeLink";
export type Invitation = Omit<Desktop, "deviceId"> & {
  version: number;
  expires: number;
  identity: Identity;
};

/**
 * A host's name as text on one line. It comes from the other side (a link can carry any), and is shown
 * beside the words the owner compares: line breaks and characters that hide or reorder text go.
 */
export function displayHostName(name: string) {
  if (name === "Ante-box") return "Ante Box";
  const plain = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  const letters = Array.from(plain);
  return letters.length > 64 ? `${letters.slice(0, 63).join("")}…` : plain || (name && "Unnamed host");
}

const INVALID_CODE = "Invalid pairing code. Get a new link from Ante Desktop or Ante Box.";

function decodeInvitation(code: string): Invitation {
  try {
    const base64 = code.replaceAll("-", "+").replaceAll("_", "/");
    const bytes = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
    return JSON.parse(
      decodeURIComponent(
        Array.from(
          bytes,
          (byte) => `%${byte.charCodeAt(0).toString(16).padStart(2, "0")}`,
        ).join(""),
      ),
    ) as Invitation;
  } catch {
    // Never show decoder diagnostics or fragments of a private invitation.
    throw new Error(INVALID_CODE);
  }
}

export function parseInvitation(text: string): Invitation {
  if (text.length > 12_000) throw new Error("This pairing code is too large");
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new Error(INVALID_CODE);
  }
  // Older hosts still issue version one invitations for scanning and pasting.
  if ((url.protocol !== "ante-mobile:" && url.protocol !== previousInvitationProtocol) || url.hostname !== "pair")
    throw new Error(
      "Use a pairing link from Ante Desktop or Ante Box.",
    );
  const code = url.searchParams.get("i");
  if (!code || !/^[A-Za-z0-9_-]+$/.test(code))
    throw new Error(INVALID_CODE);
  const invitation = decodeInvitation(code);
  if (
    invitation?.version !== 1 ||
    typeof invitation.name !== "string" ||
    !invitation.name.trim() ||
    typeof invitation.fingerprint !== "string" ||
    !/^[a-f0-9]{64}$/.test(invitation.fingerprint) ||
    !Array.isArray(invitation.addresses) ||
    invitation.addresses.length < 1 ||
    invitation.addresses.length > 16 ||
    !invitation.addresses.every(
      (address) =>
        typeof address?.host === "string" &&
        address.host.length > 0 &&
        address.host.length <= 253 &&
        Number.isInteger(address.port) &&
        address.port > 0 &&
        address.port <= 65535,
    ) ||
    typeof invitation.identity?.certificate !== "string" ||
    typeof invitation.identity?.privateKey !== "string" ||
    typeof invitation.expires !== "number"
  )
    throw new Error(INVALID_CODE);
  if (invitation.expires <= Date.now() / 1000)
    throw new Error(
      "This code expired. Get a new pairing link from Ante Desktop or Ante Box.",
    );
  return invitation;
}
