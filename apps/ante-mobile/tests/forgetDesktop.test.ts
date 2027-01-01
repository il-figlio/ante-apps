import versionOne from "../compatibility/protocol-v1.json";
import { anteConversationId } from "@/features/connection/anteIdentity";
import { beforeEach, describe, expect, it } from "vitest";

import {
  FORGET_PENDING,
  LEGACY_BACKGROUND_PREFIX,
  LEGACY_REACTIONS_PREFIX,
  PAIRING_KEY,
  backgroundKey,
  eraseDesktopLocally,
  forgetOutcomeMessage,
  hostKey,
  planForget,
  reactionsKey,
  readJournal,
  writeJournal,
  type BackgroundFiles,
  type ForgetStores,
  type ForgetTarget,
} from "@/features/connection/forgetDesktop";
import {
  anteSeenKey,
  previousAnteSeenKey,
  commandIdentityKey,
  defaultModelKey,
  isHostKey,
  lastPlaceKey,
} from "@/features/connection/hostKeys";
import { closeHost, hostWrite, leaseFor, resetHostLeasesForTests } from "@/features/connection/hostWrites";

// Synthetic desktops only: two fingerprints and device ids, no real identities, keys or data.
const A = "a".repeat(64);
const B = "b".repeat(64);
const DEVICE_A = "08e8f2d1-device-a";
const DEVICE_B = "device-b";
const CERT_A = "synthetic-cert-for-a";

function memoryKv(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const failRemove = new Set<string>();
  const failRead = new Set<string>();
  const kv = {
    data,
    failRemove,
    failRead,
    getAllKeys: async () => [...data.keys()],
    getItem: async (name: string) => {
      if (failRead.has(name)) throw new Error(`synthetic: cannot read ${name}`);
      return data.get(name) ?? null;
    },
    setItem: async (name: string, value: string) => void data.set(name, value),
    removeItem: async (name: string) => {
      if (failRemove.has(name)) throw new Error(`synthetic: cannot remove ${name}`);
      data.delete(name);
    },
  };
  return kv;
}

function memoryIdentity(certificate: string | null = CERT_A) {
  const store = {
    value: certificate ? JSON.stringify({ certificate, privateKey: "synthetic-key" }) : null,
    failure: null as null | "throw" | "stale",
    read: async () => store.value,
    remove: async () => {
      if (store.failure === "throw") throw new Error("synthetic: keychain unavailable");
      if (store.failure === "stale") return;
      store.value = null;
    },
  };
  return store;
}

/**
 * The native background-folder erase, as a synthetic file system: per-host folders, older top-level
 * files, and hosts whose folders can't be inspected (an access error: nothing removed, nothing counted).
 */
function memoryFiles() {
  const hosts = new Map<string, string[]>();
  const files: BackgroundFiles & {
    hosts: typeof hosts;
    legacy: number;
    inaccessible: Set<string>;
    unsupported: boolean;
  } = {
    hosts,
    legacy: 0,
    inaccessible: new Set(),
    unsupported: false,
    async erase(fingerprint) {
      if (files.unsupported) throw new Error("This build cannot verify that project backgrounds are erased");
      if (files.inaccessible.has(fingerprint)) return { erased: false, legacyKept: null };
      hosts.delete(fingerprint); // missing folders are simply absent
      return { erased: true, legacyKept: files.legacy };
    },
  };
  return files;
}

/** Native transcript snapshots: per-host folders plus flat files named from (pin, conversation). */
function memoryTranscripts() {
  const folders = new Set<string>();
  const flat = new Set<string>();
  const t = {
    folders,
    flat,
    failure: null as null | "throw" | "kept",
    calls: [] as { fingerprint: string; conversations: string[] }[],
    async erase(fingerprint: string, conversations: string[]) {
      t.calls.push({ fingerprint, conversations });
      if (t.failure === "throw") throw new Error("synthetic: this build cannot erase snapshots");
      if (t.failure !== "kept") folders.delete(fingerprint);
      for (const id of conversations) flat.delete(`${fingerprint}/${id}`);
      return { erased: !folders.has(fingerprint), legacyKept: flat.size };
    },
  };
  return t;
}

function fixture() {
  const catalogA = { projects: [{ id: "shared-id" }], antes: [{ id: "m1" }], sessions: [{ id: "s1" }] };
  const kv = memoryKv({
    [PAIRING_KEY]: JSON.stringify({ fingerprint: A, deviceId: DEVICE_A, name: "Synthetic A" }),
    [hostKey(A, "catalog")]: JSON.stringify(catalogA),
    [hostKey(A, "selection")]: JSON.stringify({ projectIds: ["shared-id"], anteIds: [] }),
    [hostKey(A, "turns")]: JSON.stringify(["cached-conv"]),
    [hostKey(A, "turns.cached-conv")]: JSON.stringify([{ id: "t1" }]),
    [backgroundKey(A, "shared-id")]: JSON.stringify({ image: "shared-id-1.jpg", opacity: 0.4 }),
    [reactionsKey(A, "s1")]: JSON.stringify({ r1: "👍" }),
    [lastPlaceKey(A)]: JSON.stringify({ kind: "project", id: "shared-id" }),
    [anteSeenKey(A)]: JSON.stringify({ m1: "x" }),
    [commandIdentityKey(A)]: JSON.stringify({ pending: {}, unknown: {} }),
    [defaultModelKey(DEVICE_A)]: JSON.stringify({ harness: null }),
    // Desktop B, with the same project and conversation ids, and a key whose own id contains A's device id.
    [hostKey(B, "catalog")]: JSON.stringify(catalogA),
    [backgroundKey(B, "shared-id")]: JSON.stringify({ image: "shared-id-2.jpg", opacity: 0.2 }),
    [reactionsKey(B, "s1")]: JSON.stringify({ r9: "🎉" }),
    [reactionsKey(B, `event-${DEVICE_A}`)]: "B only",
    [lastPlaceKey(B)]: JSON.stringify({ kind: "project", id: "shared-id" }),
    [defaultModelKey(DEVICE_B)]: JSON.stringify({ harness: null }),
    // Older, unscoped: ids that A (and B) both list. Ownership is unprovable, so they are kept.
    [`${LEGACY_BACKGROUND_PREFIX}shared-id`]: JSON.stringify({ image: "shared-id-0.jpg", opacity: 0.45 }),
    [`${LEGACY_REACTIONS_PREFIX}s1`]: "legacy",
    // General settings: never erased.
    "theme.name": "midnight",
    [`notifications.disabled`]: "[]",
  });
  const identity = memoryIdentity();
  const files = memoryFiles();
  files.hosts.set(A, ["shared-id-1.jpg"]);
  files.hosts.set(B, ["shared-id-2.jpg"]);
  files.legacy = 2;
  const transcripts = memoryTranscripts();
  transcripts.folders.add(A);
  transcripts.folders.add(B);
  // Older flat snapshots: two provably A's (A's pin with A's conversations), one of B's, one unknown.
  for (const name of [`${A}/s1`, `${A}/cached-conv`, `${B}/s1`, `${A}/not-listed`]) transcripts.flat.add(name);
  const stores: ForgetStores = { kv, identity, files, transcripts, close: closeHost };
  return { kv, identity, files, transcripts, stores };
}
type Fixture = ReturnType<typeof fixture>;

const keysOf = (f: Fixture, desktop: { fingerprint: string; deviceId?: string }) =>
  [...f.kv.data.keys()].filter((name) => isHostKey(name, desktop));

async function startForget(f: Fixture, left: boolean): Promise<ForgetTarget> {
  const target = { ...(await planForget(f.kv, { fingerprint: A, deviceId: DEVICE_A }, f.identity.value)), left };
  await writeJournal(f.kv, target);
  return target;
}
async function journalTarget(f: Fixture) {
  const journal = await readJournal(f.kv);
  if (journal.state !== "pending") throw new Error(`journal ${journal.state}`);
  return journal.target;
}

beforeEach(() => resetHostLeasesForTests());

describe("strict per-desktop scope", () => {
  it("matches a desktop's keys by structure, never by an id appearing inside another key", () => {
    const a = { fingerprint: A, deviceId: DEVICE_A };
    expect(isHostKey(hostKey(A, "catalog"), a)).toBe(true);
    expect(isHostKey(previousAnteSeenKey(A), a)).toBe(true);
    expect(isHostKey(previousAnteSeenKey(B), a)).toBe(false);
    expect(isHostKey(defaultModelKey(DEVICE_A), a)).toBe(true);
    expect(isHostKey(reactionsKey(B, `event-${DEVICE_A}`), a)).toBe(false);
    expect(isHostKey(`ante.mobile.${A}`, a)).toBe(false);
    expect(isHostKey(`note-${A}`, a)).toBe(false);
    expect(isHostKey(PAIRING_KEY, a)).toBe(false);
    expect(isHostKey(FORGET_PENDING, a)).toBe(false);
    expect(isHostKey(`${LEGACY_BACKGROUND_PREFIX}${A}`, a)).toBe(false);
  });
});

describe("forget: success", () => {
  it("includes previous conversation and read-state keys when forgetting a desktop", async () => {
    const f = fixture();
    f.kv.data.set(hostKey(A, "catalog"), JSON.stringify({ [versionOne.catalog]: [{ id: "previous" }] }));
    f.kv.data.set(previousAnteSeenKey(A), "{}");
    f.kv.data.set(previousAnteSeenKey(B), "{}");
    const target = await startForget(f, true);
    expect(target.conversations).toContain(anteConversationId("previous"));
    await eraseDesktopLocally(target, f.stores);
    expect(f.kv.data.has(previousAnteSeenKey(A))).toBe(false);
    expect(f.kv.data.has(previousAnteSeenKey(B))).toBe(true);
  });

  it("erases A's pairing, identity, scoped data, folders and provable snapshots; keeps B, general settings and unprovable older items", async () => {
    const f = fixture();
    const target = await startForget(f, true);
    expect(target.identityCertificate).toBe(CERT_A);
    expect(target.conversations.sort()).toEqual(["cached-conv", anteConversationId("m1"), "s1"]);

    const result = await eraseDesktopLocally(target, f.stores);

    // Older: 2 kv keys + 2 background files + 2 flat snapshots (B's and A's unlisted one).
    expect(result).toEqual({ left: true, erased: true, failed: [], olderKept: 6 });
    expect(f.kv.data.has(PAIRING_KEY)).toBe(false);
    expect(f.identity.value).toBeNull();
    expect(keysOf(f, { fingerprint: A, deviceId: DEVICE_A })).toEqual([]);
    expect(f.files.hosts.has(A)).toBe(false);
    expect(f.transcripts.folders.has(A)).toBe(false);
    expect(f.transcripts.calls).toEqual([{ fingerprint: A, conversations: target.conversations }]);
    expect([...f.transcripts.flat].sort()).toEqual([`${A}/not-listed`, `${B}/s1`].sort());
    expect(f.kv.data.has(FORGET_PENDING)).toBe(false);
    // Quarantined older items stay, even though A listed the same ids.
    expect(f.kv.data.has(`${LEGACY_BACKGROUND_PREFIX}shared-id`)).toBe(true);
    expect(f.kv.data.has(`${LEGACY_REACTIONS_PREFIX}s1`)).toBe(true);
    // Desktop B, including the key containing A's device id, and general settings survive.
    expect(keysOf(f, { fingerprint: B, deviceId: DEVICE_B })).toHaveLength(6);
    expect(f.kv.data.get(reactionsKey(B, `event-${DEVICE_A}`))).toBe("B only");
    expect(f.files.hosts.has(B)).toBe(true);
    expect(f.transcripts.folders.has(B)).toBe(true);
    expect(f.kv.data.get("theme.name")).toBe("midnight");
    expect(f.kv.data.has("notifications.disabled")).toBe(true);
  });

  it("reports kept older items truthfully, and an uncounted total as unknown, not zero", () => {
    expect(forgetOutcomeMessage({ left: true, erased: true, failed: [], olderKept: 0 })).toBeNull();
    expect(forgetOutcomeMessage({ left: true, erased: true, failed: [], olderKept: 6 })?.body).toMatch(
      /^6 older background, reaction or chat items were saved before they were kept per desktop\. They can’t be tied to one desktop, so this phone kept them, and no desktop shows them\.$/,
    );
    expect(forgetOutcomeMessage({ left: true, erased: true, failed: [], olderKept: null })?.body).toMatch(
      /couldn’t check for older backgrounds, reactions or chats/,
    );
  });

  it("counts older items as unknown when the native count is unavailable", async () => {
    const f = fixture();
    f.transcripts.failure = "throw";
    const result = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(result.olderKept).toBeNull();
  });
});

describe("forget: offline (unconfirmed) leave", () => {
  it("still erases locally, and says the desktop did not confirm", async () => {
    const f = fixture();
    const result = await eraseDesktopLocally(await startForget(f, false), f.stores);
    expect(result).toMatchObject({ left: false, erased: true });
    const message = forgetOutcomeMessage(result);
    expect(message?.title).toBe("Phone erased");
    expect(message?.body).toMatch(/didn’t confirm that it removed this phone, so revoke/);
  });
});

describe("forget: local failure and retry", () => {
  it("an identity that cannot be deleted, or is still readable, keeps the erase unfinished until a retry", async () => {
    for (const failure of ["throw", "stale"] as const) {
      resetHostLeasesForTests();
      const f = fixture();
      f.identity.failure = failure;
      const first = await eraseDesktopLocally(await startForget(f, true), f.stores);
      expect(first).toMatchObject({ erased: false, failed: ["identity"] });
      expect(forgetOutcomeMessage(first)?.body).toMatch(/^The desktop removed this phone, but this phone couldn’t erase this phone’s identity yet\./);
      f.identity.failure = null;
      const retry = await eraseDesktopLocally(await journalTarget(f), f.stores);
      expect(retry).toMatchObject({ erased: true, failed: [] });
      expect(f.identity.value).toBeNull();
      expect(f.kv.data.has(FORGET_PENDING)).toBe(false);
    }
  });

  it("reports data, folder and snapshot failures, then finishes on retry without touching B", async () => {
    const f = fixture();
    f.kv.failRemove.add(hostKey(A, "turns.cached-conv"));
    f.files.inaccessible.add(A);
    f.transcripts.failure = "kept";
    const first = await eraseDesktopLocally(await startForget(f, false), f.stores);
    expect(first).toMatchObject({ left: false, erased: false, failed: ["data", "backgrounds", "chats"] });
    expect(forgetOutcomeMessage(first)?.body).toMatch(
      /^This phone couldn’t erase its saved data, its project backgrounds and its saved chats yet\..*revoke/,
    );
    f.kv.failRemove.clear();
    f.files.inaccessible.clear();
    f.transcripts.failure = null;
    const retry = await eraseDesktopLocally(await journalTarget(f), f.stores);
    expect(retry).toMatchObject({ erased: true, failed: [] });
    expect(keysOf(f, { fingerprint: B, deviceId: DEVICE_B })).toHaveLength(6);
    expect(f.transcripts.folders.has(B)).toBe(true);
  });

  it("native state that can't be read (erased:false, inventory unknown) keeps the journal and reports unknown", async () => {
    const f = fixture();
    f.stores.transcripts = { erase: async () => ({ erased: false, legacyKept: null }) };
    const result = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(result).toMatchObject({ erased: false, failed: ["chats"], olderKept: null });
    expect((await readJournal(f.kv)).state).toBe("pending");
    expect(forgetOutcomeMessage(result)?.body).toMatch(/its saved chats.*couldn’t check for older/);
  });

  it("an erased native cache whose inventory is unknown still reports older items as unknown, never zero", async () => {
    const f = fixture();
    f.stores.transcripts = { erase: async () => ({ erased: true, legacyKept: null }) };
    const result = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(result).toMatchObject({ erased: true, olderKept: null });
  });

  it("project backgrounds: folders already missing pass; erase removes A's and keeps B's", async () => {
    const missing = fixture();
    missing.files.hosts.delete(A);
    expect(await eraseDesktopLocally(await startForget(missing, true), missing.stores)).toMatchObject({ erased: true, failed: [] });
    expect(missing.files.hosts.has(B)).toBe(true);
    resetHostLeasesForTests();
    const present = fixture();
    expect(await eraseDesktopLocally(await startForget(present, true), present.stores)).toMatchObject({ erased: true, failed: [] });
    expect(present.files.hosts.has(A)).toBe(false);
    expect(present.files.hosts.get(B)).toEqual(["shared-id-2.jpg"]);
  });

  it("project backgrounds that can't be inspected: not erased, journal kept, retry after access returns", async () => {
    const f = fixture();
    f.files.inaccessible.add(A);
    const first = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(first).toMatchObject({ left: true, erased: false, failed: ["backgrounds"], olderKept: null });
    expect(f.files.hosts.has(A)).toBe(true);
    expect((await readJournal(f.kv)).state).toBe("pending");
    const message = forgetOutcomeMessage(first);
    expect(message).toMatchObject({ title: "Erase not finished", retry: true });
    expect(message?.body).toMatch(/couldn’t erase its project backgrounds yet\..*couldn’t check for older/);
    f.files.inaccessible.clear();
    const retry = await eraseDesktopLocally(await journalTarget(f), f.stores);
    expect(retry).toMatchObject({ erased: true, failed: [] });
    expect(f.files.hosts.has(A)).toBe(false);
    expect(f.files.hosts.has(B)).toBe(true);
    expect(f.kv.data.get("theme.name")).toBe("midnight");
    expect((await readJournal(f.kv)).state).toBe("none");
  });

  it("a build that cannot check project backgrounds does not claim erasure", async () => {
    const f = fixture();
    f.files.unsupported = true;
    const result = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(result).toMatchObject({ erased: false, failed: ["backgrounds"], olderKept: null });
  });

  it("a build that cannot erase native snapshots does not claim erasure", async () => {
    const f = fixture();
    f.transcripts.failure = "throw";
    const result = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(result).toMatchObject({ erased: false, failed: ["chats"] });
    expect(forgetOutcomeMessage(result)?.body).toMatch(/its saved chats/);
  });

  it("a journal that cannot be retired keeps the erase unfinished", async () => {
    const f = fixture();
    f.kv.failRemove.add(FORGET_PENDING);
    const result = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(result).toMatchObject({ erased: false, failed: ["journal"] });
    expect(f.kv.data.has(FORGET_PENDING)).toBe(true);
    expect(forgetOutcomeMessage(result)?.title).toBe("Erase not finished");
  });
});

describe("journal", () => {
  it("distinguishes none, pending and unreadable or malformed", async () => {
    const f = fixture();
    expect(await readJournal(f.kv)).toEqual({ state: "none" });
    const target = await startForget(f, true);
    expect(await readJournal(f.kv)).toEqual({ state: "pending", target });
    f.kv.failRead.add(FORGET_PENDING);
    expect(await readJournal(f.kv)).toEqual({ state: "unreadable" });
    f.kv.failRead.clear();
    for (const bad of ["{not json", "null", JSON.stringify({ fingerprint: "short", left: true, conversations: [] }), JSON.stringify({ fingerprint: A, left: "yes", conversations: [] }), JSON.stringify({ fingerprint: A, left: true })]) {
      f.kv.data.set(FORGET_PENDING, bad);
      expect(await readJournal(f.kv)).toEqual({ state: "unreadable" });
    }
  });

  it("a stale journal never deletes a newer pairing's record or identity", async () => {
    const f = fixture();
    const target = await startForget(f, true);
    // Another enrollment happened meanwhile (B, new identity), and B's state exists.
    f.kv.data.set(PAIRING_KEY, JSON.stringify({ fingerprint: B, deviceId: DEVICE_B }));
    f.identity.value = JSON.stringify({ certificate: "synthetic-cert-for-b", privateKey: "k" });
    const result = await eraseDesktopLocally(target, f.stores);
    expect(result.erased).toBe(true);
    expect(JSON.parse(f.kv.data.get(PAIRING_KEY)!).fingerprint).toBe(B);
    expect(f.identity.value).toContain("synthetic-cert-for-b");
  });

  it("an unreadable pairing record is not assumed to be someone else's, and protects the identity it may use", async () => {
    const f = fixture();
    f.kv.data.set(PAIRING_KEY, "{corrupt");
    const result = await eraseDesktopLocally(await startForget(f, true), f.stores);
    expect(result).toMatchObject({ erased: false, failed: ["pairing", "identity"] });
    expect(f.identity.value).toContain(CERT_A);
  });

  it("a journal without the enrollment binding (device id or identity certificate) is unreadable; planning refuses to write one", async () => {
    const f = fixture();
    const target = await startForget(f, true);
    for (const missing of ["deviceId", "identityCertificate"] as const) {
      const unbound: Record<string, unknown> = { ...target };
      delete unbound[missing];
      f.kv.data.set(FORGET_PENDING, JSON.stringify(unbound));
      expect(await readJournal(f.kv)).toEqual({ state: "unreadable" });
      f.kv.data.set(FORGET_PENDING, JSON.stringify({ ...target, [missing]: "" }));
      expect(await readJournal(f.kv)).toEqual({ state: "unreadable" });
    }
    await expect(planForget(f.kv, { fingerprint: A }, f.identity.value)).rejects.toThrow(/cannot be identified/);
    await expect(planForget(f.kv, { fingerprint: A, deviceId: DEVICE_A }, "not json")).rejects.toThrow(/cannot be identified/);
    await expect(writeJournal(f.kv, { ...target, identityCertificate: "" })).rejects.toThrow();
  });

  // Seeded stale-journal recovery states: normal serialized enrollment is blocked while a journal exists,
  // so these are not observed flows; they prove what a stale journal is allowed to delete.
  it("seeded: same desktop re-enrolled with a new device id and new identity — both survive a stale journal", async () => {
    const f = fixture();
    const target = await startForget(f, true);
    f.kv.data.set(PAIRING_KEY, JSON.stringify({ fingerprint: A, deviceId: "newer-enrollment-of-a" }));
    f.identity.value = JSON.stringify({ certificate: "synthetic-cert-newer", privateKey: "k" });
    const result = await eraseDesktopLocally(target, f.stores);
    expect(result.erased).toBe(true);
    expect(JSON.parse(f.kv.data.get(PAIRING_KEY)!).deviceId).toBe("newer-enrollment-of-a");
    expect(f.identity.value).toContain("synthetic-cert-newer");
  });

  it("seeded: a newer enrollment reusing the same identity certificate keeps that identity", async () => {
    const f = fixture();
    const target = await startForget(f, true);
    f.kv.data.set(PAIRING_KEY, JSON.stringify({ fingerprint: A, deviceId: "newer-enrollment-of-a" }));
    const result = await eraseDesktopLocally(target, f.stores);
    expect(result.erased).toBe(true);
    expect(f.kv.data.has(PAIRING_KEY)).toBe(true);
    expect(f.identity.value).toContain(CERT_A);
  });

  it("an identity whose certificate can't be read is not deleted and the erase stays unfinished", async () => {
    const f = fixture();
    const target = await startForget(f, true);
    f.identity.value = "{unreadable";
    const result = await eraseDesktopLocally(target, f.stores);
    expect(result).toMatchObject({ erased: false, failed: ["identity"] });
    expect(f.identity.value).toBe("{unreadable");
    expect((await readJournal(f.kv)).state).toBe("pending");
  });
});

describe("late writes across Forget", () => {
  it("waits for a write already running, refuses later ones, and leaves nothing recreated; B keeps working", async () => {
    const f = fixture();
    const leaseA = leaseFor(A);
    const leaseB = leaseFor(B);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // A cache write for A that started before Forget and is held across it.
    const running = hostWrite(leaseA, async () => {
      await held;
      await f.kv.setItem(hostKey(A, "turns.late"), "CANARY-A");
    });
    expect(running).not.toBeNull();

    let finished = false;
    const erasing = eraseDesktopLocally(await startForget(f, true), f.stores).then((result) => {
      finished = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished).toBe(false); // waiting for the running write
    // Started after the close: refused, nothing runs.
    expect(hostWrite(leaseA, () => f.kv.setItem(hostKey(A, "turns.after"), "CANARY-A2"))).toBeNull();
    expect(hostWrite(leaseFor(A), () => undefined)).toBeNull();
    // B keeps writing meanwhile.
    await hostWrite(leaseB, () => f.kv.setItem(hostKey(B, "turns.live"), "B-live"));

    release();
    const result = await erasing;
    expect(result).toMatchObject({ erased: true, failed: [] });
    expect(keysOf(f, { fingerprint: A, deviceId: DEVICE_A })).toEqual([]);
    expect(f.kv.data.get(hostKey(B, "turns.live"))).toBe("B-live");
    // And the old lease stays dead afterwards.
    expect(hostWrite(leaseA, () => f.kv.setItem(hostKey(A, "turns.later"), "x"))).toBeNull();
  });

  it("with a failing step, a held write still cannot recreate state, and the retry completes", async () => {
    const f = fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    void hostWrite(leaseFor(A), async () => {
      await held;
      await f.kv.setItem(reactionsKey(A, "s1"), "late");
    });
    f.identity.failure = "throw";
    const erasing = eraseDesktopLocally(await startForget(f, true), f.stores);
    release();
    const first = await erasing;
    expect(first).toMatchObject({ erased: false, failed: ["identity"] });
    expect(keysOf(f, { fingerprint: A, deviceId: DEVICE_A })).toEqual([]);
    f.identity.failure = null;
    expect((await eraseDesktopLocally(await journalTarget(f), f.stores)).erased).toBe(true);
    expect(keysOf(f, { fingerprint: A, deviceId: DEVICE_A })).toEqual([]);
  });
});
