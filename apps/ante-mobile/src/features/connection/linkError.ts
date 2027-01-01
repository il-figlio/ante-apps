/**
 * An error from the native link, with who produced it (N1).
 *
 * The native module answers `{ ok: false, error, origin?, code? }`:
 * - `origin: "desktop"` with a `code` is the desktop's own answer that the command did not run
 *   (`refusalCode`; HOST_EXECUTION_CONTRACT.md "Refusal codes").
 * - `origin: "link"` is the link's own failure (a dropped connection, a timeout). It says nothing
 *   about whether the desktop ran the command.
 * - Neither (an older native module or desktop, or a phone-side error) is unknown.
 * Only a desktop code may settle a command's ID; everything else keeps it.
 */
export const DESKTOP_REFUSAL_CODES = ["invalid", "refused", "not_run", "failed", "unavailable"] as const;
export type RefusalCode = (typeof DESKTOP_REFUSAL_CODES)[number];
export type ErrorOrigin = "desktop" | "link";

export class LinkError extends Error {
  constructor(
    message: string,
    readonly origin: ErrorOrigin | null,
    readonly refusalCode: RefusalCode | null,
  ) {
    super(message);
    this.name = "LinkError";
  }
}

/** The error for a failed native response. Unknown origins and codes are dropped. */
export function linkErrorFrom(response: { error?: unknown; origin?: unknown; code?: unknown }): LinkError {
  const message = typeof response.error === "string" && response.error ? response.error : "Desktop connection failed";
  const origin = response.origin === "desktop" || response.origin === "link" ? response.origin : null;
  const code =
    origin === "desktop" && DESKTOP_REFUSAL_CODES.includes(response.code as RefusalCode)
      ? (response.code as RefusalCode)
      : null;
  return new LinkError(message, origin, code);
}

/** The desktop's refusal code on this error, if the desktop sent one. */
export function refusalCodeOf(reason: unknown): RefusalCode | null {
  return reason instanceof LinkError && reason.origin === "desktop" ? reason.refusalCode : null;
}

// A fresh handshake can fail the same way for a removed phone and an outage.
// Only an explicit response warrants saying the pairing is no longer valid.
export function pairingHelp(error: string | null) {
  const removed = error === "Device revoked" || error === "Device revoked or not paired";
  return removed
    ? "This phone is no longer paired. Get a new invite, disconnect in Settings and pair again."
    : "Check your connection. If this phone was removed, get a new invite, disconnect in Settings and pair again.";
}

/** A conversation's refusal as the owner reads it. Some conversations are served over Tailscale only, whatever the phone's network. */
export function conversationErrorText(error: string): string {
  return /^requires tailscale$/i.test(error.trim())
    ? "This conversation is only available over Tailscale. Turn on Tailscale on this phone and on your computer."
    : error;
}
