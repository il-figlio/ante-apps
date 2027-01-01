import { useSyncExternalStore } from "react";

import { leaseFor, onHostClosed } from "@/features/connection/hostWrites";

/**
 * The suggested reply sent, or on its way, for each card, by pairing, conversation and card: one per
 * card, whether it was tapped in the JS transcript or the native one, whose rows stay live until the
 * reply is in it. Kept until the desktop refuses it or says it never ran, so a reply that may have
 * arrived never goes twice. Only the option and its command ID; in memory only.
 */
export type ReplyLock = { option: string; commandId?: string };

const locks = new Map<string, ReplyLock>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
onHostClosed((host) => {
  for (const key of locks.keys()) if (key.startsWith(`${host}\n`)) locks.delete(key);
  changed();
});

/** A card in its conversation: part of its reply's command identity, so only a retry of that card reuses its ID. */
export const replyCard = (conversationId: string, card: string) => `${conversationId}\n${card}`;
/** The card's place under the desktop's current pairing. */
export const replyKey = (desktop: string | undefined, conversationId: string, card: string) =>
  `${desktop}\n${leaseFor(desktop)?.epoch}\n${replyCard(conversationId, card)}`;

export const heldReply = (key: string) => locks.get(key);

export function holdReply(key: string, option: string): ReplyLock {
  const lock = { option };
  locks.set(key, lock);
  changed();
  return lock;
}

/** The reply was refused: its card takes a tap again, unless another took its place. */
export function releaseReply(key: string, lock: ReplyLock) {
  if (locks.get(key) !== lock) return;
  locks.delete(key);
  changed();
}

/** The desktop says the reply sent under `commandId` never ran: its card takes a tap again. */
export function freeReply(host: string, commandId: string) {
  let freed = false;
  for (const [key, lock] of locks)
    if (key.startsWith(`${host}\n`) && lock.commandId === commandId) {
      locks.delete(key);
      freed = true;
    }
  if (freed) changed();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
/** The option held for a card, as it changes. */
export const useHeldReply = (key: string | null) =>
  useSyncExternalStore(subscribe, () => (key ? locks.get(key)?.option : undefined) ?? null);
