import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { isSaveRefused, isWritingSession, refuseSaves, tellOpenChats } from "../data/sessionStore";
import { unsavedChat, unsavedChats, watchHeld } from "./unsavedChats";
import type { QueuedMessage } from "./session";

/**
 * A chat is live in one window at a time: two copies would overwrite each
 * other's transcript. The backend keeps the list (`window_owner.rs`).
 */
export const SESSION_CLAIMED_EVENT = "workspace_session_claimed";

let openIds: () => string[] = () => [];
let reported: string[] = [];
/** Not before the first report: until then the backend has what this window held before a reload. */
let reporting = false;
let recheck: ReturnType<typeof setTimeout> | undefined;
/** How many callers are opening each chat. */
const opening = new Map<string, number>();
const restoring = new Set<string>();

/** One message at a time, so an older list never lands after a newer one. */
let sent: Promise<unknown> = Promise.resolve();
function inOrder<T>(send: () => Promise<T>): Promise<T> {
  const run = sent.then(send);
  sent = run.catch(() => undefined);
  return run;
}

const RECHECK_MS = 250;

/**
 * What is open now, and every chat with something unsaved, whether it was ever open here or not: its newest copy
 * is only in this window, and a later save of it would replace what another window saved in between.
 */
function heldIds(): string[] {
  const ids = new Set(openIds());
  for (const { id } of unsavedChats()) if (!isSaveRefused(id)) ids.add(id);
  for (const id of reported) if (!isSaveRefused(id) && isWritingSession(id)) ids.add(id);
  return [...ids];
}

watchHeld((id) => {
  if (reporting && !reported.includes(id)) void sendReport();
});

/** Another window took this chat. If something of it is unsaved here all the same, that is not saved over theirs. */
export function noteClaimedElsewhere(id: string): void {
  if (unsavedChat(id)) refuseSaves(id);
}

function sendReport(): Promise<void> {
  return inOrder(async () => {
    reported = heldIds();
    recheckUnsaved();
    await invoke("workspace_set_open_sessions", { sessionIds: reported }).catch(() => undefined);
  });
}

/** Lets go of a closed chat once its last save is through. */
function recheckUnsaved(): void {
  clearTimeout(recheck);
  const open = new Set(openIds());
  if (reported.every((id) => open.has(id))) return;
  recheck = setTimeout(() => {
    if (heldIds().length === reported.length) recheckUnsaved();
    else void sendReport();
  }, RECHECK_MS);
}

/** The chats this window holds in memory. Call it whenever they change. `kept`: read or closed, and opened from memory. */
export async function reportOpenSessions(ids: () => string[], kept: (id: string) => boolean = () => false): Promise<void> {
  openIds = ids;
  tellOpenChats((id) => openIds().includes(id) || kept(id));
  reporting = true;
  await sendReport();
  for (const id of restoring) void endClaim(id);
  restoring.clear();
}

/** False only when another live window has the chat. */
async function claim(sessionId: string): Promise<boolean> {
  const claimed = await invoke<boolean>("workspace_claim_session", { sessionId }).catch(() => true);
  return claimed !== false;
}

function endClaim(sessionId: string): Promise<void> {
  return inOrder(async () => {
    if (opening.has(sessionId)) return;
    await invoke("workspace_end_claim", { sessionId }).catch(() => undefined);
  });
}

/** Takes a chat the last run left open, until the workspace first reports it. */
export async function claimForRestore(sessionId: string): Promise<boolean> {
  if (!(await claim(sessionId))) return false;
  restoring.add(sessionId);
  return true;
}

/**
 * Runs `open` while no other window can have the chat: load it in there, not
 * before, or it may miss what the window that just closed it saved last. The
 * claim ends when `open` is done and what this window has open is reported.
 * Null when another window has the chat.
 */
export async function withSessionClaim<T>(
  sessionId: string,
  open: () => Promise<T>,
): Promise<T | null> {
  opening.set(sessionId, (opening.get(sessionId) ?? 0) + 1);
  try {
    return (await inOrder(() => claim(sessionId))) ? await open() : null;
  } finally {
    const others = opening.get(sessionId)! - 1;
    if (others > 0) opening.set(sessionId, others);
    else {
      opening.delete(sessionId);
      void sendReport();
      void endClaim(sessionId);
    }
  }
}

export async function isOpenInAnotherWindow(sessionId: string): Promise<boolean> {
  return (await invoke<boolean>("workspace_session_elsewhere", { sessionId }).catch(() => false)) === true;
}

/**
 * Reads a chat ahead of opening it. Null while another window has it: that
 * window goes on writing, so a copy kept here would later overwrite its turns.
 */
export async function loadUnlessElsewhere<T>(sessionId: string, load: () => Promise<T | null>): Promise<T | null> {
  if (await isOpenInAnotherWindow(sessionId)) return null;
  const loaded = await load();
  return (await isOpenInAnotherWindow(sessionId)) ? null : loaded;
}

/** Shows the chat in the window that has it. False when no other window does. */
export async function revealInOtherWindow(sessionId: string): Promise<boolean> {
  return (await invoke<boolean>("workspace_reveal_session", { sessionId }).catch(() => false)) === true;
}

export const ANTE_REPORT_EVENT = "workspace_ante_report";
export type ForwardedAnteReport = { anteId: string; message: QueuedMessage };

/**
 * Hands a report to the window that has the Ante's chat open; the others
 * ignore it. The message keeps its origin, so a phone's stays a phone's.
 */
export async function forwardAnteReport(anteId: string, message: QueuedMessage): Promise<void> {
  if (!(await isOpenInAnotherWindow(anteId))) return;
  const report: ForwardedAnteReport = { anteId, message };
  await emit(ANTE_REPORT_EVENT, report).catch(console.error);
}
