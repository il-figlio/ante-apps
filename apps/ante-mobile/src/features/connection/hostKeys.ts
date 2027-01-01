/**
 * The one list of where this phone keeps state for a paired desktop, by exact key shape. "Forget this
 * desktop" erases exactly these and nothing else: a key is the desktop's only when its structure says so
 * (its fingerprint as a whole namespace segment, or its exact per-desktop key), never because the
 * fingerprint or device id happens to appear somewhere inside it.
 */
import { previousPreferences } from "@/features/connection/anteIdentity";
import { commandIdentityKey } from "@/features/workspace/pendingCommands";

/** A desktop's certificate fingerprint: 64 hex characters. */
export const isFingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);

/** `ante.mobile.<fingerprint>.<kind>`: catalog, selection, cached turns, backgrounds, reactions. */
export const hostKey = (fingerprint: string, kind: string) => `ante.mobile.${fingerprint}.${kind}`;
export const backgroundKey = (fingerprint: string, projectId: string) =>
  hostKey(fingerprint, `background.${projectId}`);
export const reactionsKey = (fingerprint: string, conversationId: string) =>
  hostKey(fingerprint, `reactions.${conversationId}`);
export const turnsKey = (fingerprint: string, conversationId: string) =>
  hostKey(fingerprint, `turns.${conversationId}`);
export const turnsIndexKey = (fingerprint: string) => hostKey(fingerprint, "turns");
/** Where the user last was (lastPlace.ts). */
export const lastPlaceKey = (fingerprint: string) => `ante.lastPlace.${fingerprint}`;
/** Antes' last-seen activity (anteSeen.ts). */
export const anteSeenKey = (fingerprint: string) => `ante.seen.${fingerprint}`;
export const previousAnteSeenKey = (fingerprint: string) => `${previousPreferences.seen}.${fingerprint}`;
/** New sessions' default models, by the device id the desktop gave this phone (defaultModel.ts). */
export const defaultModelKey = (deviceId: string) => `defaultModel:${deviceId}`;
export { commandIdentityKey };

/** Whether `name` is one of the keys kept for this desktop (fingerprint) and this pairing's device id. */
export function isHostKey(name: string, desktop: { fingerprint: string; deviceId?: string }) {
  const { fingerprint, deviceId } = desktop;
  return (
    name.startsWith(`ante.mobile.${fingerprint}.`) ||
    name === lastPlaceKey(fingerprint) ||
    name === anteSeenKey(fingerprint) ||
    name === previousAnteSeenKey(fingerprint) ||
    name === commandIdentityKey(fingerprint) ||
    (!!deviceId && name === defaultModelKey(deviceId))
  );
}
