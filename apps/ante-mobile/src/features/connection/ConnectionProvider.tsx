import { readAnteCatalog } from "@/features/connection/anteIdentity";
import { hostTransition, type HostEvent, type HostReport } from "./hostIdentity";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState, Platform } from "react-native";
import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import type {
  Project,
  Ante,
  SessionSummary,
  Message,
  QuestionPrompt,
  UsageLimitState,
  Turn,
} from "@/features/workspace/types";
import {
  nativeCall,
  parseInvitation,
  request,
  transcriptSnapshots,
  type Pairing,
  type Desktop,
  type Identity,
} from "./nativeLink";
import { backgroundFiles } from "@/features/background/files";
import { clientInfo } from "./compat";
import {
  checkSlot,
  NEWER_PAIRING,
  eraseDesktopLocally,
  eraseHostData,
  forgetOutcomeMessage,
  hostConversations,
  planForget,
  readJournal,
  UNREADABLE_JOURNAL,
  writeJournal,
  type ForgetResult,
  type ForgetStep,
  type ForgetStores,
} from "./forgetDesktop";
import { isFingerprint } from "./hostKeys";
import { consentRecord, requireAiConsent, savedConsent, type AiConsent } from "./aiConsent";
import { CommandIdentityError } from "@/features/workspace/pendingCommands";
import { clearAttachmentCopies } from "@/features/sessions/attachmentCopies";
import { forgetCommitMessages } from "@/features/changes/commitMessages";
import { closeHost, DRAFT_NOT_SAVED, hostWrite, leaseFor, openHost, savedBeforeClose, type HostLease } from "./hostWrites";
import { startRefreshLoop } from "./refreshLoop";
import { normalizeSelection, type MobileSelection } from "./selection";
import { identityKey, parseIdentity, pruneIdentities, removeIdentity, saveIdentity } from "./phoneIdentity";
import { boxExchangeProblem, boxHost, boxPairingError, isBoxLink, parseBoxLink, type BoxRequest } from "./boxPairing";
import { fingerprintPhrase } from "./fingerprintPhrase";
import { displayHostName } from "./invitation";
import { wellFormedCatalog } from "@/features/workspace/catalog";
import { askList, listed } from "./listings";

export type Catalog = {
  projects: Project[];
  antes: Ante[];
  sessions: SessionSummary[];
  addresses?: Desktop["addresses"];
  /** Optional features this desktop serves (MOBILE_PLAN.md §2.6); read through
   *  `parseCapabilities` / `useCapabilities`. Missing means none. */
  capabilities?: string[];
  /** Explicit phone RPC list. Both Desktop and early sandbox hosts can omit it. */
  supportedMethods?: string[];
  /** The paired desktop's app version (Ante Desktop x.y.z), for Settings > What's new. Absent from an older desktop. */
  desktopVersion?: string;
  /** Whether any desktop window can run phone work now, and why not; absent from an older desktop. */
  desktop?: { available: boolean; reason?: string; windows?: number };
  /** The desktop's protocol version and features, for `compatNotice`; absent from an older desktop. */
  compat?: { protocol?: number; features?: string[] };
  /** Which desktop process runs phone work and whether a window shows it; absent from an older desktop. */
  host?: HostReport;
};
const EMPTY: Catalog = { projects: [], antes: [], sessions: [] };
const PAIRING = "ante.mobile.pairing";
const WORKSPACE_NOT_SAVED = "Ante couldn’t save the workspace on this phone. It will try again.";
// Older Box rows were saved before the word check and have no evidence of acceptance.
// Require a positive, local decision in the same row as the pinned fingerprint and key slot.
type SavedHost = Desktop & { boxVerified?: boolean };
function needsBoxCheck(host: SavedHost) {
  return host.boxSlot !== undefined && host.boxVerified !== true;
}
type BoxCheck = { name: string; phrase: string };
const AGAIN = "Pair again, and remove the old phone entry on Ante Desktop or Ante Box.";
const CORRUPT_ERASED = `This phone couldn’t read its saved connection, so it forgot it and erased that desktop’s data on this phone. ${AGAIN}`;
const CORRUPT_PARTLY = "This phone couldn’t erase all of that desktop’s data. Reopen Ante Mobile to finish before pairing again.";
const RESET_PENDING = "ante.mobile.resetPending";
const CORRUPT_UNKNOWN = `This phone couldn’t read its saved connection, so it removed it. It can’t tell which desktop it was, so that desktop’s data stays on this phone. ${AGAIN}`;
// A corrupt enrollment cannot authorize identity deletion. Persist only its host data worklist,
// separate from Forget, so a crash after removing the inventory still leaves the exact IDs.
async function resetPairing(row: { fingerprint?: unknown; deviceId?: unknown } | null): Promise<string> {
  let message = CORRUPT_UNKNOWN;
  if (row && isFingerprint(row.fingerprint)) {
    const { fingerprint } = row;
    const failed: ForgetStep[] = [];
    try {
      const stores = forgetStores();
      await stores.close(fingerprint);
      const deviceId = typeof row.deviceId === "string" && row.deviceId ? row.deviceId : undefined;
      const pending = await Storage.getItem(RESET_PENDING);
      const target = pending === null
        ? { fingerprint, deviceId, conversations: await hostConversations(stores.kv, fingerprint) }
        : JSON.parse(pending);
      if (target.fingerprint !== fingerprint || target.deviceId !== deviceId ||
          !Array.isArray(target.conversations) || !target.conversations.every((id: unknown) => typeof id === "string"))
        throw new Error(CORRUPT_PARTLY);
      if (pending === null) {
        const work = JSON.stringify(target);
        await Storage.setItem(RESET_PENDING, work);
        if (await Storage.getItem(RESET_PENDING) !== work) throw new Error(CORRUPT_PARTLY);
      }
      await eraseHostData(target, stores, failed);
    } catch {
      failed.push("data");
    }
    if (failed.length) throw new Error(CORRUPT_PARTLY);
    message = CORRUPT_ERASED;
  }
  try {
    await Storage.removeItem(PAIRING);
    if (await Storage.getItem(PAIRING) !== null) throw new Error(CORRUPT_PARTLY);
  } catch {
    throw new Error(CORRUPT_PARTLY);
  }
  if (message === CORRUPT_ERASED) await Storage.removeItem(RESET_PENDING);
  return message;
}
/**
 * The saved host, or null. Only launch passes `onReset`: there a row that can't be parsed is removed
 * (then `onReset` says so) so pairing again works. Elsewhere a live pairing may still use its key, so it throws.
 * A row from a newer Ante Mobile (a Box slot this build doesn't know) throws NEWER_PAIRING everywhere and
 * is never removed, nor are any keys.
 */
async function savedHost(onReset?: (message: string) => void): Promise<SavedHost | null> {
  const raw = await Storage.getItem(PAIRING);
  if (raw === null) {
    // Row removal commits a completed reset; only journal retirement may still be pending.
    if (await Storage.getItem(RESET_PENDING) !== null) await Storage.removeItem(RESET_PENDING);
    return null;
  }
  let host: { fingerprint?: unknown; deviceId?: unknown; boxSlot?: unknown } | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") host = parsed;
  } catch {}
  checkSlot(host?.boxSlot);
  if (await Storage.getItem(RESET_PENDING) !== null) {
    if (!onReset || !isFingerprint(host?.fingerprint)) throw new Error(CORRUPT_PARTLY);
    onReset(await resetPairing(host));
    return null;
  }
  if (host && typeof host.fingerprint === "string" && host.fingerprint) {
    try {
      identityKey(host as Desktop); // a bad boxSlot is corrupt too
      return host as SavedHost;
    } catch {}
  }
  if (!onReset) throw new Error("This phone couldn’t read its saved connection. Reopen Ante Mobile, then pair again.");
  onReset(await resetPairing(host));
  return null;
}
const key = (fingerprint: string, kind: string) =>
  `ante.mobile.${fingerprint}.${kind}`;
/** The saved workspace selection, or null when there is none or it can't be read: the owner chooses again. */
function savedSelection(raw: string | null): MobileSelection | null {
  try {
    return raw ? normalizeSelection(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
/** The workspace cached from the last poll, or null when there is none or it can't be read: the next poll replaces it. */
function savedCatalog(raw: string | null): Catalog | null {
  try {
    const value = raw ? readAnteCatalog(JSON.parse(raw)) : null;
    return value ? wellFormedCatalog(value) : null;
  } catch {
    return null;
  }
}
const UNFINISHED_FORGET =
  "This phone hasn’t finished erasing a desktop it forgot, so it can’t restore or pair a desktop yet. Try again in a moment.";
/**
 * Restoring, pairing, forgetting and retrying run one at a time, so a retry never interleaves with a new
 * enrollment and no pairing starts while an erase is in progress.
 */
let lifecycle: Promise<unknown> = Promise.resolve();
function serially<T>(run: () => Promise<T>): Promise<T> {
  const next = lifecycle.then(run, run);
  lifecycle = next.catch(() => {});
  return next;
}
/** The stores "Forget this desktop" erases, as forgetDesktop.ts takes them. */
function forgetStores(): ForgetStores {
  return {
    kv: {
      getAllKeys: () => Storage.getAllKeys(),
      getItem: (name) => Storage.getItem(name),
      setItem: (name, value) => Storage.setItem(name, value),
      removeItem: (name) => Storage.removeItem(name),
    },
    identity: {
      read: target => SecureStore.getItemAsync(identityKey(target)),
      remove: removeIdentity,
    },
    files: backgroundFiles,
    transcripts: transcriptSnapshots,
    close: closeHost,
  };
}
/**
 * Finishes an earlier, unfinished forget before anything is restored or paired. `done` is false while the
 * journal cannot be read or the erase is still unfinished; `result` is set when an erase ran.
 */
async function finishPendingForget(): Promise<{ done: boolean; result?: ForgetResult; message?: string }> {
  const stores = forgetStores();
  const journal = await readJournal(stores.kv);
  if (journal.state === "none") return { done: true };
  if (journal.state === "unreadable") return { done: false, message: UNREADABLE_JOURNAL };
  const result = await eraseDesktopLocally(journal.target, stores);
  return result.erased ? { done: true, result } : { done: false, result, message: UNFINISHED_FORGET };
}
/**
 * Finishes the journaled erase, if any. Nothing pending (finished meanwhile, perhaps followed by a new
 * pairing) touches nothing. A journal that can't be read is not reported as an outcome it can't know:
 * it rejects with the unreadable-journal message.
 */
async function retryPendingForget(): Promise<ForgetResult> {
  const stores = forgetStores();
  const journal = await readJournal(stores.kv);
  if (journal.state === "none") return { left: true, erased: true, failed: [], olderKept: 0 };
  if (journal.state === "unreadable") throw new Error(UNREADABLE_JOURNAL);
  return eraseDesktopLocally(journal.target, stores);
}
/** A new pairing (restored or enrolled) of `fingerprint`: fresh write leases, JS and native. */
async function openPairing(fingerprint: string): Promise<HostLease> {
  const lease = openHost(fingerprint);
  await transcriptSnapshots.open(fingerprint).catch(() => {});
  return lease;
}
type Connection = {
  restoring: boolean;
  pairing: Pairing | null;
  catalog: Catalog;
  selection: MobileSelection | null;
  /** Whether the owner agreed to share with AI providers through this computer; null until they answer. */
  aiConsent: AiConsent;
  /** Agreeing counts only once it is saved. Withdrawing counts at once, and throws if it couldn’t be saved. */
  setAiConsent: (agreed: boolean) => Promise<void>;
  connected: boolean;
  /** `catalog` came from the host since this connection began, not from the copy saved on the phone. */
  reported: boolean;
  working: boolean;
  error: string | null;
  /** When the desktop was first found unreachable since the last good poll. */
  offlineSince: number | null;
  /** The last host change seen: a reconnect to the same desktop process, or a restart of it. */
  hostEvent: { kind: HostEvent; at: number } | null;
  /** Hides the host notice (a reconnect or a restart) before its minute is up. */
  dismissHostEvent: () => void;
  /** Pairs with an invitation or an `ante-mobile://box` code link. */
  pair: (text: string) => Promise<void>;
  /** Only the address of a failed, confirmed attempt. Never persisted. */
  boxRetryHost: string | null;
  /** Only the display details are available until the owner verifies the Box. */
  boxCheck: BoxCheck | null;
  confirmBox: () => Promise<void>;
  refresh: () => Promise<void>;
  select: (selection: MobileSelection) => Promise<void>;
  disconnect: () => Promise<void>;
  /**
   * Leaves the desktop (device.leave) and erases everything kept for it. `erased` is true only once every
   * local step finished and was checked; otherwise the rest is retried (retryForget, the next launch, and
   * before pairing again). `left` says whether the desktop acknowledged the leave.
   */
  forget: () => Promise<ForgetResult>;
  /** Finishes an earlier forget that could not erase everything. Does nothing when none is pending. */
  retryForget: () => Promise<ForgetResult>;
  command: <T>(method: string, params?: object, id?: string) => Promise<T>;
};
const Context = createContext<Connection | null>(null);
export function ConnectionProvider({ children }: { children: ReactNode }) {
  const [restoring, setRestoring] = useState(true);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [catalog, setCatalog] = useState<Catalog>(EMPTY);
  const [selection, setSelection] = useState<MobileSelection | null>(null);
  const [aiConsent, showConsent] = useState<AiConsent>(null);
  // Read by `command`, so a withdrawal applies to the very next request.
  const consent = useRef<AiConsent>(null);
  const consentChoice = useRef(0);
  const consentWrite = useRef<Promise<unknown>>(Promise.resolve());
  const applyConsent = useCallback((value: AiConsent) => {
    consent.current = value;
    showConsent(value);
  }, []);
  const [connected, setConnected] = useState(false);
  const [reported, setReported] = useState(false);
  /** Raised when what the host last said can't be relied on any more; a poll begun before that doesn't count. */
  const reportEpoch = useRef(0);
  const expireReport = useCallback(() => {
    reportEpoch.current++;
    setReported(false);
  }, []);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [boxRetryHost, setBoxRetryHost] = useState<string | null>(null);
  const [boxCheck, setBoxCheck] = useState<BoxCheck | null>(null);
  const pendingBox = useRef<{ value: Pairing; check: BoxCheck } | null>(null);
  const holdBox = useCallback((value: Pairing) => {
    const { name, fingerprint } = value.desktop;
    const check = { name: displayHostName(name), phrase: fingerprintPhrase(fingerprint) };
    pendingBox.current = { value, check };
    setBoxCheck(check);
  }, []);
  const [offlineSince, setOfflineSince] = useState<number | null>(null);
  // Reconnected to the same desktop process, or the desktop restarted (a new boot ID).
  const [hostEvent, setHostEvent] = useState<{ kind: HostEvent; at: number } | null>(null);
  const lastBoot = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!hostEvent) return;
    const timer = setTimeout(() => setHostEvent(null), 60_000);
    return () => clearTimeout(timer);
  }, [hostEvent]);
  const lostContact = useRef(false);
  const active = useRef<Pairing | null>(null);
  const refreshing = useRef(false);
  const lastCatalog = useRef<string | null>(null);
  const pairingNow = useRef(false);
  const keyResetPending = useRef(false);
  const addressWrite = useRef<Promise<void> | null>(null);
  const generation = useRef(0);
  /** Shown instead of no error after a good poll: a pairing's cleanup that only the next launch finishes. */
  const cleanupNotice = useRef<string | null>(null);
  useEffect(() => {
    let disposed = false;
    // No composer holds a file yet.
    clearAttachmentCopies();
    void serially(async () => {
      try {
        // An earlier forget that stopped half way is finished first, and its desktop is never restored.
        // A journal that can't be read blocks restoring as an unfinished erase would.
        const pending = await finishPendingForget();
        if (!pending.done) {
          if (!disposed) setError(pending.message ?? UNFINISHED_FORGET);
          return;
        }
        // Finished now, possibly after the app was closed before the owner saw the outcome: the same
        // note as Forget gives (unconfirmed leave, older items kept, or an inventory it couldn't take).
        const note = pending.result ? forgetOutcomeMessage(pending.result) : null;
        if (note && !disposed) setError(note.body);
        const desktop = await savedHost(message => {
          if (!disposed) setError(message);
        });
        await pruneIdentities(desktop);
        if (disposed || !desktop) return;
        const stored = await SecureStore.getItemAsync(identityKey(desktop));
        if (disposed || !stored) return;
        const identity = parseIdentity(stored);
        if (!identity) {
          // A key that can't be read can't sign, so the pairing is as lost as with a corrupt row:
          // erase its data, then forget the row; the next prune retires the key.
          // Until the journal is durable, the valid-looking row is our only cleanup anchor.
          keyResetPending.current = true;
          const message = await resetPairing(desktop);
          keyResetPending.current = false;
          if (!disposed) setError(message);
          return;
        }
        const value: Pairing = { desktop, identity };
        if (needsBoxCheck(desktop)) {
          holdBox(value);
          return;
        }
        const [chosen, saved, agreement] = await Promise.all([
          Storage.getItem(key(value.desktop.fingerprint, "selection")),
          Storage.getItem(key(value.desktop.fingerprint, "catalog")),
          Storage.getItem(key(value.desktop.fingerprint, "aiConsent")),
        ]);
        if (disposed) return;
        await openPairing(value.desktop.fingerprint);
        if (disposed) return;
        active.current = value;
        applyConsent(savedConsent(agreement, value.desktop.deviceId));
        setPairing(value);
        setSelection(savedSelection(chosen));
        const cached = savedCatalog(saved);
        if (cached) setCatalog(cached);
      } catch (reason) {
        if (!disposed)
          setError(reason instanceof Error && [NEWER_PAIRING, CORRUPT_PARTLY].includes(reason.message)
            ? reason.message
            : "Could not restore the connection. Connect again.");
      } finally {
        if (!disposed) setRestoring(false);
      }
    });
    return () => {
      disposed = true;
    };
  }, [holdBox, applyConsent]);
  const refresh = useCallback(async () => {
    const value = active.current;
    if (!value || refreshing.current) return;
    const version = generation.current;
    const epoch = reportEpoch.current;
    // Writes for this pairing only: refused once it is forgotten or paired again.
    const lease = leaseFor(value.desktop.fingerprint);
    refreshing.current = true;
    // The desktop answered but this phone could not save what it sent: still connected.
    let unsaved = false;
    const list = askList();
    try {
      // The phone describes itself (app version, build, JS bundle); an older desktop ignores it.
      const result = await request<unknown>(value, "workspace.list", { client: clientInfo() });
      if (active.current !== value || version !== generation.current) return;
      const next = readAnteCatalog(result);
      if (!next) throw new Error("Desktop sent an invalid workspace");
      if (next.addresses?.length && !pairingNow.current) {
        const addresses = next.addresses;
        const saving = hostWrite(lease, () => {
          value.desktop.addresses = addresses;
          return Storage.setItem(PAIRING, JSON.stringify(value.desktop));
        });
        if (!saving) return;
        addressWrite.current = saving;
        try {
          await saving;
        } catch {
          unsaved = true;
        } finally {
          addressWrite.current = null;
        }
        if (active.current !== value) return;
      }
      // The poll repeats every few seconds; only a changed workspace is saved
      // and re-rendered.
      const { addresses: _, ...workspace } = next;
      const serialized = JSON.stringify(workspace);
      if (serialized !== lastCatalog.current) {
        const saving = hostWrite(lease, () =>
          Storage.setItem(key(value.desktop.fingerprint, "catalog"), serialized),
        );
        if (!saving) return;
        const saved = await saving.then(() => true, () => false);
        if (active.current !== value) return;
        // Shown either way; one not saved is saved and shown again with the next poll, even if
        // that poll brings back the one saved before it.
        lastCatalog.current = saved ? serialized : null;
        if (!saved) unsaved = true;
        setCatalog((previous) => withUnchanged(previous, wellFormedCatalog(next)));
      }
      // Shown now, changed or not: a pick the desktop made before it was asked for gives way to it, for
      // the sessions it lists (the recent ones: an older session opened from its page may not be).
      listed(list, wellFormedCatalog(next).sessions.map((session) => session.id));
      const event = hostTransition(lastBoot.current, next.host?.bootId, lostContact.current);
      if (event) setHostEvent({ kind: event, at: Date.now() });
      lastBoot.current = next.host?.bootId ?? lastBoot.current;
      lostContact.current = false;
      setConnected(true);
      if (epoch === reportEpoch.current) setReported(true);
      setOfflineSince(null);
      setError([cleanupNotice.current, unsaved ? WORKSPACE_NOT_SAVED : null].filter(Boolean).join(" ") || null);
    } catch (reason) {
      if (active.current === value) {
        lostContact.current = true;
        setConnected(false);
        expireReport();
        setOfflineSince((since) => since ?? Date.now());
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      refreshing.current = false;
    }
  }, [expireReport]);
  useEffect(() => {
    if (!pairing) return;
    // The host may have been replaced while the phone was away. Listen before the loop does, so that its
    // poll on coming back is the one that counts.
    let away = false;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") away = true;
      else if (state === "active" && away) {
        away = false;
        expireReport();
      }
    });
    const stop = startRefreshLoop(refresh, AppState);
    return () => {
      subscription.remove();
      stop();
    };
  }, [pairing, refresh, expireReport]);
  /** Drops the pairing in memory: its polls and pending writes no longer apply. */
  const detach = useCallback(() => {
    generation.current++;
    active.current = null;
    pendingBox.current = null;
    setBoxCheck(null);
    setBoxRetryHost(null);
    cleanupNotice.current = null;
    consentChoice.current++;
    applyConsent(null);
    setPairing(null);
    setConnected(false);
    expireReport();
    setOfflineSince(null);
    setCatalog(EMPTY);
    lastBoot.current = undefined;
    lastCatalog.current = null;
    setSelection(null);
    setError(null);
  }, [expireReport, applyConsent]);
  const activate = useCallback((value: Pairing, selection: MobileSelection | null, agreement: string | null) => {
    generation.current++;
    consentChoice.current++;
    applyConsent(savedConsent(agreement, value.desktop.deviceId));
    pendingBox.current = null;
    active.current = value;
    setBoxCheck(null);
    setPairing(value);
    expireReport();
    setCatalog(EMPTY);
    lastBoot.current = undefined;
    lastCatalog.current = null;
    setSelection(selection);
  }, [expireReport, applyConsent]);
  const confirmBox = useCallback(() => serially(async () => {
    const pending = pendingBox.current;
    // A late tap cannot approve a different check or undo a journaled erase.
    if (!pending || pending.check !== boxCheck) return;
    if ((await readJournal(forgetStores().kv)).state !== "none") throw new Error(UNFINISHED_FORGET);
    const desktop = { ...pending.value.desktop, boxVerified: true };
    const selection = savedSelection(await Storage.getItem(key(desktop.fingerprint, "selection")));
    const agreement = await Storage.getItem(key(desktop.fingerprint, "aiConsent"));
    const row = JSON.stringify(desktop);
    await Storage.setItem(PAIRING, row);
    if (await Storage.getItem(PAIRING) !== row) throw new Error("Couldn’t save verification.");
    await openPairing(desktop.fingerprint);
    activate({ desktop, identity: pending.value.identity }, selection, agreement);
    await refresh();
  }), [activate, boxCheck, refresh]);
  /**
   * Saves an enrollment. Only invitations are ready to use immediately. `dropRow` when `identity`
   * replaces the key the saved row selects (that key no longer reads): the row goes first, so an app killed
   * before the new row is written leaves no row (launch then retires the new key), never the old row with
   * the new key.
   */
  const adopt = useCallback(async (desktop: SavedHost, identity: Identity, dropRow = false) => {
    const value = { desktop, identity };
    // Finish fallible selection reads before switching identities.
    const chosen = await Storage.getItem(key(desktop.fingerprint, "selection"));
    const selection = savedSelection(chosen);
    const agreement = await Storage.getItem(key(desktop.fingerprint, "aiConsent"));
    // The old pairing can't survive a restart without its key. Detached first, its polls can't write its row back.
    if (dropRow) detach();
    // The old host's address refresh writes the same SQLite row. Drain it before switching.
    await addressWrite.current;
    if (dropRow) await Storage.removeItem(PAIRING);
    await saveIdentity(desktop, identity);
    if (needsBoxCheck(desktop)) {
      // The serialized enrollment owns this row. Don't open workspace leases or snapshots yet.
      await Storage.setItem(PAIRING, JSON.stringify(desktop));
      detach();
      holdBox(value);
    } else {
      const lease = await openPairing(desktop.fingerprint);
      const saved = hostWrite(lease, () => Storage.setItem(PAIRING, JSON.stringify(desktop)));
      if (!saved) throw new Error("The pairing changed. Try again.");
      await saved;
      activate(value, selection, agreement);
    }
    // Cleanup is retryable on launch. Keep its notice past the first refresh.
    const pruned = await pruneIdentities(desktop).then(() => true, () => false);
    cleanupNotice.current = pruned ? null : "Reopen Ante Mobile to finish removing the previous phone key.";
    if (!needsBoxCheck(desktop)) await refresh();
  }, [activate, detach, holdBox, refresh]);
  /**
   * Pairs with an Ante Box by its one-time code. The phone makes a new key of its own, and the
   * Box proves it knows the code before anything is kept; a failed try changes nothing here.
   */
  const enrollBox = useCallback(async ({ address, code }: BoxRequest, identity: Identity, current: Desktop | null) => {
    let paired: Partial<Desktop>;
    try {
      paired = await nativeCall<Partial<Desktop>>({ operation: "pairPassphrase", identity, address, code });
    } catch (reason) {
      throw new Error(boxExchangeProblem(reason));
    }
    if (typeof paired.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(paired.fingerprint))
      throw new Error("The Box sent an invalid certificate.");
    // Without an id this pairing could be neither erased nor told apart from a later one, so the word
    // check would leave "Words match" as the only way out.
    if (typeof paired.deviceId !== "string" || !paired.deviceId)
      throw new Error("The Box sent an incomplete reply.");
    const desktop: SavedHost = {
      boxVerified: false,
      name: typeof paired.name === "string" && paired.name ? paired.name : address.host,
      fingerprint: paired.fingerprint,
      boxSlot: current?.fingerprint === paired.fingerprint && current.boxSlot === 0 ? 1 : 0,
      deviceId: paired.deviceId,
      addresses: Array.isArray(paired.addresses) && paired.addresses.length ? paired.addresses : [address],
    };
    await adopt(desktop, identity);
  }, [adopt]);
  const prepareEnrollment = useCallback(async () => {
    if (keyResetPending.current) throw new Error(CORRUPT_PARTLY);
    // Never reuse an identity an unfinished forget still has to erase, nor pair while its journal
    // can't be read.
    const pending = await finishPendingForget();
    if (!pending.done) throw new Error(pending.message ?? UNFINISHED_FORGET);
    const current = await savedHost();
    // A pending row without its key can't resume verification. Allow a fresh enrollment
    // to replace it, but never reuse an unverified identity for an invitation.
    if (current && needsBoxCheck(current) && await SecureStore.getItemAsync(identityKey(current)))
      throw new Error("Verify or forget the Box before pairing again.");
    await pruneIdentities(current);
    cleanupNotice.current = null;
    return current;
  }, []);
  const enrollInvitation = useCallback(async (text: string, current: Desktop | null) => {
    const invitation = parseInvitation(text);
    const existing = current && await SecureStore.getItemAsync(identityKey(current));
    const kept = existing ? parseIdentity(existing) : null;
    // A key that became unreadable (or went missing) since launch is replaced. When the saved row selects
    // that same legacy key, adopt() drops the row before overwriting the key.
    const replacesRowKey = !!current && !kept && current.boxSlot === undefined;
    const identity = kept ?? await nativeCall<Identity>({ operation: "identity" });
    const fingerprint = await nativeCall<string>({
      operation: "fingerprint",
      identity: invitation.identity,
    });
    const proof = await nativeCall<string>({
      operation: "proof",
      identity,
      invitation: fingerprint,
    });
    const desktop = await nativeCall<Desktop>({
      operation: "exchange",
      identity: invitation.identity,
      pin: invitation.fingerprint,
      addresses: invitation.addresses,
      request: {
        version: 1,
        id: "enroll",
        method: "device.enroll",
        params: {
          certificate: identity.certificate,
          proof,
          name: deviceName(),
        },
      },
    });
    // The owner confirmed this fingerprint's words; a reply must not swap in another desktop.
    if (
      desktop.fingerprint !== invitation.fingerprint ||
      typeof desktop.deviceId !== "string" || !desktop.deviceId ||
      typeof desktop.name !== "string"
    )
      throw new Error("The desktop’s reply doesn’t match this invitation. Remove this phone there, then get a new link.");
    // An invitation response cannot pick a local SecureStore slot.
    const addresses = Array.isArray(desktop.addresses) && desktop.addresses.length ? desktop.addresses : invitation.addresses;
    await adopt({ ...desktop, addresses, boxSlot: undefined }, identity, replacesRowKey);
  }, [adopt]);
  const pair = useCallback(async (text: string) => {
    if (pairingNow.current) return;
    pairingNow.current = true;
    setWorking(true);
    setError(null);
    setBoxRetryHost(null);
    const box = isBoxLink(text);
    let retryHost: string | null = null;
    let started = false;
    try {
      const request = box ? parseBoxLink(text) : null;
      if (request) retryHost = boxHost(request.address);
      await serially(async () => {
        if (pendingBox.current) return;
        const current = await prepareEnrollment();
        if (!request) return enrollInvitation(text, current);
        const identity = await nativeCall<Identity>({ operation: "identity" });
        // From here on even a timeout or a failed local save can follow a spent code.
        started = true;
        await enrollBox(request, identity, current);
      });
    } catch (reason) {
      setBoxRetryHost(retryHost);
      setError(box ? boxPairingError(reason, started) : reason instanceof Error ? reason.message : String(reason));
    } finally {
      pairingNow.current = false;
      setWorking(false);
    }
  }, [prepareEnrollment, enrollInvitation, enrollBox]);
  const select = useCallback(async (value: MobileSelection) => {
    const pairing = active.current;
    if (!pairing) return;
    await hostWrite(leaseFor(pairing.desktop.fingerprint), () =>
      Storage.setItem(key(pairing.desktop.fingerprint, "selection"), JSON.stringify(value)),
    );
    if (active.current === pairing) setSelection(value);
  }, []);
  const setAiConsent = useCallback((agreed: boolean) => {
    const pairing = active.current;
    if (!pairing) return Promise.reject(new Error("Connect your computer first."));
    const { fingerprint, deviceId } = pairing.desktop;
    const lease = leaseFor(fingerprint);
    const choice = ++consentChoice.current;
    const current = () => active.current === pairing && choice === consentChoice.current;
    if (!agreed) applyConsent("declined");
    // One write at a time, so the last choice is also the one that stays saved.
    const saving = consentWrite.current.then(async () => {
      if (!current()) return;
      const name = key(fingerprint, "aiConsent");
      const record = consentRecord(deviceId, agreed);
      try {
        const written = hostWrite(lease, async () => {
          await Storage.setItem(name, record);
          if (await Storage.getItem(name) !== record) throw new Error("not saved");
        });
        if (!written) throw new Error("not saved");
        await written;
      } catch {
        if (!current()) return;
        if (agreed) throw new Error("This phone couldn’t save your choice, so nothing is shared. Try again.");
        // An older agreement must not come back at the next launch.
        const removed = await hostWrite(lease, () => Storage.removeItem(name))?.then(() => true, () => false);
        if (!removed) throw new Error("Sharing is off now, but this phone couldn’t save that. Try again, or it may be on after a restart.");
        return;
      }
      if (agreed && current()) applyConsent("agreed");
    });
    consentWrite.current = saving.catch(() => {});
    return saving;
  }, [applyConsent]);
  const disconnect = useCallback(() => serially(async () => {
    const value = active.current;
    if (!value) return;
    if (!savedBeforeClose(value.desktop.fingerprint)) throw new Error(DRAFT_NOT_SAVED);
    detach();
    await closeHost(value.desktop.fingerprint);
    await Storage.removeItem(PAIRING);
    // Older hosts identify a leave by certificate. Retire it before sending
    // the request so a late leave cannot match a replacement enrollment.
    await removeIdentity(value.desktop);
    await pruneIdentities(null);
    void request(value, "device.leave").catch(() => {});
    await Storage.removeItem(key(value.desktop.fingerprint, "catalog"));
  }), [detach]);
  const forget = useCallback(
    () =>
      serially(async (): Promise<ForgetResult> => {
        // A pending identity is available for device.leave, never for workspace requests.
        const value = pendingBox.current?.value ?? active.current;
        // No pairing in memory: only an earlier, journaled erase can be pending; finish that instead of
        // reporting an erase that didn't happen.
        if (!value) return retryPendingForget();
        await pruneIdentities(value.desktop);
        const stores = forgetStores();
        const fingerprint = value.desktop.fingerprint;
        // Recorded before anything is deleted, so an erase that stops half way is finished later.
        // If it cannot be recorded, nothing has been erased and the pairing stays.
        let target = await planForget(stores.kv, value.desktop, JSON.stringify(value.identity));
        try {
          await writeJournal(stores.kv, target);
        } catch {
          throw new Error("Nothing was erased: this phone couldn’t start the erase. Try again.");
        }
        // From here nothing more is written for this desktop, and what is being written finishes first.
        await closeHost(fingerprint);
        forgetCommitMessages(fingerprint);
        // Tell the desktop so it drops this phone; unconfirmed, the phone still erases its side and the
        // owner revokes it on the desktop.
        try {
          await request(value, "device.leave");
          target = { ...target, left: true };
        } catch {}
        detach();
        clearAttachmentCopies();
        return eraseDesktopLocally(target, stores);
      }),
    [detach],
  );
  const retryForget = useCallback(
    () =>
      serially(retryPendingForget),
    [],
  );
  const dismissHostEvent = useCallback(() => setHostEvent(null), []);
  const command = useCallback(
    async <T,>(
      method: string,
      params: object = {},
      id?: string,
    ): Promise<T> => {
      // Refused here, this request never left the phone. The type says so to whoever keeps its ID.
      const value = active.current;
      if (!value) throw new CommandIdentityError("Connect your desktop first", "notConnected");
      // A delayed poll must never repeat its command on a replacement pairing.
      if (value !== pairing) throw new CommandIdentityError("The pairing changed. Check the original desktop before trying again.", "pairingChanged");
      requireAiConsent(consent.current, method, params);
      return request<T>(value, method, params, id);
    },
    [pairing],
  );
  // Every screen reads this; a new object each render would re-render them all.
  const value = useMemo(
    () => ({
      restoring,
      pairing,
      catalog,
      selection,
      aiConsent,
      setAiConsent,
      connected,
      reported,
      working,
      error,
      offlineSince,
      hostEvent,
      dismissHostEvent,
      pair,
      boxRetryHost,
      boxCheck,
      confirmBox,
      refresh,
      select,
      disconnect,
      forget,
      retryForget,
      command,
    }),
    [
      restoring,
      pairing,
      catalog,
      selection,
      aiConsent,
      setAiConsent,
      connected,
      reported,
      working,
      error,
      offlineSince,
      hostEvent,
      dismissHostEvent,
      pair,
      boxRetryHost,
      boxCheck,
      confirmBox,
      refresh,
      select,
      disconnect,
      forget,
      retryForget,
      command,
    ],
  );
  return <Context value={value}>{children}</Context>;
}
/**
 * The new catalog, keeping the projects, antes and sessions that did not
 * change as they were, so rows memoized on them skip re-rendering.
 */
function withUnchanged(previous: Catalog, next: Catalog): Catalog {
  return {
    ...next,
    projects: sameItems(previous.projects, next.projects),
    antes: sameItems(previous.antes, next.antes),
    sessions: sameItems(previous.sessions, next.sessions),
  };
}
function sameItems<T extends { id: string }>(previous: T[], next: T[]): T[] {
  const known = new Map(previous.map((item) => [item.id, item]));
  const merged = next.map((item) => {
    const before = known.get(item.id);
    return before && JSON.stringify(before) === JSON.stringify(item) ? before : item;
  });
  return merged.length === previous.length && merged.every((item, i) => item === previous[i])
    ? previous
    : merged;
}
export function useConnection() {
  const value = use(Context);
  if (!value) throw new Error("ConnectionProvider is missing");
  return value;
}
export type Conversation = {
  id: string;
  messages: Message[];
  /** Missing from desktops that predate turn-shaped transcripts. */
  turns?: Turn[];
  busy: boolean;
  /** What the agent waits on the user to answer; absent from an older desktop. */
  question?: QuestionPrompt | null;
  usageLimit?: UsageLimitState | null;
};

/** What the desktop lists this phone as, e.g. "Nick's iPhone". */
function deviceName() {
  return (
    Constants.deviceName?.trim() || (Platform.OS === "ios" ? "iPhone" : "Phone")
  );
}
