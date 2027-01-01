import { invitationLink } from "./anteIdentity";
import { PHRASE_WORDS } from "./phraseWords";
import type { Address } from "./nativeLink";

/** The port an Ante Box listens on for phones. */
export const BOX_PORT = 38416;

export const BOX_CODE_HINT = "Enter the code shown on your Box, like 7-cobalt-fjord-ember-delta.";

/**
 * A one-time Box code, normalized as the Box reads it (mobile-link `pake::parse_code`):
 * a slot from 1 to 99, then 3 to 6 phrase words. Case, spaces and hyphens don't matter.
 * Checked here first, so a typo fails on the phone instead of using up the code.
 */
export function checkBoxCode(code: string) {
  const [slot, ...words] = code.trim().toLowerCase().split(/[-\s]+/).filter(Boolean);
  const number = /^\d{1,3}$/.test(slot ?? "") ? Number(slot) : 0;
  if (number < 1 || number > 99) return { problem: "Start with a number from 1 to 99." };
  if (words.length > 6) return { problem: "Use 3 to 6 words after the number." };
  const unknown = words.findIndex((word) => !PHRASE_WORDS.includes(word));
  if (unknown !== -1) {
    // A valid prefix in the word still being typed is incomplete, not a spelling error.
    if (unknown === words.length - 1 && !/[-\s]$/.test(code) && PHRASE_WORDS.some(word => word.startsWith(words[unknown])))
      return { hint: `Finish word ${unknown + 1}.` };
    return { problem: `Check word ${unknown + 1}. It isn’t in the Box word list.` };
  }
  if (words.length < 3) return { hint: "Enter 3 to 6 words after the number." };
  return { normalized: `${number}-${words.join("-")}` };
}

export function normalizeBoxCode(code: string): string {
  const result = checkBoxCode(code);
  if (!result.normalized) throw new Error(BOX_CODE_HINT);
  return result.normalized;
}

/** A Box name or tailnet address, with an optional `:port`. */
export function boxAddress(text: string): Address {
  const value = text.trim();
  const withPort = /^([^:\s/]+):(\d{1,5})$/.exec(value);
  const host = withPort ? withPort[1] : value.replace(/^\[(.*)\]$/, "$1");
  const port = withPort ? Number(withPort[2]) : BOX_PORT;
  if (!host || host.length > 253 || /[\s/?#@]/.test(host) || port < 1 || port > 65535)
    throw new Error("Enter your Box's name or tailnet address, like ante-box-alpha.");
  return { host, port };
}

export type BoxRequest = { address: Address; code: string };

/** Whether `text` is an `ante-mobile://box` link (or its `/box` path from the system). */
export const isBoxLink = (text: string) => /^(ante-mobile:\/\/|\/)box(\?|\/|$)/i.test(text.trim());

/** `ante-mobile://box?h=HOST&c=CODE`, from a scan, a paste or the system. */
export function parseBoxLink(text: string): BoxRequest {
  const url = new URL(text.trim().replace(/^\//, "ante-mobile://"));
  if (url.protocol !== "ante-mobile:" || url.hostname !== "box") throw new Error("Use a pairing link from Ante Box.");
  return { address: boxAddress(url.searchParams.get("h") ?? ""), code: normalizeBoxCode(url.searchParams.get("c") ?? "") };
}

export function boxHost({ host, port }: Address): string {
  return port === BOX_PORT ? host : `${host}:${port}`;
}

/** The link the Box sheet's two fields stand for, so every path pairs the same way. */
export function boxLink(host: string, code: string): string {
  const address = boxAddress(host);
  const normalized = normalizeBoxCode(code);
  const h = boxHost(address);
  return `ante-mobile://box?h=${encodeURIComponent(h)}&c=${normalized}`;
}

/** What the Box sheet sends on: a desktop invitation pasted whole, else the link its two fields stand for. */
export function boxSheetLink(host: string, code: string): string {
  const value = host.trim();
  if (isBoxLink(value)) throw new Error("Enter your Box’s name and the code it shows, not a link.");
  if (invitationLink.test(value)) return value;
  return boxLink(value, code);
}

/** Native errors can include a peer’s reply. Never echo its advice or infer code safety from text. */
export function boxExchangeProblem(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message.startsWith("Cannot reach your desktop") || message === "Box has no usable address")
    return "Couldn’t reach your Box. Check its name and your Tailscale connection.";
  if (message === "This Box could not prove it knows the code") return message;
  if (message === "Timed out") return "Box pairing timed out.";
  return "Couldn’t pair with your Box.";
}

export function boxPairingError(reason: unknown, started = true): string {
  const message = (reason instanceof Error ? reason.message : String(reason)).trim();
  const advice = started
    ? "The code may have been used. Get a new code from your Box before trying again."
    : "This phone didn’t start pairing with the Box.";
  return `${/[.?!]$/.test(message) ? message : `${message}.`} ${advice}`;
}
