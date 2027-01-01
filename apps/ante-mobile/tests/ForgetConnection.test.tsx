import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Synthetic desktops, identities and links only. Nothing here talks to a device, keychain or network.
const A = "a".repeat(64);
const B = "b".repeat(64);

const mocks = vi.hoisted(() => {
  const kv = new Map<string, string>();
  return {
    kv,
    failSet: new Set<string>(),
    failRead: new Set<string>(),
    failRemove: new Set<string>(),
    /** setItem of this key waits for `release`. */
    holdSet: null as null | { key: string; entered: () => void; until: Promise<void> },
    secure: new Map<string, string>(),
    events: [] as string[],
    silentDelete: "",
    clearCopies: vi.fn(),
    flat: new Set<string>(),
    failChats: false,
    deleteFails: { value: false },
    leaveFails: { value: false },
    /** workspace.list waits for this, when set. */
    listGate: null as null | Promise<void>,
    exchangeFingerprint: { value: "" },
    snapshots: { erased: [] as string[], opened: [] as string[] },
    nativeCall: vi.fn(),
    request: vi.fn(),
    listBoxAccounts: vi.fn(),
    appState: new Set<(state: string) => void>(),
  };
});

vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("react-native", () => ({
  Alert: { alert: () => {} },
  Linking: { openURL: async () => {} },
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AppState: {
    currentState: "active",
    addEventListener: (_: string, listener: (state: string) => void) => {
      mocks.appState.add(listener);
      return { remove: () => mocks.appState.delete(listener) };
    },
  },
  Platform: { OS: "ios" },
  ActivityIndicator: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  StyleSheet: { hairlineWidth: 1 },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Modal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) =>
    <button onClick={onPress}>{children}</button>,
}));
vi.mock("expo-router", () => ({ router: {} }));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), useColors: () => ({}) }));
vi.mock("@/features/connection/AppLock", () => ({ useAppBlocked: () => false }));
vi.mock("@/features/connection/modalSettle", () => ({ useSettledAfter: (blocked: boolean) => !blocked }));
vi.mock("@/features/connection/ConnectScreen", () => ({ ConnectScreen: () => null }));
vi.mock("@/features/connection/WorkspacePicker", () => ({ WorkspacePicker: () => <div>Pick workspace</div> }));
vi.mock("@/features/settings/BoxAccounts", () => ({ listBoxAccounts: mocks.listBoxAccounts }));
vi.mock("@/features/sessions/attachmentCopies", () => ({ clearAttachmentCopies: mocks.clearCopies }));
vi.mock("expo-constants", () => ({ default: { deviceName: "Synthetic iPhone" } }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItem: async (name: string) => {
      if (mocks.failRead.has(name)) throw new Error("synthetic: unreadable");
      return mocks.kv.get(name) ?? null;
    },
    setItem: async (name: string, value: string) => {
      if (mocks.failSet.has(name)) throw new Error("synthetic: storage full");
      const hold = mocks.holdSet;
      if (hold && hold.key === name) {
        mocks.holdSet = null;
        hold.entered();
        await hold.until;
      }
      mocks.events.push(`set:${name}`);
      mocks.kv.set(name, value);
    },
    removeItem: async (name: string) => {
      if (mocks.failRemove.has(name)) throw new Error("synthetic: locked");
      mocks.kv.delete(name);
    },
    getAllKeys: async () => [...mocks.kv.keys()],
  },
}));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: "synthetic-accessibility",
  getItemAsync: async (name: string) => mocks.secure.get(name) ?? null,
  setItemAsync: async (name: string, value: string) => void mocks.secure.set(name, value),
  deleteItemAsync: async (name: string) => {
    if (mocks.deleteFails.value) throw new Error("synthetic: keychain unavailable");
    if (name !== mocks.silentDelete) mocks.secure.delete(name);
  },
}));
vi.mock("@/features/connection/nativeLink", () => ({
  nativeCall: mocks.nativeCall,
  request: mocks.request,
  parseInvitation: () => ({
    fingerprint: mocks.exchangeFingerprint.value,
    addresses: [{ host: "192.0.2.10", port: 38416 }],
    identity: { certificate: "join-cert", privateKey: "join-key" },
  }),
  transcriptSnapshots: {
    open: async (pin: string) => void mocks.snapshots.opened.push(pin),
    erase: async (pin: string, ids: string[]) => {
      if (mocks.failChats) throw new Error("locked");
      for (const id of ids) mocks.flat.delete(id);
      mocks.snapshots.erased.push(pin);
      return { erased: true, legacyKept: 0 };
    },
  },
}));
vi.mock("@/features/connection/compat", () => ({ clientInfo: () => ({}) }));
vi.mock("@/features/connection/refreshLoop", () => ({ startRefreshLoop: () => () => {} }));
const hostFiles = vi.hoisted(() => new Set<string>());
vi.mock("@/features/background/files", () => ({
  backgroundFiles: {
    erase: async (fingerprint: string) => {
      hostFiles.delete(fingerprint);
      return { erased: true, legacyKept: 0 };
    },
  },
}));

import { consentRecord } from "@/features/connection/aiConsent";
import { ConnectionProvider, useConnection } from "@/features/connection/ConnectionProvider";
import { PairingConfirm } from "@/features/connection/PairingConfirm";
import { WorkspaceGate } from "@/features/workspace/WorkspaceGate";
import { pollGitAction } from "@/features/connection/gitPoll";
import { commitMessage, keepCommitMessage } from "@/features/changes/commitMessages";
import { FORGET_PENDING, forgetOutcomeMessage, PAIRING_KEY } from "@/features/connection/forgetDesktop";
import { backgroundKey, hostKey, isHostKey, reactionsKey } from "@/features/connection/hostKeys";
import { leaseFor, onSaveBeforeClose, resetHostLeasesForTests } from "@/features/connection/hostWrites";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let connection: ReturnType<typeof useConnection>;
function Probe() {
  connection = useConnection();
  return null;
}
let root: ReturnType<typeof createRoot>;
const OLD_IDENTITY = JSON.stringify({ certificate: "old-phone-cert", privateKey: "old-phone-key" });
const LINK = "ante-mobile://pair?i=synthetic";

function seed() {
  mocks.kv.set("ante.mobile.pairing", JSON.stringify({ name: "Synthetic A", fingerprint: A, deviceId: "dev-a", addresses: [] }));
  mocks.kv.set(hostKey(A, "aiConsent"), consentRecord("dev-a", true));
  mocks.kv.set(hostKey(A, "selection"), JSON.stringify({ projectIds: ["p"], anteIds: [] }));
  mocks.kv.set(backgroundKey(A, "p"), JSON.stringify({ image: "p-1.jpg", opacity: 0.4 }));
  mocks.kv.set(reactionsKey(A, "s1"), JSON.stringify({ r: "👍" }));
  mocks.kv.set(backgroundKey(B, "p"), JSON.stringify({ image: "p-2.jpg", opacity: 0.2 }));
  mocks.kv.set(reactionsKey(B, "s1"), JSON.stringify({ r: "🎉" }));
  mocks.secure.set("ante.mobile.identity", OLD_IDENTITY);
  hostFiles.add(A);
  hostFiles.add(B);
}
const aKeys = () => [...mocks.kv.keys()].filter((name) => isHostKey(name, { fingerprint: A, deviceId: "dev-a" }));
const bKeys = () => [...mocks.kv.keys()].filter((name) => isHostKey(name, { fingerprint: B }));
const journal = (extra: object = {}) =>
  JSON.stringify({ fingerprint: A, deviceId: "dev-a", identityCertificate: "old-phone-cert", left: false, conversations: [], ...extra });

let container: HTMLDivElement;
async function mount(showScreens = false) {
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ConnectionProvider>
        <Probe />
        {showScreens && <>
          <WorkspaceGate>Open workspace</WorkspaceGate>
          <PairingConfirm />
        </>}
      </ConnectionProvider>,
    );
  });
  await act(async () => {});
}
async function restart(showScreens = false) {
  act(() => root.unmount());
  resetHostLeasesForTests();
  await mount(showScreens);
}
async function run<T>(work: () => Promise<T>): Promise<T> {
  let value!: T;
  await act(async () => {
    value = await work();
  });
  return value;
}

beforeEach(() => {
  resetHostLeasesForTests();
  for (const set of [mocks.failSet, mocks.failRead, mocks.failRemove]) set.clear();
  mocks.kv.clear();
  mocks.secure.clear();
  mocks.events.length = 0;
  mocks.holdSet = null;
  mocks.listGate = null;
  mocks.silentDelete = "";
  mocks.failChats = false;
  mocks.flat.clear();
  mocks.deleteFails.value = false;
  mocks.leaveFails.value = false;
  mocks.clearCopies.mockReset();
  mocks.exchangeFingerprint.value = B;
  mocks.snapshots.erased.length = 0;
  mocks.snapshots.opened.length = 0;
  hostFiles.clear();
  mocks.listBoxAccounts.mockReset().mockResolvedValue({ accounts: ["synthetic"], selected: null });
  mocks.request.mockReset().mockImplementation(async (pairing: { desktop: { fingerprint: string } }, method: string) => {
    mocks.events.push(`request:${method}`);
    if (method === "device.leave" && mocks.leaveFails.value) throw new Error("synthetic: unreachable");
    if (method === "workspace.list") {
      if (mocks.listGate) await mocks.listGate;
      return {
        projects: [{ id: `project-of-${pairing.desktop.fingerprint.slice(0, 1)}` }],
        capabilities: ["boxAuth"],
        antes: [],
        sessions: [],
        addresses: [{ host: "198.51.100.7", port: 38416 }],
      };
    }
    return {};
  });
  mocks.nativeCall.mockReset().mockImplementation(async ({ operation }: { operation: string }) => {
    mocks.events.push(`native:${operation}`);
    if (operation === "identity") return { certificate: "new-phone-cert", privateKey: "new-phone-key" };
    if (operation === "exchange")
      return { name: "Synthetic", fingerprint: mocks.exchangeFingerprint.value, deviceId: "dev-new", addresses: [] };
    return "synthetic";
  });
});
afterEach(() => act(() => root.unmount()));

it("restores a build 290 pairing with its original phone identity", async () => {
  seed();
  await mount();
  expect(connection.pairing).toMatchObject({
    desktop: { fingerprint: A, deviceId: "dev-a" },
    identity: JSON.parse(OLD_IDENTITY),
  });
  expect(mocks.events).not.toContain("native:exchange");
});

it.each([
  ["unparseable", "{not json"],
  ["incomplete", JSON.stringify({ certificate: "old-phone-cert" })],
])("an %s saved phone key forgets the pairing at launch, and pairing again replaces the key", async (_, raw) => {
  seed();
  mocks.secure.set("ante.mobile.identity", raw);
  await mount();
  expect(connection.pairing).toBeNull();
  expect(connection.error).toMatch(/couldn’t read its saved connection/);
  expect(mocks.kv.has("ante.mobile.pairing")).toBe(false);
  // That desktop's data went with the row; another desktop's stays.
  expect(connection.error).toMatch(/erased that desktop’s data/);
  expect(aKeys()).toEqual([]);
  expect(bKeys()).toHaveLength(2);
  expect(hostFiles.has(A)).toBe(false);
  expect(hostFiles.has(B)).toBe(true);
  mocks.exchangeFingerprint.value = A;
  await run(() => connection.pair(LINK));
  expect(connection.pairing).toMatchObject({ desktop: { fingerprint: A }, identity: { certificate: "new-phone-cert" } });
  expect(JSON.parse(mocks.secure.get("ante.mobile.identity")!).certificate).toBe("new-phone-cert");
});

it("pairing again replaces a phone key that became unreadable after launch", async () => {
  seed();
  await mount();
  mocks.secure.set("ante.mobile.identity", "{not json");
  mocks.exchangeFingerprint.value = A;
  await run(() => connection.pair(LINK));
  expect(connection.error).toBeNull();
  expect(connection.pairing?.identity.certificate).toBe("new-phone-cert");
  await restart();
  expect(connection.pairing).toMatchObject({ desktop: { fingerprint: A, deviceId: "dev-new" }, identity: { certificate: "new-phone-cert" } });
});

it("an unreadable saved selection or workspace doesn't block restoring or pairing the same desktop again", async () => {
  seed();
  mocks.kv.set(hostKey(A, "selection"), "{not json");
  mocks.kv.set(hostKey(A, "catalog"), "{not json");
  await mount();
  expect(connection.error).toBeNull();
  expect(connection.pairing?.desktop.fingerprint).toBe(A);
  expect(connection.selection).toBeNull();
  expect(connection.catalog.projects).toEqual([]);
  mocks.exchangeFingerprint.value = A;
  await run(() => connection.pair(LINK));
  expect(connection.error).toBeNull();
  expect(connection.pairing?.desktop.deviceId).toBe("dev-new");
  expect(connection.selection).toBeNull();
});

it("starts unpaired with empty app storage", async () => {
  await mount();
  expect(connection.pairing).toBeNull();
  expect(mocks.request).not.toHaveBeenCalled();
});

it.each([A, B])("stops a pending Git poll when the pairing changes to %s", async fingerprint => {
  seed();
  await mount();
  const { command } = connection;
  mocks.exchangeFingerprint.value = fingerprint;
  mocks.request.mockResolvedValueOnce({ pending: true });
  await expect(pollGitAction(
    () => command<{ pending?: boolean }>("project.gitAction", { action: "commit", projectId: "p" }, "old-id"),
    { sleep: async () => {
      await run(() => connection.disconnect());
      await run(() => connection.pair(LINK));
    } },
  )).rejects.toThrow(/pairing changed/i);
  expect(mocks.request.mock.calls.filter(([, method]) => method === "project.gitAction")).toHaveLength(1);
  await connection.command("project.git");
  expect(mocks.request).toHaveBeenLastCalledWith(connection.pairing, "project.git", {}, undefined);
});

// Final review 20, F6.
it("does not disconnect while something would be lost, and does once it is saved", async () => {
  seed();
  await mount();
  const pairing = connection.pairing;
  let saved = false;
  onSaveBeforeClose((host) => host !== A || saved);
  await expect(connection.disconnect()).rejects.toThrow(/draft could not be saved/);
  expect(connection.pairing).toBe(pairing);
  expect(leaseFor(A)).not.toBeNull();
  expect(mocks.request).not.toHaveBeenCalledWith(expect.anything(), "device.leave");
  saved = true;
  await run(() => connection.disconnect());
  expect(connection.pairing).toBeNull();
});

it("a late leave can only identify the disconnected phone, not its replacement", async () => {
  seed();
  await mount();
  mocks.exchangeFingerprint.value = A;
  let finish!: () => void;
  mocks.request.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await run(() => connection.disconnect());
  await run(() => connection.pair(LINK));
  finish();
  expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ identity: JSON.parse(OLD_IDENTITY) }), "device.leave");
  expect(connection.pairing?.identity.certificate).toBe("new-phone-cert");
  expect(connection.selection?.projectIds).toEqual(["p"]);
});

it("stays connected when the desktop answers but this phone can't save its workspace, and saves it next time", async () => {
  seed();
  await mount();
  mocks.failSet.add(`ante.mobile.${A}.catalog`);
  mocks.failSet.add("ante.mobile.pairing");
  await run(() => connection.refresh());
  expect(connection.connected).toBe(true);
  expect(connection.offlineSince).toBeNull();
  expect(connection.error).toBe("Ante couldn’t save the workspace on this phone. It will try again.");
  expect(mocks.kv.has(`ante.mobile.${A}.catalog`)).toBe(false);
  expect(connection.catalog.capabilities).toEqual(["boxAuth"]);
  mocks.failSet.clear();
  await run(() => connection.refresh());
  expect(connection.error).toBeNull();
  expect(JSON.parse(mocks.kv.get(`ante.mobile.${A}.catalog`)!).projects).toEqual([{ id: "project-of-a" }]);
});

// Finding 5: a pick the desktop made is retired by the first list asked for after it, changed or not.
it("tells each workspace list as it is shown, numbered by when it was asked for, also when it did not change", async () => {
  seed();
  await mount();
  const { listsAsked, onListed } = await import("@/features/connection/listings");
  const heard: [number, readonly string[]][] = [];
  const stop = onListed((list, conversations) => void heard.push([list, conversations]));
  let finish!: () => void;
  const answered = new Promise<void>((resolve) => (finish = resolve));
  mocks.request.mockImplementation(async (_: unknown, method: string) => {
    if (method === "workspace.list") await answered;
    return method === "workspace.list" ? { projects: [], antes: [], sessions: [{ id: "s1", projectId: "p", title: "S" }] } : {};
  });
  const polling = run(() => connection.refresh());
  const asked = listsAsked();
  finish();
  await polling;
  await run(() => connection.refresh());
  stop();
  // With the sessions it lists: a pick for one it doesn't list stays.
  expect(heard).toEqual([[asked, ["s1"]], [asked + 1, ["s1"]]]);
});

it("a workspace that couldn't be saved is replaced when the desktop goes back to the saved one", async () => {
  seed();
  await mount();
  const catalogKey = `ante.mobile.${A}.catalog`;
  const workspace = (id: string) => [{ id, name: id, path: `/synthetic/${id}` }];
  const answer = (project: string) =>
    mocks.request.mockImplementation(async (_: unknown, method: string) =>
      method === "workspace.list" ? { projects: workspace(project), antes: [], sessions: [] } : {});
  answer("project-A");
  await run(() => connection.refresh());
  expect(connection.catalog.projects).toEqual(workspace("project-A"));
  answer("project-B");
  mocks.failSet.add(catalogKey);
  await run(() => connection.refresh());
  expect(connection.catalog.projects).toEqual(workspace("project-B"));
  expect(connection.error).toBe("Ante couldn’t save the workspace on this phone. It will try again.");
  mocks.failSet.clear();
  answer("project-A");
  for (let poll = 0; poll < 2; poll++) {
    await run(() => connection.refresh());
    expect(connection.catalog.projects).toEqual(workspace("project-A"));
    expect(JSON.parse(mocks.kv.get(catalogKey)!).projects).toEqual(workspace("project-A"));
    expect(connection.error).toBeNull();
    expect(connection.connected).toBe(true);
    expect(connection.offlineSince).toBeNull();
  }
});

describe("ConnectionProvider forget", () => {
  it("deletes the copies of attached files at launch and with Forget, not while connected", async () => {
    seed();
    await mount();
    expect(mocks.clearCopies).toHaveBeenCalledTimes(1);
    await run(() => connection.refresh());
    expect(mocks.clearCopies).toHaveBeenCalledTimes(1);
    await run(() => connection.forget());
    expect(mocks.clearCopies).toHaveBeenCalledTimes(2);
  });
  it("records the erase before leaving, erases A's side (native snapshots included), keeps B's", async () => {
    seed();
    await mount();
    expect(mocks.snapshots.opened).toEqual([A]);
    for (const desktop of [A, B]) keepCommitMessage(`${desktop}\nproject\n`, "Not committed yet");
    const result = await run(() => connection.forget());
    expect([A, B].map((desktop) => commitMessage(`${desktop}\nproject\n`))).toEqual(["", "Not committed yet"]);
    expect(result).toEqual({ left: true, erased: true, failed: [], olderKept: 0 });
    expect(mocks.events.indexOf(`set:${FORGET_PENDING}`)).toBeLessThan(mocks.events.indexOf("request:device.leave"));
    expect(mocks.snapshots.erased).toEqual([A]);
    expect(connection.pairing).toBeNull();
    expect(mocks.secure.has("ante.mobile.identity")).toBe(false);
    expect(aKeys()).toEqual([]);
    expect(mocks.kv.has(FORGET_PENDING)).toBe(false);
    expect(bKeys()).toHaveLength(2);
    expect(hostFiles.has(B)).toBe(true);
  });

  it("keeps a confirmed leave when journal removal fails after local erasure", async () => {
    seed();
    await mount();
    mocks.failRemove.add(FORGET_PENDING);
    const result = await run(() => connection.forget());
    expect(result).toMatchObject({ left: true, erased: false, failed: ["journal"] });
    expect(mocks.kv.has(PAIRING_KEY)).toBe(false);
    expect(aKeys()).toEqual([]);
    expect(JSON.parse(mocks.kv.get(FORGET_PENDING)!)).toMatchObject({ left: true });

    mocks.failRemove.delete(FORGET_PENDING);
    const retry = await run(() => connection.forget());
    expect(retry).toMatchObject({ left: true, erased: true, failed: [] });
    expect(forgetOutcomeMessage(retry)).toBeNull();
    expect(mocks.kv.has(FORGET_PENDING)).toBe(false);
    expect(mocks.events.filter(event => event === "request:device.leave")).toHaveLength(1);
  });

  it("keeps a confirmed leave when the pairing read fails and retries without a revoke warning", async () => {
    seed();
    await mount();
    const before = mocks.kv.get(PAIRING_KEY);
    mocks.request.mockImplementationOnce(async () => {
      mocks.failRead.add(PAIRING_KEY);
    });
    const result = await run(() => connection.forget());
    expect(mocks.request).toHaveBeenCalledWith(expect.anything(), "device.leave");
    expect(result).toMatchObject({ left: true, erased: false, failed: ["pairing"] });
    expect(forgetOutcomeMessage(result)).toMatchObject({ retry: true, body: expect.not.stringContaining("revoke") });
    expect(JSON.parse(mocks.kv.get(FORGET_PENDING)!)).toMatchObject({ left: true });
    expect(mocks.kv.get(PAIRING_KEY)).toBe(before);
    expect(mocks.secure.has("ante.mobile.identity")).toBe(true);
    expect(mocks.snapshots.erased).toEqual([]);

    mocks.failRead.delete(PAIRING_KEY);
    const retry = await run(() => connection.forget());
    expect(retry).toMatchObject({ left: true, erased: true, failed: [] });
    expect(forgetOutcomeMessage(retry)).toBeNull();
    expect(mocks.kv.has(FORGET_PENDING)).toBe(false);
    expect(mocks.kv.has(PAIRING_KEY)).toBe(false);
  });

  it("erases nothing and keeps the pairing when the journal cannot be written", async () => {
    seed();
    mocks.failSet.add(FORGET_PENDING);
    await mount();
    await act(async () => {
      await expect(connection.forget()).rejects.toThrow(/Nothing was erased/);
    });
    expect(mocks.request).not.toHaveBeenCalledWith(expect.anything(), "device.leave");
    expect(connection.pairing?.desktop.fingerprint).toBe(A);
    expect(aKeys().length).toBeGreaterThan(0);
  });

  it("a poll in flight across Forget cannot write the forgotten catalog or pairing back", async () => {
    seed();
    await mount();
    let open!: () => void;
    mocks.listGate = new Promise<void>((resolve) => (open = resolve));
    let polling!: Promise<void>;
    act(() => {
      polling = connection.refresh();
    });
    const result = await run(() => connection.forget());
    expect(result.erased).toBe(true);
    open();
    await run(() => polling);
    expect(aKeys()).toEqual([]);
    expect(mocks.kv.has("ante.mobile.pairing")).toBe(false);
  });

  it("a write already running when Forget starts is waited for, then erased", async () => {
    seed();
    await mount();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    mocks.holdSet = { key: hostKey(A, "catalog"), entered, until: new Promise<void>((resolve) => (release = resolve)) };
    let polling!: Promise<void>;
    act(() => {
      polling = connection.refresh();
    });
    await act(async () => started);
    let done = false;
    let forgetting!: Promise<unknown>;
    act(() => {
      forgetting = connection.forget().then((value) => {
        done = true;
        return value;
      });
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(done).toBe(false);
    release();
    const result = (await run(() => forgetting)) as { erased: boolean };
    await run(() => polling);
    expect(result.erased).toBe(true);
    expect(aKeys()).toEqual([]);
  });

  it("re-pairing the same desktop: the old pairing's late poll is refused, the new pairing's state stands", async () => {
    seed();
    await mount();
    let open!: () => void;
    mocks.listGate = new Promise<void>((resolve) => (open = resolve));
    let oldPoll!: Promise<void>;
    act(() => {
      oldPoll = connection.refresh();
    });
    await run(() => connection.forget());
    mocks.listGate = null;
    mocks.exchangeFingerprint.value = A;
    await run(() => connection.pair(LINK));
    expect(connection.pairing?.desktop.fingerprint).toBe(A);
    const fresh = mocks.kv.get(hostKey(A, "catalog"));
    const pairingRecord = mocks.kv.get("ante.mobile.pairing");
    mocks.events.length = 0;
    open();
    await run(() => oldPoll);
    expect(mocks.events.filter((event) => event.startsWith("set:"))).toEqual([]);
    expect(mocks.kv.get(hostKey(A, "catalog"))).toBe(fresh);
    expect(mocks.kv.get("ante.mobile.pairing")).toBe(pairingRecord);
    expect(connection.pairing?.identity.certificate).toBe("new-phone-cert");
  });

  it("after an unfinished erase, refuses to pair with the old identity; a late write recreates nothing; retry then pairing works, and B keeps working", async () => {
    seed();
    mocks.deleteFails.value = true;
    await mount();
    let open!: () => void;
    mocks.listGate = new Promise<void>((resolve) => (open = resolve));
    let late!: Promise<void>;
    act(() => {
      late = connection.refresh();
    });
    const first = await run(() => connection.forget());
    expect(first).toMatchObject({ left: true, erased: false, failed: ["identity"] });
    open();
    await run(() => late);
    expect(aKeys()).toEqual([]);

    await run(() => connection.pair(LINK));
    expect(connection.error).toMatch(/hasn’t finished erasing/);
    expect(mocks.nativeCall).not.toHaveBeenCalled();

    mocks.deleteFails.value = false;
    expect(await run(() => connection.retryForget())).toMatchObject({ erased: true, failed: [] });
    mocks.listGate = null;
    await run(() => connection.pair(LINK));
    expect(connection.pairing?.desktop.fingerprint).toBe(B);
    expect(connection.pairing?.identity.certificate).toBe("new-phone-cert");
    expect(JSON.parse(mocks.kv.get(hostKey(B, "catalog"))!).projects).toEqual([{ id: "project-of-b" }]);
  });

  it("a journal that cannot be retired is reported unfinished and blocks pairing until it is", async () => {
    seed();
    mocks.failRemove.add(FORGET_PENDING);
    await mount();
    const result = await run(() => connection.forget());
    expect(result).toMatchObject({ erased: false, failed: ["journal"] });
    await run(() => connection.pair(LINK));
    expect(connection.pairing).toBeNull();
    expect(mocks.nativeCall).not.toHaveBeenCalled();
    mocks.failRemove.clear();
    expect(await run(() => connection.retryForget())).toMatchObject({ erased: true });
    await run(() => connection.pair(LINK));
    expect(connection.pairing?.desktop.fingerprint).toBe(B);
  });

  it("Forget with no pairing in memory finishes a journaled erase instead of claiming one", async () => {
    seed();
    mocks.deleteFails.value = true;
    await mount();
    expect((await run(() => connection.forget())).erased).toBe(false);
    expect(connection.pairing).toBeNull();
    mocks.deleteFails.value = false;
    const again = await run(() => connection.forget());
    expect(again).toMatchObject({ erased: true, failed: [] });
    expect(mocks.secure.has("ante.mobile.identity")).toBe(false);
    expect(mocks.kv.has(FORGET_PENDING)).toBe(false);
  });

  it("a stale retry with nothing pending never touches a newer pairing", async () => {
    seed();
    await mount();
    expect(await run(() => connection.retryForget())).toMatchObject({ erased: true, failed: [] });
    expect(connection.pairing?.desktop.fingerprint).toBe(A);
    expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
  });
});

describe("ConnectionProvider launch with a journal", () => {
  it("finishes an unfinished erase and does not restore that desktop; shows the same outcome note as Forget", async () => {
    seed();
    mocks.kv.set(FORGET_PENDING, journal());
    await mount();
    expect(connection.pairing).toBeNull();
    expect(connection.restoring).toBe(false);
    expect(connection.error).toMatch(/didn’t confirm that it removed this phone/);
    expect(mocks.secure.has("ante.mobile.identity")).toBe(false);
    expect(aKeys()).toEqual([]);
    expect(bKeys()).toHaveLength(2);
    expect(mocks.kv.has(FORGET_PENDING)).toBe(false);
  });

  for (const [name, setup] of [
    ["unreadable", () => mocks.failRead.add(FORGET_PENDING)],
    ["malformed", () => mocks.kv.set(FORGET_PENDING, "{not json")],
    ["wrong shape", () => mocks.kv.set(FORGET_PENDING, JSON.stringify({ fingerprint: "short", left: true, conversations: [] }))],
  ] as const) {
    it(`an ${name} journal blocks restoring and pairing, deletes nothing, and Retry does not claim success`, async () => {
      seed();
      if (name !== "unreadable") setup();
      else {
        mocks.kv.set(FORGET_PENDING, journal());
        setup();
      }
      await mount();
      expect(connection.pairing).toBeNull();
      expect(connection.error).toMatch(/can’t read its record of an unfinished erase/);
      expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
      expect(aKeys().length).toBeGreaterThan(0);
      await run(() => connection.pair(LINK));
      expect(connection.pairing).toBeNull();
      expect(mocks.nativeCall).not.toHaveBeenCalled();
      await act(async () => {
        await expect(connection.retryForget()).rejects.toThrow(/can’t read its record of an unfinished erase/);
      });
      await act(async () => {
        await expect(connection.forget()).rejects.toThrow(/can’t read its record of an unfinished erase/);
      });
      expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
    });
  }
});

describe("Ante Box code pairing", () => {
  const BOX = "ante-mobile://box?h=ante-box-alpha&c=7-cobalt-fjord-ember-delta";
  const fresh = { certificate: "box-cert", privateKey: "box-key" };
  const slot = `ante.mobile.identity.${B}.0`;
  function offerBox(identity = fresh) {
    mocks.nativeCall.mockResolvedValueOnce(identity).mockResolvedValueOnce({
      fingerprint: B, deviceId: "dev-box", name: "Box", addresses: [],
    });
  }

  async function prompt() {
    mocks.kv.set(hostKey(B, "selection"), JSON.stringify({ projectIds: ["p"], anteIds: [] }));
    mocks.kv.set(hostKey(B, "catalog"), JSON.stringify({
      projects: [{ id: "cached" }], antes: [], sessions: [], capabilities: ["boxAuth"],
    }));
    await mount(true);
    offerBox();
    await run(() => connection.pair(BOX));
    expect(container.textContent).toContain("Verify Box");
    return connection.boxCheck;
  }

  async function press(label: string) {
    const button = [...container.querySelectorAll("button")].find(b => b.textContent === label);
    await act(async () => button!.click());
  }

  async function expectBlocked() {
    expect(connection.pairing).toBeNull();
    expect(connection.connected).toBe(false);
    expect(connection.selection).toBeNull();
    expect(connection.catalog.projects).toEqual([]);
    expect(container.textContent).not.toMatch(/Open workspace|Pick workspace/);
    await run(() => connection.refresh());
    await expect(connection.command("boxAuth.list")).rejects.toThrow(/Connect your desktop/);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.listBoxAccounts).not.toHaveBeenCalled();
    expect(mocks.snapshots.opened).toEqual([]);
  }

  it("resumes the same four words on cold start without workspace or provider access", async () => {
    const check = await prompt();
    await expectBlocked();
    await restart(true);
    expect(connection.boxCheck).toEqual(check);
    expect(container.textContent).toContain(check!.phrase);
    await expectBlocked();
    await run(() => connection.pair(LINK));
    expect(mocks.nativeCall).toHaveBeenCalledTimes(2);
    await expectBlocked();
  });

  it("keeps a rejected Box blocked on cold start if the first erase journal write failed", async () => {
    const check = await prompt();
    mocks.failSet.add(FORGET_PENDING);
    await press("Don’t match — forget");
    expect(container.textContent).toContain("Couldn’t forget");
    expect(mocks.kv.has(FORGET_PENDING)).toBe(false);
    await expectBlocked();
    mocks.failSet.clear();
    await restart(true);
    expect(connection.boxCheck).toEqual(check);
    expect(container.textContent).toContain(check!.phrase);
    await expectBlocked();
    await press("Don’t match — forget");
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ identity: fresh }), "device.leave");
    expect(mocks.kv.has(PAIRING_KEY)).toBe(false);
    expect(mocks.secure.has(slot)).toBe(false);
  });

  it("activates only after Words match and stays verified across address refresh and cold start", async () => {
    await prompt();
    await restart(true);
    await press("Words match");
    expect(connection.boxCheck).toBeNull();
    expect(connection.connected).toBe(true);
    await press("Agree");
    expect(container.textContent).toContain("Open workspace");
    expect(mocks.listBoxAccounts).toHaveBeenCalledOnce();
    await run(() => connection.refresh());
    await restart(true);
    expect(connection.boxCheck).toBeNull();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: B }, identity: fresh });
    expect(container.textContent).toContain("Open workspace");
    await run(() => connection.refresh());
    expect(mocks.listBoxAccounts).toHaveBeenCalledTimes(2);
  });

  it("requires a word check for older Box rows that never recorded verification", async () => {
    mocks.kv.set(PAIRING_KEY, JSON.stringify({
      name: "Box", fingerprint: B, deviceId: "dev-box", addresses: [], boxSlot: 0,
    }));
    mocks.secure.set(slot, JSON.stringify(fresh));
    await mount(true);
    expect(container.textContent).toContain("Verify Box");
    await expectBlocked();
    await press("Words match");
    await restart(true);
    expect(connection.boxCheck).toBeNull();
    expect(connection.pairing?.identity).toEqual(fresh);
  });

  it("allows fresh enrollment if the pending Box lost its phone key, still requiring the words", async () => {
    await prompt();
    mocks.secure.delete(slot);
    await restart(true);
    expect(connection.boxCheck).toBeNull();
    await expectBlocked();
    const replacement = { certificate: "replacement", privateKey: "replacement-key" };
    offerBox(replacement);
    await run(() => connection.pair(BOX));
    expect(container.textContent).toContain("Verify Box");
    await expectBlocked();
    await press("Words match");
    expect(connection.pairing?.identity).toEqual(replacement);
  });

  it("does not activate if saving the word check fails", async () => {
    const check = await prompt();
    mocks.failSet.add(PAIRING_KEY);
    await press("Words match");
    expect(container.textContent).toContain("Couldn’t save verification");
    await expectBlocked();
    mocks.failSet.clear();
    await restart(true);
    expect(connection.boxCheck).toEqual(check);
    await expectBlocked();
  });

  it("distinguishes a local key failure and remembers only the address until restart", async () => {
    await mount();
    mocks.nativeCall.mockRejectedValueOnce(new Error("Key unavailable"));
    await run(() => connection.pair(BOX.replace("alpha", "alpha:4567")));
    expect(connection.error).toMatch(/Key unavailable.*didn’t start pairing/);
    expect(connection.error).not.toMatch(/new code|used|cobalt/);
    expect(connection.boxRetryHost).toBe("ante-box-alpha:4567");
    expect(mocks.nativeCall).toHaveBeenCalledTimes(1);
    expect([...mocks.kv.values(), ...mocks.secure.values()].join()).not.toMatch(/alpha|cobalt/);
    await restart();
    expect(connection.boxRetryHost).toBeNull();
  });

  it("never retries an ambiguous native timeout and clears the host after a fresh pairing", async () => {
    await mount();
    mocks.nativeCall.mockResolvedValueOnce(fresh).mockRejectedValueOnce(new Error("Timed out"));
    await run(() => connection.pair(BOX));
    expect(connection.error).toMatch(/timed out.*may have been used.*new code/);
    expect(connection.boxRetryHost).toBe("ante-box-alpha");
    expect(mocks.nativeCall).toHaveBeenCalledTimes(2);
    offerBox();
    await run(() => connection.pair(BOX.replace("7-cobalt", "8-apple")));
    expect(connection.boxRetryHost).toBeNull();
    expect(connection.boxCheck).not.toBeNull();
    await run(() => connection.forget());
    expect(connection.boxCheck).toBeNull();
  });

  it("restores 290 and removes a staged Box key after interruption before the pairing write", async () => {
    seed();
    await mount();
    offerBox();
    mocks.failSet.add("ante.mobile.pairing");
    await run(() => connection.pair(BOX));
    expect(mocks.secure.get(slot)).toBe(JSON.stringify(fresh));
    mocks.failSet.clear();
    await restart();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: A }, identity: JSON.parse(OLD_IDENTITY) });
    expect([...mocks.secure.keys()]).toEqual(["ante.mobile.identity"]);
  });

  it("resumes verification after interruption before removing the previous key", async () => {
    seed();
    await mount();
    offerBox();
    mocks.deleteFails.value = true;
    await run(() => connection.pair(BOX));
    expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
    mocks.deleteFails.value = false;
    await restart();
    expect(connection.pairing).toBeNull();
    expect(connection.boxCheck).not.toBeNull();
    await run(() => connection.confirmBox());
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: B }, identity: fresh });
    expect(mocks.secure.has("ante.mobile.identity")).toBe(false);
    expect([...mocks.kv.values()].join("")).not.toContain("privateKey");
  });

  it("keeps the current slot on interrupted re-enrollment at the same Box", async () => {
    await mount();
    offerBox();
    await run(() => connection.pair(BOX));
    await run(() => connection.confirmBox());
    offerBox({ certificate: "replacement", privateKey: "replacement-key" });
    mocks.failSet.add("ante.mobile.pairing");
    await run(() => connection.pair(BOX));
    mocks.failSet.clear();
    await restart();
    expect(connection.pairing?.identity).toEqual(fresh);
    expect(mocks.secure.has(`ante.mobile.identity.${B}.1`)).toBe(false);
  });

  it.each([
    ["pairing row", "ante.mobile.pairing", "kv", null],
    ["negative Box slot", "ante.mobile.pairing", "slot", -1],
    ["fractional Box slot", "ante.mobile.pairing", "slot", 1.5],
    ["string Box slot", "ante.mobile.pairing", "slot", "1"],
    ["key index", "ante.mobile.boxKeys", "secure", null],
  ] as const)("a corrupt saved %s does not block pairing again", async (_, name, store, boxSlot) => {
    if (store === "kv") mocks.kv.set(name, "{not json");
    else if (store === "slot") mocks.kv.set(name, JSON.stringify({ name: "Box", fingerprint: B, deviceId: "d", addresses: [], boxSlot }));
    else mocks.secure.set(name, "[\"elsewhere\"]");
    await mount();
    expect(connection.pairing).toBeNull();
    if (store !== "secure") expect(connection.error).toMatch(/couldn’t read its saved connection/);
    offerBox();
    await run(() => connection.pair(BOX));
    await run(() => connection.confirmBox());
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: B }, identity: fresh });
    await restart();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: B }, identity: fresh });
    expect(JSON.parse(mocks.secure.get("ante.mobile.boxKeys")!)).toEqual([slot]);
  });

  it("lists the current Box key again after a corrupt index, so switching hosts retires it", async () => {
    await mount();
    offerBox();
    await run(() => connection.pair(BOX));
    await run(() => connection.confirmBox());
    mocks.secure.set("ante.mobile.boxKeys", "{not json");
    await restart();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: B }, identity: fresh });
    expect(JSON.parse(mocks.secure.get("ante.mobile.boxKeys")!)).toEqual([slot]);
    mocks.exchangeFingerprint.value = A;
    await run(() => connection.pair(LINK));
    expect(connection.pairing?.desktop.fingerprint).toBe(A);
    expect([...mocks.secure.keys()]).toEqual(["ante.mobile.identity"]);
  });

  it("removes the same Box's other key when a corrupt index no longer names it", async () => {
    await mount();
    offerBox();
    await run(() => connection.pair(BOX));
    await run(() => connection.confirmBox());
    const other = `ante.mobile.identity.${B}.1`;
    mocks.secure.set(other, JSON.stringify({ certificate: "staged", privateKey: "staged-key" }));
    mocks.secure.set("ante.mobile.boxKeys", "{not json");
    await restart();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: B }, identity: fresh });
    expect(mocks.secure.has(other)).toBe(false);
    expect([...mocks.secure.keys()].sort()).toEqual(["ante.mobile.boxKeys", slot]);
  });

  it("pairing refuses a corrupt saved row while a pairing is live, and keeps its key", async () => {
    seed();
    await mount();
    mocks.kv.set("ante.mobile.pairing", "{not json");
    offerBox();
    await run(() => connection.pair(BOX));
    expect(connection.error).toMatch(/Reopen Ante Mobile/);
    expect(mocks.kv.get("ante.mobile.pairing")).toBe("{not json");
    expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
    expect(connection.pairing?.desktop.fingerprint).toBe(A);
  });

  it.each([false, true])("Forget retires the Box key and leaves with that identity (retry: %s)", async retry => {
    await mount();
    offerBox();
    await run(() => connection.pair(BOX));
    mocks.deleteFails.value = retry;
    expect((await run(() => connection.forget())).erased).toBe(!retry);
    expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ identity: fresh }), "device.leave");
    if (retry) {
      expect(mocks.secure.has(slot)).toBe(true);
      mocks.deleteFails.value = false;
      await restart();
    }
    expect(mocks.kv.has(FORGET_PENDING)).toBe(false);
    expect(mocks.secure.size).toBe(0);
  });

  it("uses the current Box key for an invitation and restores the resulting invitation pairing", async () => {
    await mount();
    offerBox();
    await run(() => connection.pair(BOX));
    await run(() => connection.confirmBox());
    mocks.exchangeFingerprint.value = A;
    await run(() => connection.pair(LINK));
    expect(mocks.nativeCall).toHaveBeenCalledWith(expect.objectContaining({ operation: "proof", identity: fresh }));
    await restart();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: A }, identity: fresh });
    expect([...mocks.secure.keys()]).toEqual(["ante.mobile.identity"]);
  });

  // A selection that can be read but not parsed is treated as none (see the unreadable-selection case above).
  it("keeps the old host and key when the Box selection can't be read from storage", async () => {
    seed();
    await mount();
    const previous = mocks.kv.get("ante.mobile.pairing");
    mocks.failRead.add(hostKey(B, "selection"));
    mocks.nativeCall
      .mockResolvedValueOnce({ certificate: "box-phone-cert", privateKey: "box-phone-key" })
      .mockResolvedValueOnce({ fingerprint: B, name: "Box", deviceId: "dev-box", addresses: [] });
    await run(() => connection.pair(BOX));
    expect(connection.error).toBeTruthy();
    expect(mocks.events).not.toContain("set:ante.mobile.pairing");
    expect(mocks.kv.get("ante.mobile.pairing")).toBe(previous);
    expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
    expect(connection.pairing?.desktop.fingerprint).toBe(A);
    act(() => root.unmount());
    await mount();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: A }, identity: JSON.parse(OLD_IDENTITY) });
  });

  it("pairs with a new phone key, pins the Box's proven certificate and shows its phrase", async () => {
    seed();
    await mount();
    mocks.nativeCall.mockImplementation(async (input: { operation: string; address?: unknown; code?: string; identity?: unknown }) => {
      mocks.events.push(`native:${input.operation}`);
      if (input.operation === "identity") return { certificate: "box-phone-cert", privateKey: "box-phone-key" };
      if (input.operation === "pairPassphrase") {
        expect(input).toMatchObject({
          identity: { certificate: "box-phone-cert" },
          address: { host: "ante-box-alpha", port: 38416 },
          code: "7-cobalt-fjord-ember-delta",
        });
        return { fingerprint: "00010203" + "c".repeat(56), name: "Ante-box", deviceId: "dev-box", addresses: [] };
      }
      throw new Error(`unexpected ${input.operation}`);
    });
    await run(() => connection.pair(BOX));
    expect(connection.error).toBeNull();
    expect(connection.pairing).toBeNull();
    expect(connection.selection).toBeNull();
    expect(connection.boxCheck).toEqual({ name: "Ante Box", phrase: "acorn amber anchor apple" });
    await run(() => connection.confirmBox());
    expect(connection.pairing).toMatchObject({
      desktop: { fingerprint: "00010203" + "c".repeat(56), deviceId: "dev-box" },
      identity: { certificate: "box-phone-cert" },
    });
    expect(JSON.parse(mocks.secure.get(`ante.mobile.identity.${"00010203" + "c".repeat(56)}.0`)!).certificate).toBe("box-phone-cert");
    expect(mocks.secure.has("ante.mobile.identity")).toBe(false);
    expect(mocks.events).not.toContain("native:exchange");
  });

  it("keeps the current pairing and identity when the Box refuses, and asks for a new code", async () => {
    seed();
    await mount();
    mocks.nativeCall.mockImplementation(async ({ operation }: { operation: string }) => {
      if (operation === "identity") return { certificate: "box-phone-cert", privateKey: "box-phone-key" };
      throw new Error("This Box could not prove it knows the code");
    });
    await run(() => connection.pair(BOX));
    expect(connection.error).toMatch(/could not prove.*new code/s);
    expect(connection.pairing?.desktop.fingerprint).toBe(A);
    expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
    expect(connection.boxCheck).toBeNull();
  });
});

it("leaves the previous phone key untouched when a Box pairing can't be saved", async () => {
  seed();
  await mount();
  mocks.nativeCall.mockImplementation(async ({ operation }: { operation: string }) => {
    if (operation === "identity") return { certificate: "box-phone-cert", privateKey: "box-phone-key" };
    if (operation === "pairPassphrase") return { fingerprint: "c".repeat(64), name: "Box", deviceId: "d", addresses: [] };
    throw new Error(`unexpected ${operation}`);
  });
  mocks.failSet.add("ante.mobile.pairing");
  await run(() => connection.pair("ante-mobile://box?h=ante-box-alpha&c=7-cobalt-fjord-ember-delta"));
  expect(connection.error).toMatch(/storage full.*may have been used.*new code/);
  expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
  expect(JSON.parse(mocks.kv.get("ante.mobile.pairing")!).fingerprint).toBe(A);
  expect(connection.pairing?.desktop.fingerprint).toBe(A);
});

describe("saved connection safety", () => {
  const PAIRING = "ante.mobile.pairing";
  const BOX = "ante-mobile://box?h=ante-box-alpha&c=7-cobalt-fjord-ember-delta";
  const boxIdentity = { certificate: "box-cert", privateKey: "box-key" };

  it("an invitation replacing an unreadable key, killed before the new row is saved, restarts unpaired with no stray key", async () => {
    seed();
    await mount();
    mocks.secure.set("ante.mobile.identity", "{not json");
    mocks.failSet.add(PAIRING);
    await run(() => connection.pair(LINK));
    expect(connection.error).toMatch(/storage full/);
    // The kill point: the new key is written, the new row is not.
    expect(JSON.parse(mocks.secure.get("ante.mobile.identity")!).certificate).toBe("new-phone-cert");
    expect(connection.pairing).toBeNull();
    mocks.failSet.clear();
    // The old pairing's poll can't write its row back either.
    await run(() => connection.refresh());
    await restart();
    expect(connection.pairing).toBeNull();
    expect(mocks.kv.has(PAIRING)).toBe(false);
    expect([...mocks.secure.keys()]).toEqual([]);
  });

  it("a row with an invalid Box slot: launch erases that desktop's data, then the row, and says so", async () => {
    seed();
    mocks.kv.set(PAIRING, JSON.stringify({ name: "Synthetic A", fingerprint: A, deviceId: "dev-a", addresses: [], boxSlot: -1 }));
    mocks.kv.set(hostKey(A, "catalog"), JSON.stringify({ projects: [], antes: [], sessions: [{ id: "s1" }] }));
    mocks.kv.set("defaultModel:dev-a", "\"synthetic\"");
    await mount();
    expect(connection.pairing).toBeNull();
    expect(connection.error).toMatch(/forgot it and erased that desktop’s data/);
    expect(mocks.kv.has(PAIRING)).toBe(false);
    expect(aKeys()).toEqual([]);
    expect(bKeys()).toHaveLength(2);
    expect(hostFiles.has(A)).toBe(false);
    expect(hostFiles.has(B)).toBe(true);
    expect(mocks.snapshots.erased).toEqual([A]);
  });

  it.each([
    ["turns read", mocks.failRead, hostKey(A, "turns")],
    ["initial reset journal write", mocks.failSet, "ante.mobile.resetPending"],
  ] as const)("blocks enrollment after a failed %s until restart finishes the reset", async (_, faults, key) => {
    seed();
    const original = mocks.kv.get(PAIRING);
    mocks.secure.set("ante.mobile.identity", "bad");
    faults.add(key);
    await mount();
    expect(connection.error).toMatch(/Reopen Ante Mobile/);
    expect(mocks.kv.has("ante.mobile.resetPending")).toBe(false);
    faults.clear();
    await run(() => connection.pair(LINK));
    expect(mocks.nativeCall).not.toHaveBeenCalled();
    expect(mocks.kv.get(PAIRING)).toBe(original);
    expect(connection.error).toMatch(/Reopen Ante Mobile/);
    await restart();
    expect(aKeys()).toEqual([]);
    expect(mocks.kv.has(PAIRING)).toBe(false);
    await run(() => connection.pair(LINK));
    expect(connection.pairing?.desktop.fingerprint).toBe(B);
  });

  it("retains the row and non-secret worklist until a failed reaction deletion succeeds", async () => {
    seed();
    mocks.secure.set("ante.mobile.identity", "bad");
    mocks.kv.set(hostKey(A, "turns"), JSON.stringify(["s2"]));
    mocks.failRemove.add(reactionsKey(A, "s1"));
    await mount();
    expect(connection.error).toMatch(/couldn’t erase all/);
    expect(mocks.kv.has(PAIRING)).toBe(true);
    expect(JSON.parse(mocks.kv.get("ante.mobile.resetPending")!)).toEqual({
      fingerprint: A, deviceId: "dev-a", conversations: ["s2"],
    });
    await run(() => connection.pair(LINK));
    expect(mocks.nativeCall).not.toHaveBeenCalled();
    mocks.failRemove.clear();
    await restart();
    expect(aKeys()).toEqual([]);
    expect(mocks.kv.has(PAIRING)).toBe(false);
    expect(mocks.kv.has("ante.mobile.resetPending")).toBe(false);
  });

  it("retains conversation inventory until flat snapshot erasure succeeds on restart", async () => {
    seed();
    mocks.kv.set(PAIRING, JSON.stringify({ fingerprint: A, boxSlot: -1 }));
    mocks.kv.set(hostKey(A, "catalog"), JSON.stringify({ sessions: [{ id: "s1" }] }));
    mocks.kv.set(hostKey(A, "turns"), JSON.stringify(["s2"]));
    mocks.flat.add("s1").add("s2");
    mocks.failChats = true;
    await mount();
    expect(connection.error).toMatch(/couldn’t erase all/);
    for (const key of [PAIRING, hostKey(A, "catalog"), hostKey(A, "turns")]) expect(mocks.kv.has(key)).toBe(true);
    mocks.failChats = false;
    await restart();
    expect(mocks.flat.size).toBe(0);
    expect(connection.error).toMatch(/erased that desktop’s data/);
  });

  it("keeps both indexes when Keychain silently ignores a deletion", async () => {
    seed();
    const key = `ante.mobile.identity.${B}.0`;
    const index = "ante.mobile.boxKeys";
    mocks.secure.set(key, JSON.stringify(boxIdentity));
    mocks.secure.set(index, JSON.stringify([key]));
    mocks.kv.set(index, JSON.stringify([key]));
    mocks.silentDelete = key;
    await mount();
    expect(mocks.secure.has(key)).toBe(true);
    for (const store of [mocks.secure, mocks.kv]) expect(store.get(index)).toBe(JSON.stringify([key]));
    mocks.silentDelete = "";
    await restart();
    expect(mocks.secure.has(key)).toBe(false);
    for (const store of [mocks.secure, mocks.kv]) expect(store.has(index)).toBe(false);
  });

  it.each([false, true])("protects future slots before recovery (matching journal: %s)", async pending => {
    seed();
    mocks.kv.set(PAIRING, JSON.stringify({ boxSlot: 2, deviceId: "dev-a", fingerprint: pending ? A : undefined }));
    if (pending) mocks.kv.set(FORGET_PENDING, journal());
    const before = new Map(mocks.kv);
    await mount();
    expect(connection.error).toMatch(/newer version/);
    expect(mocks.kv).toEqual(before);
    expect(mocks.snapshots.erased).toEqual([]);
    expect(mocks.secure.get("ante.mobile.identity")).toBe(OLD_IDENTITY);
  });

  it("the reset removes the row last: interrupted before that, the next launch repeats it", async () => {
    seed();
    mocks.kv.set(PAIRING, JSON.stringify({ name: "Synthetic A", fingerprint: A, deviceId: "dev-a", addresses: [], boxSlot: "x" }));
    mocks.failRemove.add(PAIRING);
    await mount();
    expect(connection.error).toMatch(/Reopen Ante Mobile/);
    expect(aKeys()).toEqual([]);
    expect(mocks.kv.has(PAIRING)).toBe(true);
    mocks.failRemove.clear();
    await restart();
    expect(mocks.kv.has(PAIRING)).toBe(false);
    expect(connection.error).toMatch(/erased that desktop’s data/);
  });

  it("a row that isn't JSON: only the row is removed, and the message says the data stays", async () => {
    seed();
    mocks.kv.set(PAIRING, "{not json");
    const before = aKeys();
    await mount();
    expect(connection.pairing).toBeNull();
    expect(connection.error).toMatch(/removed it\. It can’t tell which desktop it was, so that desktop’s data stays/);
    expect(mocks.kv.has(PAIRING)).toBe(false);
    expect(aKeys()).toEqual(before);
    expect(bKeys()).toHaveLength(2);
    expect(hostFiles.has(A)).toBe(true);
    expect(mocks.snapshots.erased).toEqual([]);
  });

  it.each(["secure", "kv"] as const)("a corrupt %s copy of the key index loses no staged key: launch still retires it", async (copy) => {
    const C = "c".repeat(64);
    seed();
    await mount();
    mocks.nativeCall.mockResolvedValueOnce(boxIdentity).mockResolvedValueOnce({ fingerprint: C, deviceId: "dev-c", name: "Box C", addresses: [] });
    mocks.failSet.add(PAIRING);
    await run(() => connection.pair(BOX));
    expect(mocks.secure.has(`ante.mobile.identity.${C}.0`)).toBe(true);
    expect([...mocks.kv.values()].join("")).not.toContain("privateKey");
    mocks.failSet.clear();
    if (copy === "secure") mocks.secure.set("ante.mobile.boxKeys", "{not json");
    else mocks.kv.set("ante.mobile.boxKeys", "{not json");
    await restart();
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: A }, identity: JSON.parse(OLD_IDENTITY) });
    expect([...mocks.secure.keys()]).toEqual(["ante.mobile.identity"]);
    expect(mocks.kv.has("ante.mobile.boxKeys")).toBe(false);
  });

  it("a previous key that couldn't be removed after a switch is still reported after the first refresh", async () => {
    seed();
    await mount();
    mocks.nativeCall.mockResolvedValueOnce(boxIdentity).mockResolvedValueOnce({ fingerprint: B, deviceId: "dev-box", name: "Box", addresses: [] });
    mocks.deleteFails.value = true;
    await run(() => connection.pair(BOX));
    await run(() => connection.confirmBox());
    expect(connection.pairing).toMatchObject({ desktop: { fingerprint: B }, identity: boxIdentity });
    expect(connection.connected).toBe(true);
    expect(connection.error).toMatch(/finish removing the previous phone key/);
    await run(() => connection.refresh());
    expect(connection.error).toMatch(/finish removing the previous phone key/);

    mocks.deleteFails.value = false;
    mocks.nativeCall.mockResolvedValueOnce("fingerprint").mockRejectedValueOnce(new Error("proof failed"));
    await run(() => connection.pair(LINK));
    expect(connection.error).toMatch(/proof failed/);
    expect(mocks.secure.has("ante.mobile.identity")).toBe(false);
    await run(() => connection.refresh());
    expect(connection.error).toBeNull();
  });

  it("a row from a newer Ante Mobile (an unknown Box slot) keeps the row and every key; launch and pairing refuse", async () => {
    seed();
    const newer = `ante.mobile.identity.${B}.2`;
    mocks.kv.set(PAIRING, JSON.stringify({ name: "Box", fingerprint: B, deviceId: "dev-box", addresses: [], boxSlot: 2 }));
    mocks.secure.set(newer, JSON.stringify(boxIdentity));
    mocks.secure.set("ante.mobile.boxKeys", JSON.stringify([newer]));
    const kv = new Map(mocks.kv);
    const secure = new Map(mocks.secure);
    await mount();
    expect(connection.pairing).toBeNull();
    expect(connection.error).toMatch(/newer version of Ante Mobile\. Update Ante Mobile to use it\. To pair again on this version, delete Ante Mobile and install it again/);
    for (const text of [BOX, LINK]) {
      await run(() => connection.pair(text));
      expect(connection.error).toMatch(/newer version of Ante Mobile/);
    }
    expect(mocks.nativeCall).not.toHaveBeenCalled();
    expect(mocks.kv).toEqual(kv);
    expect(mocks.secure).toEqual(secure);
    expect(hostFiles.has(B)).toBe(true);
  });
});

it.each([
  ["another desktop", { fingerprint: "c".repeat(64), deviceId: "dev-new" }],
  ["no device id", { fingerprint: B, deviceId: "" }],
])("refuses an enrollment reply that names %s, and keeps the current pairing", async (_, reply) => {
  seed();
  await mount();
  const row = mocks.kv.get("ante.mobile.pairing");
  mocks.nativeCall.mockImplementation(async ({ operation }: { operation: string }) =>
    operation === "exchange" ? { name: "Synthetic", addresses: [], ...reply } : "synthetic");
  await run(() => connection.pair(LINK));
  expect(connection.error).toMatch(/doesn’t match this invitation/);
  expect(connection.pairing?.desktop.fingerprint).toBe(A);
  expect(mocks.kv.get("ante.mobile.pairing")).toBe(row);
});

it("a saved host report counts only once the host itself reports, on each connection and return", async () => {
  seed();
  const saved = { projects: [], antes: [], sessions: [], compat: { protocol: 1, features: ["fullToolRequest"] } };
  mocks.kv.set(hostKey(A, "catalog"), JSON.stringify(saved));
  await mount();
  // The Desktop was downgraded while the app was closed: the saved promise is all there is.
  expect(connection.catalog.compat?.features).toContain("fullToolRequest");
  expect(connection.reported).toBe(false);
  await run(() => connection.refresh());
  expect(connection.reported).toBe(true);
  expect(connection.catalog.compat).toBeUndefined();

  const change = (state: string) => act(async () => mocks.appState.forEach((listener) => listener(state)));
  // Face ID's own sheet makes the app inactive; that is not a trip away.
  await change("inactive");
  await change("active");
  expect(connection.reported).toBe(true);
  await change("background");
  let answer!: () => void;
  mocks.listGate = new Promise<void>((resolve) => { answer = resolve; });
  let late!: Promise<void>;
  await act(async () => { late = connection.refresh(); });
  await change("active");
  expect(connection.reported).toBe(false);
  // An answer asked for before the return doesn't count; the next one does.
  await run(async () => { answer(); await late; });
  expect(connection.reported).toBe(false);
  await run(() => connection.refresh());
  expect(connection.reported).toBe(true);

  mocks.request.mockRejectedValueOnce(new Error("synthetic: unreachable"));
  await run(() => connection.refresh());
  expect(connection.reported).toBe(false);
});

describe("agreeing to share with AI providers", () => {
  const CONSENT = hostKey(A, "aiConsent");
  const press = (label: string) =>
    act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
  const send = () => run(() => connection.command("conversation.send", { text: "hi" }).then(() => "sent", (reason) => reason.name));

  it("asks an existing pairing before the workspace opens, and sends nothing until Agree is saved", async () => {
    seed();
    mocks.kv.delete(CONSENT);
    await mount(true);
    expect(container.textContent).toContain("Ante is the coding agent on Synthetic A");
    expect(container.textContent).toContain("Synthetic A sends the following");
    expect(container.textContent).toContain("AI provider configured there");
    expect(container.textContent).toContain("your messages, answers and attachments");
    expect(container.textContent).toContain("the conversation so far");
    expect(container.textContent).toContain("project files, changes and command output");
    expect(container.textContent).toContain("Privacy policy");
    expect(container.textContent).not.toContain("Open workspace");
    expect(await send()).toBe("AiConsentError");
    mocks.failSet.add(CONSENT);
    await press("Agree");
    expect(container.textContent).toContain("couldn’t save your choice");
    expect(await send()).toBe("AiConsentError");
    expect(mocks.events).not.toContain("request:conversation.send");
    mocks.failSet.clear();
    await press("Agree");
    expect(container.textContent).toContain("Open workspace");
    expect(await send()).toBe("sent");
    await restart(true);
    expect(container.textContent).toContain("Open workspace");
  });

  it("Not now opens the workspace for reading, is remembered, and can be changed", async () => {
    seed();
    mocks.kv.delete(CONSENT);
    await mount(true);
    await press("Not now");
    await restart(true);
    expect(container.textContent).toContain("Open workspace");
    expect(await send()).toBe("AiConsentError");
    await run(() => connection.command("conversation.read"));
    await run(() => connection.command("session.cancel"));
    expect(mocks.events).toContain("request:session.cancel");
    await run(() => connection.setAiConsent(true));
    expect(await send()).toBe("sent");
  });

  it("withdrawing stops the next request at once and never comes back, even when it can’t be saved", async () => {
    seed();
    await mount();
    mocks.failSet.add(CONSENT);
    let saved!: Promise<void>;
    act(() => void (saved = connection.setAiConsent(false)));
    expect(await send()).toBe("AiConsentError");
    await run(() => saved);
    await restart();
    expect(connection.aiConsent).toBeNull();
    mocks.failSet.clear();
    await run(() => connection.setAiConsent(true));
    mocks.failSet.add(CONSENT);
    mocks.failRemove.add(CONSENT);
    expect(await run(() => connection.setAiConsent(false).catch(String))).toContain("may be on after a restart");
    expect(connection.aiConsent).toBe("declined");
  });

  it("the last of two quick choices wins", async () => {
    seed();
    mocks.kv.delete(CONSENT);
    await mount();
    await run(() => Promise.all([connection.setAiConsent(true), connection.setAiConsent(false)]));
    expect(connection.aiConsent).toBe("declined");
    await restart();
    expect(connection.aiConsent).toBe("declined");
  });

  it("Forget erases it, and pairing the same computer again asks again", async () => {
    seed();
    await mount();
    mocks.exchangeFingerprint.value = A;
    await run(() => connection.pair(LINK));
    expect(connection.pairing?.desktop.deviceId).toBe("dev-new");
    expect(connection.aiConsent).toBeNull();
    await run(() => connection.setAiConsent(true));
    expect(mocks.kv.has(CONSENT)).toBe(true);
    await run(() => connection.forget());
    expect(mocks.kv.has(CONSENT)).toBe(false);
    expect(connection.aiConsent).toBeNull();
  });

  it.each(["{not json", "null", JSON.stringify({ version: 0, deviceId: "dev-a", agreed: true }), JSON.stringify({ version: 1, deviceId: "dev-a", agreed: "yes" })])(
    "a saved answer of %s is not an agreement", async (raw) => {
      seed();
      mocks.kv.set(CONSENT, raw);
      await mount();
      expect(connection.aiConsent).toBeNull();
    });
});
