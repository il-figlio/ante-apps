/**
 * "Forget this desktop" on the phone's side: what it erases, in what order, and what it may honestly say
 * about it afterwards.
 *
 * Everything the phone keeps for one desktop has a key or folder shaped for that desktop (hostKeys.ts;
 * `<fingerprint>/` under the background and native transcript folders), so erasing one desktop never
 * touches another's or the app's general settings.
 *
 * The work is first recorded in a journal (FORGET_PENDING) and only retired once every step is checked,
 * so a deletion that fails, or an app closed half way, is finished later: when the app next opens, and
 * before it pairs again. A journal that cannot be read or does not make sense counts as an unfinished
 * erase, never as none. Each run deletes only what the journal names: the pairing record and identity
 * of that pairing (a newer pairing's are left alone), and that desktop's keys and folders.
 *
 * Before deleting anything the desktop is closed for writing (hostWrites.ts, and the native transcript
 * cache): writes still running are waited for and later ones refused, so a poll, a cache write, a photo
 * being prepared or a transcript worker saving as it stops cannot bring back what was just erased.
 *
 * Leaving the desktop (device.leave) is a separate result: unless the desktop confirmed it, the owner
 * still has to revoke the phone there, however completely the phone erased its own side.
 *
 * Stores are passed in so the whole sequence runs against synthetic stores in tests.
 */
import { anteConversationId, catalogAntes } from "@/features/connection/anteIdentity";
import { backgroundKey, hostKey, isFingerprint, isHostKey, reactionsKey } from "./hostKeys";

export { backgroundKey, hostKey, reactionsKey };

/**
 * Keys written before backgrounds and reactions were kept per desktop. They name only a project or a
 * conversation, and another desktop can use the same id, so nothing proves which desktop they came from.
 * They are quarantined: nothing reads or shows them, and Forget never deletes them; it reports how many
 * are left.
 */
export const LEGACY_BACKGROUND_PREFIX = "background:";
export const LEGACY_REACTIONS_PREFIX = "ante.reactions.";

/** The journal of an unfinished forget, retired once the phone's side is fully erased. */
export const FORGET_PENDING = "ante.mobile.forgetPending";
export const NEWER_PAIRING =
  "This phone’s saved connection was made by a newer version of Ante Mobile. Update Ante Mobile to use it. To pair again on this version, delete Ante Mobile and install it again. Nothing was changed.";

export function checkSlot(slot: unknown) {
  if (Number.isInteger(slot) && (slot as number) > 1) throw new Error(NEWER_PAIRING);
}

export const PAIRING_KEY = "ante.mobile.pairing";

export type ForgetTarget = {
  fingerprint: string;
  boxSlot?: 0 | 1;
  /** The device id of the enrollment being forgotten: a newer enrollment of the same desktop has another. */
  deviceId: string;
  /** Whether the desktop confirmed device.leave. */
  left: boolean;
  /** The public certificate of the identity this enrollment used, so a later run never deletes another. */
  identityCertificate: string;
  /** This desktop's conversation ids, from its own keys: they locate its older native transcript snapshots. */
  conversations: string[];
};

/** What the journal says: no erase pending, one pending, or a journal that cannot be trusted. */
export type Journal =
  | { state: "none" }
  | { state: "pending"; target: ForgetTarget }
  | { state: "unreadable" };

/** Local erasure steps that can fail, in the order they run. */
export type ForgetStep = "pairing" | "identity" | "data" | "backgrounds" | "chats" | "journal";

export type ForgetResult = {
  /** The desktop confirmed that this phone left. */
  left: boolean;
  /** Every local step finished and was checked, and the journal was retired. */
  erased: boolean;
  failed: ForgetStep[];
  /** Older unscoped (quarantined) items still on this phone; null when they could not be counted. */
  olderKept: number | null;
};

export type KeyValueStore = {
  getAllKeys(): Promise<readonly string[]>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};

export type IdentityStore = {
  read(target: ForgetTarget): Promise<string | null>;
  remove(target: ForgetTarget): Promise<void>;
};

export type BackgroundFiles = {
  /**
   * Deletes the desktop's background photo and render folders. `erased` only when both are confirmed
   * gone (a folder that can't be inspected is not); `legacyKept` counts the older, unscoped
   * (quarantined) photos and renders, or is null when they could not be counted. Throws when it cannot
   * check at all.
   */
  erase(fingerprint: string): Promise<{ erased: boolean; legacyKept: number | null }>;
};

export type TranscriptSnapshots = {
  /**
   * Closes the desktop's native transcript cache (a worker saving as it stops is refused), deletes its
   * snapshots, and the older flat snapshots whose name is derived from this desktop's fingerprint and one
   * of `conversations`. Throws when it cannot (for example a build without this control).
   */
  erase(fingerprint: string, conversations: string[]): Promise<{ erased: boolean; legacyKept: number | null }>;
};

export type ForgetStores = {
  kv: KeyValueStore;
  identity: IdentityStore;
  files: BackgroundFiles;
  transcripts: TranscriptSnapshots;
  /** Closes the desktop for writing and waits for writes already running (closeHost in hostWrites.ts). */
  close: (fingerprint: string) => Promise<void>;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((item) =>
        typeof item === "string" ? [item] : item && typeof item.id === "string" ? [item.id] : [],
      )
    : [];

async function readJson(kv: KeyValueStore, key: string): Promise<unknown> {
  const raw = await kv.getItem(key); // Storage failure is not an empty inventory.
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const certificateOf = (raw: string | null): string | null => {
  try {
    const parsed = raw ? (JSON.parse(raw) as { certificate?: unknown }) : null;
    return parsed && typeof parsed.certificate === "string" ? parsed.certificate : null;
  } catch {
    return null;
  }
};

/** This desktop's conversation ids, only from its own keys (its catalog and its cached-turn index). */
export async function hostConversations(kv: KeyValueStore, fingerprint: string): Promise<string[]> {
  const catalog = (await readJson(kv, hostKey(fingerprint, "catalog"))) as {
    sessions?: unknown;
  } | null;
  return [...new Set([
    ...strings(catalog?.sessions),
    ...strings(catalogAntes(catalog)).map(anteConversationId),
    ...strings(await readJson(kv, hostKey(fingerprint, "turns"))),
  ])];
}

/**
 * What to erase for `desktop`, worked out before anything is deleted. Conversation ids come only from
 * this desktop's own keys (its catalog and its cached-turn index). Throws when the enrollment cannot be
 * bound (no device id, or an identity without a readable certificate): nothing is erased then.
 */
export async function planForget(
  kv: KeyValueStore,
  desktop: { fingerprint: string; deviceId?: string; boxSlot?: 0 | 1 },
  identity: string | null,
): Promise<ForgetTarget> {
  const certificate = certificateOf(identity);
  const target = {
    fingerprint: desktop.fingerprint,
    boxSlot: desktop.boxSlot,
    deviceId: desktop.deviceId ?? "",
    left: false,
    identityCertificate: certificate ?? "",
    conversations: await hostConversations(kv, desktop.fingerprint),
  };
  if (!isTarget(target)) throw new Error("Nothing was erased: this pairing cannot be identified well enough to erase it.");
  return target;
}

/** A journal entry this phone can act on: the desktop, the exact enrollment and its identity are named. */
function isTarget(value: Partial<ForgetTarget> | null): value is ForgetTarget {
  return (
    !!value &&
    isFingerprint(value.fingerprint) &&
    (value.boxSlot === undefined || value.boxSlot === 0 || value.boxSlot === 1) &&
    typeof value.left === "boolean" &&
    typeof value.deviceId === "string" &&
    value.deviceId.length > 0 &&
    typeof value.identityCertificate === "string" &&
    value.identityCertificate.length > 0 &&
    Array.isArray(value.conversations) &&
    value.conversations.every((id) => typeof id === "string")
  );
}

/** Reads the journal. Present but unreadable or malformed is "unreadable": an erase that may be unfinished. */
export async function readJournal(kv: KeyValueStore): Promise<Journal> {
  let raw: string | null;
  try {
    raw = await kv.getItem(FORGET_PENDING);
  } catch {
    return { state: "unreadable" };
  }
  if (raw === null) return { state: "none" };
  try {
    // A journal without the enrollment binding (device id and identity certificate) cannot prove what it
    // may delete: it counts as unreadable, so nothing is deleted and pairing stays blocked.
    const value = JSON.parse(raw) as Partial<ForgetTarget> | null;
    if (isTarget(value)) return { state: "pending", target: value };
  } catch {}
  return { state: "unreadable" };
}

/** Writes the journal and reads it back; throws unless it is durably there and bound. */
export async function writeJournal(kv: KeyValueStore, target: ForgetTarget) {
  if (!isTarget(target)) throw new Error("journal not bound");
  const value = JSON.stringify(target);
  await kv.setItem(FORGET_PENDING, value);
  if ((await kv.getItem(FORGET_PENDING)) !== value) throw new Error("journal not saved");
}

const attempter = (failed: ForgetStep[]) =>
  async (step: ForgetStep, run: () => Promise<boolean | void> | boolean | void) => {
    try {
      if ((await run()) === false) failed.push(step);
    } catch {
      failed.push(step);
    }
  };

/**
 * Forget's data, backgrounds and chats steps: erases and checks the desktop's keys, background folders and
 * native transcript snapshots, adding each step that failed to `failed`. Touches no pairing record, identity
 * or journal, so it also serves a launch that drops a saved connection it can't use. Safe to repeat.
 */
export async function eraseHostData(
  target: { fingerprint: string; deviceId?: string; conversations: string[] },
  stores: Pick<ForgetStores, "kv" | "files" | "transcripts">,
  failed: ForgetStep[],
): Promise<{ legacyBackgrounds: number | null; legacyChats: number | null }> {
  const { kv, files, transcripts } = stores;
  const attempt = attempter(failed);
  // Keep the inventory on disk until native erasure confirms even the old flat files are gone.
  const chatFailures: ForgetStep[] = [];
  let legacyChats: number | null = null;
  await attempter(chatFailures)("chats", async () => {
    const result = await transcripts.erase(target.fingerprint, target.conversations);
    legacyChats = result.legacyKept;
    return result.erased;
  });
  await attempt("data", async () => {
    const inventory = new Set([hostKey(target.fingerprint, "catalog"), hostKey(target.fingerprint, "turns")]);
    const mine = (name: string) => isHostKey(name, target) && (!chatFailures.length || !inventory.has(name));
    const keys = (await kv.getAllKeys()).filter(mine);
    const results = await Promise.allSettled(keys.map((name) => kv.removeItem(name)));
    if (results.some((result) => result.status === "rejected")) return false;
    return !(await kv.getAllKeys()).some(mine);
  });
  let legacyBackgrounds: number | null = null;
  await attempt("backgrounds", async () => {
    const result = await files.erase(target.fingerprint);
    legacyBackgrounds = result.legacyKept;
    return result.erased;
  });
  failed.push(...chatFailures);
  return { legacyBackgrounds, legacyChats };
}

/**
 * Erases the phone's side for `target`, checks each step, and retires the journal only once everything for
 * this desktop is gone. The desktop is closed for writing and its running writes drained first. Safe to
 * repeat, and never touches a newer pairing.
 */
export async function eraseDesktopLocally(target: ForgetTarget, stores: ForgetStores): Promise<ForgetResult> {
  const { kv, identity, close } = stores;
  const failed: ForgetStep[] = [];
  const attempt = attempter(failed);

  // Even a matching older journal cannot authorize erasing a future-format enrollment.
  let raw: string | null;
  try {
    raw = await kv.getItem(PAIRING_KEY);
  } catch {
    // Keep the leave acknowledgement for retry without assuming the slot is safe to erase.
    failed.push("pairing");
    await attempt("journal", () => writeJournal(kv, target));
    return { left: target.left, erased: false, failed, olderKept: null };
  }
  let record: { fingerprint?: unknown; deviceId?: unknown; boxSlot?: unknown } | null = null;
  try {
    if (raw !== null) record = JSON.parse(raw);
  } catch {}
  checkSlot(record?.boxSlot);
  await attempt("data", () => close(target.fingerprint));
  // The pairing record, only if it is this enrollment's (same desktop AND same device id): another
  // desktop's, or a newer enrollment of the same desktop, stays. An unreadable record cannot be
  // attributed, so the step fails rather than guess.
  let newerPairing = false;
  let pairingKnown = false;
  await attempt("pairing", async () => {
    if (raw === null) return (pairingKnown = true);
    if (!record || typeof record.fingerprint !== "string" || typeof record.deviceId !== "string") return false;
    pairingKnown = true;
    if (record.fingerprint !== target.fingerprint || record.deviceId !== target.deviceId) {
      newerPairing = true;
      return true;
    }
    await kv.removeItem(PAIRING_KEY);
    return (await kv.getItem(PAIRING_KEY)) === null;
  });
  // The identity, only if it is provably this enrollment's: its certificate matches the journal and no
  // other enrollment's pairing record is in place (which would be using it). A different certificate is
  // kept; an identity whose certificate can't be read is not proof of ownership, so the step fails. A
  // deletion that throws, or an identity still readable afterwards, is not erased.
  await attempt("identity", async () => {
    const stored = await identity.read(target);
    if (stored === null) return true;
    // Whose pairing record is in place is unknown: the identity may be in use, so it is not touched.
    if (!pairingKnown) return false;
    const certificate = certificateOf(stored);
    if (certificate === null) return false;
    if (certificate !== target.identityCertificate || newerPairing) return true;
    await identity.remove(target);
    return (await identity.read(target)) === null;
  });
  const { legacyBackgrounds, legacyChats } = await eraseHostData(target, stores, failed);

  let olderKept: number | null = null;
  try {
    const keys = (await kv.getAllKeys()).filter(
      (name) => name.startsWith(LEGACY_BACKGROUND_PREFIX) || name.startsWith(LEGACY_REACTIONS_PREFIX),
    ).length;
    olderKept = legacyChats === null || legacyBackgrounds === null ? null : keys + legacyBackgrounds + legacyChats;
  } catch {}

  let erased = failed.length === 0;
  try {
    // A failed retirement must leave the desktop's confirmation available to retries.
    if (!erased || target.left) await writeJournal(kv, target);
    if (erased) {
      await kv.removeItem(FORGET_PENDING);
      if ((await kv.getItem(FORGET_PENDING)) !== null) throw new Error("journal not retired");
    }
  } catch {
    // A journal that could not be retired keeps the erase unfinished: the next run repeats it.
    // One that could not be updated still holds the earlier record of this same erase.
    failed.push("journal");
    erased = false;
  }
  return { left: target.left, erased, failed: [...new Set(failed)], olderKept };
}

const STEP_LABELS: Record<ForgetStep, string> = {
  pairing: "its pairing",
  identity: "this phone’s identity",
  data: "its saved data",
  backgrounds: "its project backgrounds",
  chats: "its saved chats",
  journal: "its erase record",
};

function list(items: string[]) {
  return items.length <= 1
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export const REVOKE =
  "The desktop didn’t confirm that it removed this phone, so revoke this phone in desktop Settings → Connections → Your phones.";
export const REVOKE_BOX =
  "The Box didn’t confirm removal. Revoke this phone manually on the Box or ask its owner to revoke it.";
export const UNREADABLE_JOURNAL =
  "This phone can’t read its record of an unfinished erase, so it can’t restore or pair a desktop yet. Try again.";

function olderNote(olderKept: number | null) {
  if (olderKept === null)
    return " This phone couldn’t check for older backgrounds, reactions or chats saved before they were kept per desktop.";
  if (olderKept === 0) return "";
  const one = olderKept === 1;
  return ` ${olderKept} older background, reaction or chat ${one ? "item was" : "items were"} saved before they were kept per desktop. ${one ? "It" : "They"} can’t be tied to one desktop, so this phone kept ${one ? "it" : "them"}, and no desktop shows ${one ? "it" : "them"}.`;
}

/** What the phone tells the user after Forget; null when there is nothing to add. */
export function forgetOutcomeMessage(
  result: ForgetResult,
  host: "desktop" | "box" = "desktop",
): { title: string; body: string; retry: boolean } | null {
  const older = olderNote(result.olderKept);
  const revoke = host === "box" ? REVOKE_BOX : REVOKE;
  const label = host === "box" ? "Box" : "desktop";
  if (!result.erased) {
    const what = list(result.failed.map((step) => STEP_LABELS[step]));
    return {
      title: "Erase not finished",
      body:
        `${result.left ? `The ${label} removed this phone, but this phone` : "This phone"} couldn’t erase ${what} yet. ` +
        "Ante tries again when it opens, and before pairing again." +
        (result.left ? "" : ` ${revoke}`) +
        older,
      retry: true,
    };
  }
  if (!result.left) return { title: "Phone erased", body: revoke + older, retry: false };
  return older ? { title: host === "box" ? "Box forgotten" : "Desktop forgotten", body: older.trim(), retry: false } : null;
}
