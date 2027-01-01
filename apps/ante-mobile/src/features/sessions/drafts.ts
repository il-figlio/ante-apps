import Storage from "expo-sqlite/kv-store";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Alert, AppState } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { hostKey } from "@/features/connection/hostKeys";
import { hostWriteSync, isLive, leaseFor, onHostClosed, onSaveBeforeClose, type HostLease } from "@/features/connection/hostWrites";
import type { Attachment } from "./attachments";

/**
 * What the user has written and not yet sent, per paired host and conversation (or `project:<id>` for a
 * new session). The text is saved on the phone under the host's own keys, so "Forget" erases it and no
 * other host sees it. Attachments are kept in memory only: they outlive the screen, not the app. Only
 * how many there were is saved, so the draft can say so when it opens again.
 *
 * A message being sent stays in the draft (`sending`) until the host confirms it. One that fails, or
 * whose reply is lost, is kept apart (`kept`), with its own text, quote, attachments and command ID,
 * until it is sent again, put back into the field, or the phone learns the desktop has it. It is never
 * joined to the draft by itself. What the desktop says became of a command ID (`settleKept`) applies to
 * every copy under it, kept or being sent, and is saved at once.
 *
 * Storage that fails is tried again until it works. What it could not read is never written over: it
 * joins what was written meanwhile first.
 */
export type KeptMessage = {
  /** As written, without its quote. */
  text: string;
  quote: string | null;
  /** Held in memory only: `fileCount` says how many it had. */
  files: Attachment[];
  fileCount: number;
  /** The command ID it went out under, once it had one. */
  id: string | null;
  /** `unconfirmed`: it may have arrived. `notSent`: the phone knows it didn't. */
  outcome: "unconfirmed" | "notSent";
  /** Why it wasn't sent, in memory only. */
  reason?: string;
  /** An earlier build put it into the draft's text: it can't be sent again exactly as it was. */
  merged?: true;
  /** It may have arrived, and can no longer go under the ID it went out under. */
  stale?: true;
  /** For a new session: what it was to start with (the composer's `startsWith`). */
  startsWith?: string;
  /** Not a message: a saved draft, as it was stored, that could not be read in full. */
  damaged?: true;
};
export type Draft = {
  text: string;
  files: Attachment[];
  /** An Ante's message being replied to, quoted over the text when it is sent. */
  quote: string | null;
  /**
   * `sent` once it may have gone out: it has a command ID, or an earlier try of it may have arrived.
   * Before that, it was not sent.
   */
  sending: {
    text: string; files: Attachment[]; quote: string | null; id: string | null; sent: boolean;
    startsWith?: string;
    /** Which try this is, in memory only: a later one may have taken its place. */
    attempt?: number;
  } | null;
  /** Picks still being prepared. */
  preparing: number;
  kept: KeptMessage[];
  /** Attachments the draft held when the app was closed, which were not kept. */
  droppedFiles: number;
};
type SavedKept = { text?: unknown; quote?: unknown; files?: unknown; id?: unknown; outcome?: unknown; merged?: unknown; stale?: unknown; startsWith?: unknown; damaged?: unknown };
type Saved = {
  text?: unknown;
  quote?: unknown;
  files?: unknown;
  sending?: { text?: unknown; files?: unknown; quote?: unknown; id?: unknown; sent?: unknown; startsWith?: unknown } | null;
  kept?: unknown;
  /** Earlier builds: a message nothing confirmed, already put into `text`. */
  interrupted?: { files?: unknown } | null;
};

const EMPTY: Draft = { text: "", files: [], quote: null, sending: null, preparing: 0, kept: [], droppedFiles: 0 };
const count = (value: unknown) => (typeof value === "number" && value > 0 ? value : 0);
const textOr = (value: unknown, fallback: string | null) => (typeof value === "string" ? value : fallback);
/** How long typing pauses before it is saved. */
const SAVE_MS = 300;
/** How long after storage failed it is tried again. */
const RETRY_MS = 3000;

export const draftKey = (host: string, conversation: string) => hostKey(host, `draft.${conversation}`);

/** Two texts as one message, the earlier first; neither is ever dropped. */
export const joinTexts = (first: string, second: string) =>
  [first, second].filter((text) => text.trim()).join("\n\n");

/**
 * Whether a kept message can go again exactly as it went: with all it had, and, once it may have
 * arrived, under the command ID it went out under.
 */
export const sendsAsBefore = (message: KeptMessage) =>
  !message.merged && !message.stale && !message.damaged && message.files.length === message.fileCount &&
  (message.outcome === "notSent" || message.id !== null);

/**
 * Whether it would start a session with other settings (mode, model, account, worktree) than it was
 * written for. One that may have arrived is held to them by its command ID instead.
 */
export const startsOtherwise = (message: KeptMessage, startsWith: string | undefined) =>
  startsWith !== undefined && message.outcome === "notSent" && message.startsWith !== startsWith;

/** A draft read late, with what was written before it could be. Neither text goes into the other. */
function joinDrafts(saved: Draft, now: Draft): Draft {
  if (!saved.text && !saved.quote && !saved.droppedFiles) return { ...now, kept: [...saved.kept, ...now.kept] };
  if (!now.text && !now.quote && !now.files.length && !now.preparing)
    return { ...now, text: saved.text, quote: saved.quote, droppedFiles: saved.droppedFiles, kept: [...saved.kept, ...now.kept] };
  const earlier: KeptMessage = {
    text: saved.text, quote: saved.quote, files: [], fileCount: saved.droppedFiles, id: null, outcome: "notSent",
    reason: "This is your earlier draft. It could not be read at first.",
  };
  return { ...now, kept: [...saved.kept, earlier, ...now.kept] };
}

type Change = (draft: Draft) => Partial<Draft>;
/** Both throw when storage fails. `read` is there when it failed as the draft was opened. */
type Disk = { read?: () => Draft; save: (draft: Draft) => void };

function createDraft(initial: Draft, disk?: Disk) {
  let current = initial;
  let unread = disk?.read;
  let unsaved = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** For what is on disk, once it is read. */
  const waiting: Change[] = [];
  const listeners = new Set<() => void>();
  const tell = () => listeners.forEach((listener) => listener());
  const flush = (): boolean => {
    clearTimeout(timer);
    timer = undefined;
    if (!disk || (!unread && !unsaved)) return true;
    try {
      if (unread) {
        let saved = unread();
        unread = undefined;
        for (const change of waiting.splice(0)) {
          saved = { ...saved, ...change(saved) };
          unsaved = true;
        }
        current = joinDrafts(saved, current);
        tell();
      }
      if (unsaved) disk.save(current);
      unsaved = false;
      failures = 0;
      return true;
    } catch {
      timer = setTimeout(flush, RETRY_MS);
      // Once is over before anyone could act on it.
      if (++failures === 2)
        Alert.alert(
          "Draft not saved",
          "This iPhone could not read or save your draft. Ante keeps trying. What you write now stays while the app is open, but could be lost if it closes. Check that the iPhone has free storage.",
        );
      return false;
    }
  };
  if (unread) timer = setTimeout(flush, RETRY_MS);
  return {
    get: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Always against the current draft, so a slow caller can't bring back what was sent or removed. */
    update(change: Change) {
      current = { ...current, ...change(current) };
      if (disk) {
        unsaved = true;
        timer ??= setTimeout(flush, SAVE_MS);
      }
      tell();
    },
    /** `change` for what could not be read yet too. Leaves alone what it doesn't concern. */
    updateSaved(change: Change) {
      if (unread) waiting.push(change);
    },
    /** Saves now. False when the phone could not. */
    flush,
  };
}
export type DraftStore = ReturnType<typeof createDraft>;

const open = new Map<string, { lease: HostLease; store: DraftStore }>();
onSaveBeforeClose((host) =>
  [...open.values()].filter((entry) => entry.lease.host === host).map((entry) => entry.store.flush()).every(Boolean));
onHostClosed((host) => {
  for (const [key, entry] of open) if (entry.lease.host === host) open.delete(key);
});

function readKept(value: unknown): KeptMessage[] {
  if (!Array.isArray(value)) return [];
  return (value as SavedKept[]).flatMap((entry) =>
    entry && typeof entry.text === "string"
      ? [{
          text: entry.text,
          quote: textOr(entry.quote, null),
          files: [],
          fileCount: count(entry.files),
          id: textOr(entry.id, null),
          outcome: entry.outcome === "notSent" ? "notSent" as const : "unconfirmed" as const,
          ...(entry.merged === true ? { merged: true as const } : {}),
          ...(entry.stale === true ? { stale: true as const } : {}),
          ...(typeof entry.startsWith === "string" ? { startsWith: entry.startsWith } : {}),
          ...(entry.damaged === true ? { damaged: true as const } : {}),
        }]
      : []);
}

/** A saved draft as it was stored. What could not be read from it can still be copied from here. */
const damagedCard = (raw: string): KeptMessage =>
  ({ text: raw, quote: null, files: [], fileCount: 0, id: null, outcome: "notSent", damaged: true });

/** Whether every text in it can be read. A part that can't would be gone with the next save. */
function readable(saved: Saved): boolean {
  const textOrNone = (value: unknown) => value === undefined || value === null || typeof value === "string";
  const message = (value: unknown) => {
    const entry = value as SavedKept | null;
    return typeof entry === "object" && typeof entry?.text === "string" && textOrNone(entry.quote) && textOrNone(entry.id);
  };
  return textOrNone(saved.text) && textOrNone(saved.quote) &&
    (saved.sending === undefined || saved.sending === null || message(saved.sending)) &&
    (saved.kept === undefined || (Array.isArray(saved.kept) && saved.kept.every(message)));
}

/** Throws when storage can't be read: that is not the same as no draft. */
function read(key: string): Draft {
  const raw = Storage.getItemSync(key);
  if (!raw) return EMPTY;
  try {
    const saved = JSON.parse(raw) as Saved | null;
    if (typeof saved !== "object" || Array.isArray(saved)) throw new Error("not a draft");
    let text = textOr(saved?.text, "")!;
    let quote = textOr(saved?.quote, null);
    const kept = readKept(saved?.kept);
    if (saved && !readable(saved)) kept.unshift(damagedCard(raw));
    // An earlier build put a message nothing confirmed back into the text: it is kept apart, as a whole.
    if (saved?.interrupted && (text.trim() || saved.interrupted.files)) {
      kept.push({ text, quote, files: [], fileCount: count(saved.interrupted.files), id: null, outcome: "unconfirmed", merged: true });
      text = "";
      quote = null;
    }
    const sending = saved?.sending;
    if (typeof sending?.text === "string") {
      // The app was closed on it. One that never went out says so; an earlier build didn't tell, so it may have.
      kept.push({
        text: sending.text,
        quote: textOr(sending.quote, null),
        files: [],
        fileCount: count(sending.files),
        id: textOr(sending.id, null),
        outcome: sending.sent === false ? "notSent" : "unconfirmed",
        ...(typeof sending.startsWith === "string" ? { startsWith: sending.startsWith } : {}),
      });
    }
    return { ...EMPTY, text, quote, kept, droppedFiles: count(saved?.files) };
  } catch {
    // Damaged: what is there stays on its own card, since the next save replaces the record.
    return { ...EMPTY, kept: [damagedCard(raw)] };
  }
}

function openDraft(lease: HostLease, conversation: string): DraftStore {
  const key = draftKey(lease.host, conversation);
  const known = open.get(key);
  if (known) {
    // The same host, paired again without being forgotten.
    if (!isLive(known.lease)) known.lease = lease;
    return known.store;
  }
  let saved: Draft | null = null;
  try {
    saved = read(key);
  } catch {
    // Read again before anything is written.
  }
  const entry: { lease: HostLease; store: DraftStore } = {
    lease,
    store: createDraft(saved ?? EMPTY, {
      // Nothing to read once the host is forgotten.
      ...(saved ? {} : { read: () => (isLive(entry.lease) ? read(key) : EMPTY) }),
      save: ({ text, quote, files, droppedFiles, sending, kept }) => {
        // Refused once the host is forgotten.
        hostWriteSync(entry.lease, () => {
          // How many attachments, never what they hold. Not yet told counts as still held.
          const held = files.length + droppedFiles;
          if (text || quote || held || sending || kept.length)
            Storage.setItemSync(key, JSON.stringify({
              text,
              ...(quote ? { quote } : {}),
              ...(held ? { files: held } : {}),
              ...(kept.length
                ? { kept: kept.map((message) => ({
                    text: message.text,
                    ...(message.quote ? { quote: message.quote } : {}),
                    files: message.fileCount,
                    ...(message.id ? { id: message.id } : {}),
                    outcome: message.outcome,
                    ...(message.merged ? { merged: true } : {}),
                    ...(message.stale ? { stale: true } : {}),
                    ...(message.startsWith ? { startsWith: message.startsWith } : {}),
                    ...(message.damaged ? { damaged: true } : {}),
                  })) }
                : {}),
              ...(sending
                ? { sending: { text: sending.text, files: sending.files.length, ...(sending.quote ? { quote: sending.quote } : {}), id: sending.id, sent: sending.sent, ...(sending.startsWith ? { startsWith: sending.startsWith } : {}) } }
                : {}),
            }));
          else Storage.removeItemSync(key);
        });
      },
    }),
  };
  open.set(key, entry);
  return entry.store;
}

/**
 * What the desktop said became of the command sent under `id`, for every copy of it in the draft,
 * kept or being sent: `arrived`, they go; `notRun`, they were not sent, and may go under a new ID.
 * Saved at once, so a relaunch does not bring them back.
 */
export function settleKept(host: string, conversation: string, id: string, proof: "arrived" | "notRun") {
  const lease = leaseFor(host);
  if (!lease) return;
  const store = openDraft(lease, conversation);
  const { kept, sending } = store.get();
  const change = (current: Draft): Partial<Draft> => {
    const mine = current.sending?.id === id;
    return proof === "arrived"
      ? { kept: current.kept.filter((message) => message.id !== id), ...(mine ? { sending: null } : {}) }
      : {
          kept: current.kept.map((message) => message.id === id
            ? { text: message.text, quote: message.quote, files: message.files, fileCount: message.fileCount, id: null, outcome: "notSent" as const, reason: NEVER_RAN, ...(message.startsWith ? { startsWith: message.startsWith } : {}) }
            : message),
          ...(mine ? { sending: { ...current.sending!, id: null, sent: false } } : {}),
        };
  };
  store.updateSaved(change);
  if (kept.some((message) => message.id === id) || sending?.id === id) store.update(change);
  store.flush();
}
const NEVER_RAN = "It never ran.";

/** The draft for `conversation` on the paired host; one of this screen's own without either. */
export function useDraft(conversation: string | undefined): [Draft, DraftStore] {
  const { pairing } = useConnection();
  const [own] = useState(() => createDraft(EMPTY));
  const store = useMemo(() => {
    const lease = leaseFor(pairing?.desktop.fingerprint);
    return lease && conversation ? openDraft(lease, conversation) : own;
  }, [pairing, conversation, own]);
  useEffect(() => {
    const app = AppState.addEventListener("change", (state) => {
      if (state !== "active") store.flush();
    });
    return () => {
      app.remove();
      store.flush();
    };
  }, [store]);
  return [useSyncExternalStore(store.subscribe, store.get), store];
}

/** Whether messages kept for `conversation` show above its field, without following the rest of its draft. */
export function useHasKept(conversation: string | undefined): boolean {
  const { pairing } = useConnection();
  const store = useMemo(() => {
    const lease = leaseFor(pairing?.desktop.fingerprint);
    return lease && conversation ? openDraft(lease, conversation) : null;
  }, [pairing, conversation]);
  return useSyncExternalStore(store?.subscribe ?? NO_DRAFT, () => !!store?.get().kept.length);
}
const NO_DRAFT = () => () => {};

/** Tests only: what closing the app does to the drafts in memory. */
export function dropDraftsForTests() {
  open.clear();
}
