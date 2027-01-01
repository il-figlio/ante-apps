import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";

import { isFingerprint } from "./hostKeys";
import type { Identity } from "./nativeLink";

const LEGACY = "ante.mobile.identity";
const INDEX = "ante.mobile.boxKeys";
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

// The saved pairing selects the key. Two slots keep even a second enrollment at the
// same Box from overwriting the current identity before SQLite switches pairings.
type Owner = { fingerprint: string; boxSlot?: 0 | 1 };

export function identityKey(owner: Owner) {
  if (owner.boxSlot === undefined) return LEGACY;
  if (!isFingerprint(owner.fingerprint) || (owner.boxSlot !== 0 && owner.boxSlot !== 1))
    throw new Error("Invalid saved Box identity");
  return `${LEGACY}.${owner.fingerprint}.${owner.boxSlot}`;
}

/** A saved phone key, or null when it can't be read. Such a key can't sign, so callers treat it as corrupt. */
export function parseIdentity(raw: string): Identity | null {
  try {
    const identity = JSON.parse(raw);
    if (typeof identity?.certificate === "string" && identity.certificate &&
        typeof identity.privateKey === "string" && identity.privateKey) return identity;
  } catch {}
  return null;
}

// SecureStore cannot enumerate keys. Index names before writing credentials, and
// remove names only after deletion, so interrupted cleanup is safe to repeat.
// The index is kept twice, in SecureStore and (names only, never credentials) in the kv store,
// so one corrupt copy loses no name: the names are the union of the copies that parse.
const names = (raw: string | null): string[] | null => {
  if (raw === null) return [];
  try {
    const keys = JSON.parse(raw);
    if (Array.isArray(keys) && keys.every(key => typeof key === "string" && /^ante\.mobile\.identity\.[a-f0-9]{64}\.[01]$/.test(key)))
      return keys;
  } catch {}
  return null;
};

/** The indexed names, and whether a copy is corrupt or behind (rewritten by the next prune). A copy that can't be read throws. */
async function boxKeys(): Promise<{ keys: string[]; stale: boolean }> {
  const copies = [names(await SecureStore.getItemAsync(INDEX)), names(await Storage.getItem(INDEX))];
  // A corrupt copy must not block pairing for good: it counts as empty, and the other copy still names
  // keys staged for other Boxes. Only when both are corrupt do such keys stay unreachable.
  const keys = [...new Set(copies.flatMap(copy => copy ?? []))];
  return { keys, stale: copies.some(copy => copy === null || copy.length !== keys.length) };
}

async function writeIndex(keys: string[]) {
  if (keys.length) {
    await SecureStore.setItemAsync(INDEX, JSON.stringify(keys), options);
    await Storage.setItem(INDEX, JSON.stringify(keys));
  } else {
    await SecureStore.deleteItemAsync(INDEX);
    await Storage.removeItem(INDEX);
  }
}

export async function saveIdentity(owner: Owner, identity: Identity) {
  const key = identityKey(owner);
  if (key !== LEGACY) {
    const { keys, stale } = await boxKeys();
    if (stale || !keys.includes(key)) await writeIndex([...keys.filter(name => name !== key), key]);
  }
  await SecureStore.setItemAsync(key, JSON.stringify(identity), options);
}

async function deleteChecked(key: string) {
  await SecureStore.deleteItemAsync(key);
  if (await SecureStore.getItemAsync(key) !== null) throw new Error("Could not retire the old pairing.");
}

export async function removeIdentity(owner: Owner) {
  const key = identityKey(owner);
  await deleteChecked(key);
  if (key !== LEGACY) await writeIndex((await boxKeys()).keys.filter(name => name !== key));
}

export async function pruneIdentities(current: Owner | null) {
  const keep = current && identityKey(current);
  const { keys, stale } = await boxKeys();
  // Also covers a same-Box staged slot that a dropped index no longer names.
  if (current?.boxSlot !== undefined) {
    const other = identityKey({ ...current, boxSlot: current.boxSlot === 0 ? 1 : 0 });
    if (!keys.includes(other) && await SecureStore.getItemAsync(other) !== null) await deleteChecked(other);
  }
  for (const key of keys) {
    if (key !== keep) await deleteChecked(key);
  }
  // Names are dropped only after their keys are deleted. The current Box key is listed again
  // when a dropped index lost it, so a later switch or Forget still retires it.
  const want = keep && keep !== LEGACY ? [keep] : [];
  if (stale || keys.length !== want.length || keys[0] !== want[0]) await writeIndex(want);
  if (keep !== LEGACY && await SecureStore.getItemAsync(LEGACY) !== null) await deleteChecked(LEGACY);
}
