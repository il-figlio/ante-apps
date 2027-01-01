import { conversationErrorText } from "@/features/connection/linkError";

import { CommandIdentityError, isDefinitiveRefusal } from "./pendingCommands";

/**
 * Whether the phone knows an action did not happen: it never left the phone
 * (`CommandIdentityError`), or the desktop answered with a code that it did not
 * run. Anything else (a timeout, a dropped link, "Outcome unknown", an older
 * desktop's uncoded error) may still have happened, and is told as not confirmed.
 */
export function wasRefused(reason: unknown): boolean {
  return reason instanceof CommandIdentityError || isDefinitiveRefusal(reason);
}

export function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export type FailureWords = { refused: string; unconfirmed: string; unconfirmedMessage: string };

/** What a failed action's alert says: the reason it was refused, or that it may still have happened. */
export function failureAlert(reason: unknown, words: FailureWords): [title: string, message: string] {
  return wasRefused(reason)
    ? [words.refused, conversationErrorText(reasonText(reason))]
    : [words.unconfirmed, words.unconfirmedMessage];
}

export const SEND_FAILED: FailureWords = {
  refused: "Message not sent",
  unconfirmed: "Delivery not confirmed",
  unconfirmedMessage: "Your message may have arrived. Check the conversation before sending again.",
};
export const STOP_FAILED: FailureWords = {
  refused: "Could not stop",
  unconfirmed: "Stop not confirmed",
  unconfirmedMessage: "The session may have stopped. Check it before trying again.",
};
