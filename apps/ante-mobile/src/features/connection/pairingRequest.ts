import { pairingLink } from "./anteIdentity";
import { useSyncExternalStore } from "react";

import { isBoxLink, parseBoxLink } from "./boxPairing";
import { fingerprintPhrase } from "./fingerprintPhrase";
import { displayHostName, parseInvitation } from "./invitation";
import type { Desktop } from "./nativeLink";

/**
 * Where a pairing link came from. Only the in-app scanner is trusted to be a deliberate act.
 * `typed` is a Box name and code entered in the Box sheet, the only way a Box code pairs besides a scan.
 */
export type PairingOrigin = "scanner" | "typed" | "pasted" | "deeplink";

export type PairingPlan = {
  /** An invitation carries the host's certificate; a Box code is checked by the Box itself. */
  kind: "invitation" | "box";
  desktopName: string;
  /** The 4-word phrase for the desktop's certificate. A Box shows it only after pairing. */
  phrase: string | null;
  /** The desktop that pairing would replace, if one is paired. */
  replaces: string | null;
  /** A scanned code needs one tap; links from outside the scanner need the full step. */
  style: "light" | "full";
  /** Always false: nothing pairs, or replaces a desktop, until the user confirms. */
  autoConnect: false;
};

/** What to show before a link pairs. Throws what parseInvitation throws. */
export function planPairing(
  link: string,
  origin: PairingOrigin,
  existing: Pick<Desktop, "name"> | null,
): PairingPlan {
  const replaces = existing ? displayHostName(existing.name) : null;
  if (isBoxLink(link)) {
    // Whoever writes a Box link picks the host and knows its code, so the proof can't tell their
    // server from yours. Only codes entered or scanned inside the app pair; links, pasted or opened, never do.
    if (origin === "pasted" || origin === "deeplink")
      throw new Error("Box links can’t pair. Scan the QR in Ante Mobile or enter the name and code shown on your trusted Box.");
    const { address } = parseBoxLink(link);
    // A code never pairs on one tap, even from the scanner: it is used up by trying.
    return { kind: "box", desktopName: address.host, phrase: null, replaces, style: "full", autoConnect: false };
  }
  const invitation = parseInvitation(link);
  return {
    kind: "invitation",
    desktopName: displayHostName(invitation.name),
    phrase: fingerprintPhrase(invitation.fingerprint),
    replaces,
    style: origin === "scanner" && !existing ? "light" : "full",
    autoConnect: false,
  };
}

export type PairingRequest = { link: string; origin: PairingOrigin };

let pending: PairingRequest | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

/** Asks the user to confirm a link; the link is held in memory only, never stored or logged. */
export function requestPairing(link: string, origin: PairingOrigin) {
  pending = { link, origin };
  emit();
}
export function clearPairingRequest() {
  pending = null;
  emit();
}
export function usePairingRequest(): PairingRequest | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => pending,
    () => null,
  );
}

/** Whether a URL opened by the system is a pairing link. */
export function isPairingUrl(url: string): boolean {
  return pairingLink.test(url.trim()) || isBoxLink(url);
}
