import { invoke } from "@tauri-apps/api/core";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  bindHarnessSession,
  forgetHarnessSession,
  isLiveHarness,
} from "../../integrations/harness/core/registry";
import {
  closeWindowMessage,
  hasInFlightSessions,
  inFlightRefs,
  isInFlightSession,
  continuesAlone,
  canAutoContinue,
  markTurnInterrupted,
  quitMessage,
  unsentText,
  workspaceFromResumed,
  type ResumedWorkspace,
} from "../../features/sessions/model/inFlight";
import { leafIds, type WorkspaceTab } from "../../features/workspace/model/layout";
import { killPty } from "../../platform/tauri/pty";
import {
  projectTerminalFileIds,
  type DockSide,
  type ProjectTerminalDock,
} from "../../features/projects/model/projectTerminal";
import { sessionDisplayTitle, sessionWorkCwd, startsTurn, type Session } from "../../features/sessions/model/session";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";
import {
  isDeletedChat,
  getSession,
  holdWorkspaceSaves,
  keepDamagedSnapshot,
  listSessionsByProject,
  loadBootRecords,
  replaceInFlightSessions,
  saveChat,
  saveWorkspaceSnapshot,
  settleSaves,
  shouldPersistSession,
  upsertSession,
  type BootRecords,
  type SessionSummary,
} from "../../features/sessions/data/sessionStore";
import { errorText } from "../../features/sessions/model/saveHealth";
import { refusedChat } from "../../features/sessions/model/refusedChats";
import { unsavedChat } from "../../features/sessions/model/unsavedChats";
import { setReloadHandler } from "../../shared/lib/reload";
import { claimForRestore } from "../../features/sessions/model/windowSessions";
import { fileWritesSettled } from "../../features/files/model/fileWrites";
import { unsentDrafts } from "../../features/sessions/model/unsentDrafts";
import { flushPendingSaves, unsavedTexts } from "../../shared/lib/pendingSaves";
import { editCount } from "../../features/files/model/editorDrafts";
import { giveInputBack, holdInput } from "./holdInput";
import {
  collectWorkspaceSnapshot,
  hydrateWorkspaceSnapshot,
  withoutSessions,
  isDamagedSnapshot,
  mergeWorkspaceSnapshots,
} from "../../features/workspace/model/workspaceSnapshot";
import { loadWindowTransfer } from "./windowTransferBootstrap";
import type { WindowTransferPayload } from "./windowTransfer";
import { lastProjectPath, normalizeProjectPath, sameProjectPath } from "../../features/projects/model/recents";
import type { ProjectReturnMemory } from "../../features/projects/model/projectReturn";

export type { ResumedWorkspace };
export { hasInFlightSessions };

export type BootWorkspace = {
  windowTransfer: WindowTransferPayload | null;
  resumed: ResumedWorkspace | null;
  /** Opened beside a live window, so nothing global is reopened here. */
  fresh: boolean;
  /** Sidebar rows listed before first paint, so the rail is not empty. */
  history: SessionSummary[];
  historyCwd: string | null;
};

let resumedPromise: Promise<ResumedWorkspace | null> | null = null;
let bootPromise: Promise<BootWorkspace> | null = null;
let quitting = false;
let closing = false;
let freshWindow = false;
/** The newest quit question; an older one still queued is not worth asking. */
let latestQuit = 0;
let dialogs: Promise<unknown> = Promise.resolve();
let bootingResumed: ResumedWorkspace | null = null;
let liveWorkspace: {
  sessions: () => Session[];
  tabs: () => WorkspaceTab[];
  activeTabId: () => string;
  projectCwd: () => string;
  projectTerminals: () => ProjectTerminalDock[];
  projectReturnMemory: () => ProjectReturnMemory;
  lastDockSide: () => DockSide | null;
  keepTab?: (tab: WorkspaceTab) => boolean;
  unsavedFiles: () => number;
  /** Ends a turn as Stop does. */
  stopTurn: (sessionId: string) => void;
  flush: () => void;
} | null = null;

export function isAppQuitting(): boolean {
  return quitting;
}

export function setQuitWorkspace(
  sessions: () => Session[],
  tabs: () => WorkspaceTab[],
  activeTabId: () => string,
  projectCwd: () => string,
  projectTerminals: () => ProjectTerminalDock[],
  projectReturnMemory: () => ProjectReturnMemory,
  flush: () => void,
  lastDockSide: () => DockSide | null = () => null,
  keepTab?: (tab: WorkspaceTab) => boolean,
  unsavedFiles: () => number = () => 0,
  stopTurn: (sessionId: string) => void = () => undefined,
): () => void {
  liveWorkspace = {
    sessions,
    tabs,
    activeTabId,
    projectCwd,
    projectTerminals,
    projectReturnMemory,
    lastDockSide,
    keepTab,
    unsavedFiles,
    stopTurn,
    flush,
  };
  bootingResumed = null;
  return () => {
    if (liveWorkspace?.sessions === sessions) liveWorkspace = null;
  };
}

/** One dialog at a time: a second one would hide behind the first. */
function oneDialog<T>(show: () => Promise<T>): Promise<T> {
  const run = dialogs.then(show);
  dialogs = run.catch(() => undefined);
  return run;
}

function confirmDialog(text: string, okLabel: string): Promise<boolean> {
  return ask(text, { title: "Ante Desktop", kind: "warning", okLabel });
}

/**
 * Everything this window holds, on disk. The one way to leave it: quit, logout, an update, closing the window and
 * Reload all come here. Tries all of it, waits for what is under way, then rejects with what is still not saved.
 */
async function saveLiveWorkspace(mode: "quit" | "reload" = "quit"): Promise<void> {
  if (!liveWorkspace) return settleSaves();
  liveWorkspace.flush();
  const workspace = liveWorkspace;
  // As they are at each step: they go on while they are saved.
  const sessions = () => workspace.sessions();
  const persist = () =>
    persistQuitState(
      sessions(),
      workspace.tabs(),
      workspace.activeTabId(),
      workspace.projectCwd(),
      workspace.projectReturnMemory(),
      mode,
      workspace.projectTerminals(),
      workspace.lastDockSide() ?? undefined,
      workspace.keepTab,
    );
  const settle = () => settleSaves(new Set(sessions().map((session) => session.id)));
  const refused = () => sessions().filter((session) => refusedChat(session.id)).length;
  // In this order: a flush puts an open edit of a waiting message in its chat before the chats are read.
  let results = await Promise.allSettled([flushPendingSaves(), persist(), fileWritesSettled()]);
  const before = refused();
  const [settled] = await Promise.allSettled([settle()]);
  if (refused() > before) {
    // A second try was refused: that chat is not to go on by itself, and what was written says that it does.
    workspace.flush();
    results = [results[0], ...(await Promise.allSettled([persist()])), results[2]];
    await settle();
  } else if (settled.status === "rejected") throw settled.reason;
  throwFirstFailure(results);
}

function throwFirstFailure(results: PromiseSettledResult<unknown>[]): void {
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** A save that takes longer is asked about. Rust gives every window as long before a quit (`COMMIT_TIMEOUT`). */
const SAVE_LIMIT_MS = 10_000;

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("this window is still saving")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** What there was when a question about this window was asked. */
type Asked = {
  edits: number;
  turns: ReadonlySet<string>;
  /** What is typed in chats and not sent. */
  drafts: ReadonlySet<string>;
  /** Texts that wait for their save, only when the question named them. */
  texts?: ReadonlySet<string>;
};

/** What was typed or attached in this window's chats and never sent. Nothing saves it. */
const typedNow = (): Set<string> => unsentDrafts(new Set(liveWorkspace?.sessions().map(({ id }) => id)), isDeletedChat);

function askedNow(): Asked {
  return { edits: editCount(), turns: new Set(runningTurns().map(turnKey)), drafts: typedNow() };
}

/** The same, for a question that has the text of `changedSince` in it. */
const namedNow = (): Asked => ({ ...askedNow(), texts: new Set(unsavedTexts().keys()) });

/** Rust waits 2 seconds for the last look (`POLL_TIMEOUT`), and quits without a window that is silent. */
const LAST_SAVE_MS = 1_500;

/** Saves what was written since the question. What cannot be saved is found by `changedSince`. */
async function saveNewTexts(asked: Asked | undefined): Promise<void> {
  if ([...unsavedTexts().keys()].every((text) => asked?.texts?.has(text))) return;
  const before = new Set(liveWorkspace?.sessions());
  const flushed = flushPendingSaves();
  // A flush puts an open edit of a waiting message in its chat, at once. That chat is saved here: its own save may
  // wait for a timer, and the window goes right after this.
  const sessions = liveWorkspace?.sessions() ?? [];
  const interrupted = new Set(liveWorkspace ? inFlightRefs(sessions, liveWorkspace.tabs()).map((ref) => ref.sessionId) : []);
  const chats = sessions.filter((session) => !before.has(session) && shouldPersistSession(session));
  const saves = chats.map((session) => saveChat(session, asLeft(session, interrupted)).catch(() => undefined));
  await within(
    Promise.all([flushed, ...saves]).then(() => settleSaves(new Set(sessions.map(({ id }) => id)))),
    LAST_SAVE_MS,
  ).catch(() => undefined);
}

/**
 * Every running turn, not just the resumable ones `inFlightRefs` keeps: an Inbox Ask still counts as work nobody
 * agreed to throw away.
 */
function runningTurns(): Session[] {
  return liveWorkspace?.sessions().filter(isInFlightSession) ?? [];
}

/** Every problem in one question: what it does not name was not agreed to. Null when there is none. */
const allOf = (...problems: (string | null)[]): string | null => problems.filter(Boolean).join("; ") || null;

/**
 * All that began or was edited after the question about this window, which did not cover it. The answer to a question
 * that has this text covers everything up to now, so nothing may be left out here.
 */
function changedSince(asked: Asked | undefined): string | null {
  const began = runningTurns().filter((session) => !asked?.turns.has(turnKey(session)));
  const unsaved = liveWorkspace?.unsavedFiles() ?? 0;
  const typed = [...typedNow()].filter((draft) => !asked?.drafts.has(draft)).length;
  return allOf(
    began.length === 0
      ? null
      : began.length === 1
        ? `“${sessionDisplayTitle(began[0].title, began[0].harness)}” started working meanwhile and would stop`
        : `${began.length} chats started working meanwhile and would stop`,
    unsaved === 0 || editCount() === asked?.edits
      ? null
      : unsaved === 1
        ? "a file has changes that are not saved"
        : `${unsaved} files have changes that are not saved`,
    typed === 0 ? null : `what you typed or attached in ${typed === 1 ? "1 chat or form" : `${typed} chats or forms`} was not sent or saved`,
    ...[...new Set([...unsavedTexts()].flatMap(([text, what]) => (asked?.texts?.has(text) ? [] : [what])))].map(
      (what) => `${what} has changes that are not saved`,
    ),
  );
}

/**
 * The last save before this window goes, with the input held from its start. True when all is saved, or the person
 * agreed to lose the rest: the input then stays held until the window is gone.
 */
async function savedOrAgreed(mode: "quit" | "reload", asked: Asked, agree: (problem: string) => Promise<boolean>): Promise<boolean> {
  for (let save = true; ; ) {
    holdInput();
    const error = save ? await within(saveLiveWorkspace(mode), SAVE_LIMIT_MS).then(() => null, errorText) : null;
    if (!save) await saveNewTexts(asked);
    const problem = allOf(error, changedSince(asked));
    if (problem === null) return true;
    giveInputBack();
    asked = namedNow();
    if (!(await agree(problem))) return false;
    if (error !== null) save = false;
  }
}

/** What there was when this window last said for a quit what it has. */
let polled: Asked | undefined;

/** What this window last reported as new. Only a question that names it makes it something the person agreed to. */
let reported: Asked | undefined;

/** What the question about quitting did not cover. */
function startedSincePolled(): string | null {
  liveWorkspace?.flush();
  const late = changedSince(polled);
  reported = late ? namedNow() : undefined;
  return late;
}

/**
 * Persist this window for a quit the coordinator has already confirmed.
 * Exiting is `confirm_quit`'s job, once every window has reported ready.
 */
export async function handleQuitRequested(): Promise<void> {
  const booted = liveWorkspace !== null;
  const pending = booted
    ? null
    : ((await loadBootWorkspace()).resumed ?? bootingResumed);
  reported = undefined;
  quitting = true;
  // The question about another window can stay open for long: this one is then usable again, and saves as usual.
  if (booted) holdInput(() => (quitting = false));
  try {
    if (booted) {
      const error = await saveLiveWorkspace().then(
        () => null,
        (reason: unknown) => `your latest changes could not be saved (${errorText(reason)})`,
      );
      const problem = allOf(error, startedSincePolled());
      if (problem) throw new Error(problem);
    } else {
      if (pending) await persistBootingResume(pending);
      await settleSaves();
    }
  } catch (error) {
    abortQuit();
    throw error;
  }
}

/**
 * Which turn a chat is running: the message that started it. One that joined it later is not
 * a new turn. Rust compares these, so a different turn is not taken for the one agreed to.
 */
function turnKey(session: Session): string {
  const start = [...session.blocks].reverse().find((block) => block.role === "user" && startsTurn(block) && !block.draft);
  return [session.id, start?.id ?? "", start?.startedAt ?? ""].join(" ");
}

/** Each window reports its own work; Rust joins it into one decision. */
export async function reportQuitPoll(id: number): Promise<void> {
  let turns: string[] = [];
  let unsaved = 0;
  let drafts: string[] = [];
  // A file saved just now is no reason to ask. Rust waits longer than this for the answer.
  await fileWritesSettled(1_000);
  if (liveWorkspace) {
    liveWorkspace.flush();
    polled = askedNow();
    reported = undefined;
    turns = [...polled.turns];
    drafts = [...polled.drafts];
    unsaved = liveWorkspace.unsavedFiles();
  }
  await invoke("quit_poll_reply", { id, turns, unsaved, drafts }).catch(() => undefined);
}

export type QuitQuestion = {
  id: number;
  inFlight: number;
  unsaved: number;
  /** Chats with something typed or attached that was never sent. */
  drafts?: number;
  /** Windows that did not answer, so nobody knows what they have. */
  silent?: number;
  relaunch: boolean;
  /** Why the chats could not be saved; the question is then whether to quit anyway. */
  saveError: string | null;
};

/** The one quit dialog, shown by whichever window the coordinator picked. */
export async function askQuitConfirmation(question: QuitQuestion): Promise<void> {
  const { id, saveError } = question;
  latestQuit = id;
  // A save failed or takes too long, maybe in here.
  if (saveError !== null) giveInputBack();
  await oneDialog(async () => {
    if (latestQuit !== id) return;
    const confirmed = await (
      saveError === null
        ? confirmDialog(quitMessage(question), question.relaunch ? "Relaunch" : "Quit")
        : confirmDialog(
            `Ante Desktop has not quit: ${saveError}.\n\nCancel to keep the app open, or quit anyway. Chats that are working then stop, and what is not saved in any window is lost.`,
            "Quit anyway",
          )
    ).catch(() => false);
    await invoke("quit_decision", { id, confirmed }).catch(() => undefined);
  });
}

export async function commitQuit(id: number): Promise<void> {
  const error = await handleQuitRequested().then(
    () => null,
    (reason: unknown) => errorText(reason),
  );
  await invoke("quit_ready", { id, error }).catch(() => undefined);
}

export type LastLook = {
  id: number;
  /** Which look: an answer to the one before does not count. */
  look: number;
  /** The windows whose own report was in the question that was answered. */
  named: string[];
};

/** "Quit anyway" was chosen. This window could be used while that was asked, so it says what began since. */
export async function lookOnceMore({ id, look, named }: LastLook, label: string): Promise<void> {
  quitting = true;
  if (liveWorkspace) holdInput(() => (quitting = false));
  if (reported && named.includes(label)) polled = reported;
  await saveNewTexts(polled);
  const error = startedSincePolled();
  if (error !== null) abortQuit();
  await invoke("quit_ready", { id, error, lastLook: look }).catch(() => undefined);
}

/**
 * A quit that stopped part-way because another window could not save. This
 * window is staying open, so it must go back to persisting on unload.
 */
export function abortQuit(): void {
  quitting = false;
  giveInputBack();
}

/**
 * Close only this window. Asks once about running chats and unsaved files,
 * saves everything, and stays open when the user says no or cannot save.
 */
export async function closeWorkspaceWindow(): Promise<void> {
  if (!liveWorkspace || closing) return;
  closing = true;
  try {
    await fileWritesSettled();
    if (!liveWorkspace) return;
    liveWorkspace.flush();
    const asked = askedNow();
    const work = {
      inFlight: asked.turns.size,
      unsaved: liveWorkspace.unsavedFiles(),
      drafts: asked.drafts.size,
    };
    if (
      (work.inFlight > 0 || work.unsaved > 0 || work.drafts > 0) &&
      !(await oneDialog(() => confirmDialog(closeWindowMessage(work), "Close window")))
    )
      return;
    quitting = true;
    const agreed = await savedOrAgreed("quit", asked, (problem) =>
      oneDialog(() =>
        confirmDialog(
          `Ante Desktop could not save this window: ${problem}\n\nCancel to keep it open and try again, or close it and lose the latest changes.`,
          "Close anyway",
        ),
      ),
    );
    if (!agreed) {
      quitting = false;
      return;
    }
    if (!liveWorkspace) return giveInputBack();
    holdInput();
    await reapWindowRuntime(liveWorkspace.sessions(), liveWorkspace.tabs(), liveWorkspace.projectTerminals(), false);
    await closeCurrentWindow();
  } catch {
    abortQuit();
  } finally {
    closing = false;
  }
}

export function loadResumedWorkspace(): Promise<ResumedWorkspace | null> {
  if (!resumedPromise) resumedPromise = loadResumedWorkspaceOnce();
  return resumedPromise;
}

/** Transfer and restore run once; callers share the same promise. */
export function loadBootWorkspace(): Promise<BootWorkspace> {
  if (!bootPromise) {
    bootPromise = (async () => {
      const hintedCwd = lastProjectPath();
      const historyHint = listProjectHistory(hintedCwd);
      const windowTransfer = await loadWindowTransfer();
      if (windowTransfer) {
        const listed = await historyForCwd(
          windowTransfer.projectCwd,
          hintedCwd,
          historyHint,
        );
        return {
          windowTransfer,
          resumed: null,
          fresh: false,
          history: listed?.rows ?? [],
          historyCwd: listed?.cwd ?? null,
        };
      }
      const [resumed, hinted] = await Promise.all([
        loadResumedWorkspace(),
        historyHint,
      ]);
      const listed = await historyForCwd(
        resumed?.projectCwd ?? hintedCwd,
        hintedCwd,
        Promise.resolve(hinted),
      );
      return {
        windowTransfer: null,
        resumed,
        fresh: freshWindow,
        history: listed?.rows ?? [],
        historyCwd: listed?.cwd ?? null,
      };
    })();
  }
  return bootPromise;
}

async function listProjectHistory(
  cwd: string | null | undefined,
): Promise<{ cwd: string; rows: SessionSummary[] } | null> {
  if (!cwd || cwd === "~") return null;
  try {
    const rows = await listSessionsByProject(cwd);
    return { cwd: normalizeProjectPath(cwd), rows };
  } catch {
    return null;
  }
}

async function historyForCwd(
  cwd: string | null | undefined,
  hintedCwd: string | null | undefined,
  hinted: Promise<{ cwd: string; rows: SessionSummary[] } | null>,
): Promise<{ cwd: string; rows: SessionSummary[] } | null> {
  if (!cwd || cwd === "~") return null;
  if (hintedCwd && sameProjectPath(cwd, hintedCwd)) return hinted;
  return listProjectHistory(cwd);
}

/** Tried three times. An empty workspace instead of the saved one is not saved over it. */
async function readBootRecords(): Promise<BootRecords> {
  for (const wait of [100, 500, null]) {
    try {
      const records = await loadBootRecords();
      const refused = records.snapshots.filter(isDamagedSnapshot);
      // Without a copy this read has failed: nothing may be saved over it.
      for (const snapshot of refused) await keepDamagedSnapshot(snapshot);
      if (records.damaged || refused.length)
        void oneDialog(async () => {
          await message(
            "The list of open tabs of a window from last time is damaged, so some or all of those tabs are not opened. The chats themselves are in the history as before. A copy of the list is kept in the app's database.",
            { title: "Ante Desktop", kind: "warning" },
          );
        }).catch(() => undefined);
      return records;
    } catch (error) {
      console.error("[ante] the saved workspace could not be read", error);
      if (wait !== null) await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  holdWorkspaceSaves();
  void oneDialog(async () => {
    await message(
      "Your open chats and tabs from last time could not be read. They are kept, and Ante Desktop tries again at the next start. Until then your chats are saved as usual, and which tabs are open is not.",
      { title: "Ante Desktop", kind: "warning" },
    );
  }).catch(() => undefined);
  return { fresh: false, snapshots: [], inFlight: [] };
}

async function loadResumedWorkspaceOnce(): Promise<ResumedWorkspace | null> {
  const { fresh, snapshots, inFlight } = await readBootRecords();
  freshWindow = fresh;
  const saved = mergeWorkspaceSnapshots(snapshots);

  const ids = new Set<string>();
  if (saved) {
    for (const stub of saved.sessions) ids.add(stub.id);
    for (const tab of saved.tabs) {
      for (const id of leafIds(tab.layout)) ids.add(id);
    }
  }
  for (const ref of inFlight) ids.add(ref.sessionId);

  const loaded = new Map<string, Session>();
  // Not reopened here. Another window may open one of these while they load; it then stays
  // there. One that cannot be read stays in history: a blank chat with its id would replace it.
  const leftOut = new Set<string>();
  await Promise.all(
    [...ids].map(async (id) => {
      if (!(await claimForRestore(id))) {
        leftOut.add(id);
        return;
      }
      const record = await getSession(id).catch((error: unknown) => {
        console.error("[ante] a chat could not be read and was not reopened", error);
        leftOut.add(id);
        return null;
      });
      if (record) loaded.set(id, record);
    }),
  );

  const refs = inFlight.filter((ref) => !leftOut.has(ref.sessionId));
  const interrupted = new Set(refs.map((ref) => ref.sessionId));
  const snapshot = saved && withoutSessions(saved, leftOut);
  let workspace = snapshot
    ? hydrateWorkspaceSnapshot(snapshot, loaded, interrupted)
    : null;
  if (!workspace && refs.length > 0) {
    const sessions: Session[] = [];
    for (const ref of refs) {
      const record = loaded.get(ref.sessionId);
      if (!record) continue;
      sessions.push(markTurnInterrupted(record));
    }
    workspace = workspaceFromResumed(sessions);
  }

  bootingResumed = workspace;
  if (workspace) {
    await Promise.all(
      workspace.sessions
        // Idle transcripts already came from disk. Rewriting every open chat
        // here serialized/indexed the entire workspace before first paint.
        .filter(
          (session) => interrupted.has(session.id) && shouldPersistSession(session),
        )
        .map((session) => upsertSession(session).catch(() => null)),
    );
    workspace.continues = asksFirst() ? [] : continuesAlone(workspace.sessions, interrupted);
    // The others wait for the person, also after a reload: that reads this list again.
    const goesOn = new Set(workspace.continues);
    const left = inFlight.filter((ref) => leftOut.has(ref.sessionId) || goesOn.has(ref.sessionId));
    if (left.length < inFlight.length)
      await replaceInFlightSessions(left).then(
        () => void askFirst(false),
        () => undefined,
      );
  }
  return workspace;
}

export function bindResumedSessions(sessions: Session[]): void {
  for (const session of sessions) {
    if (
      session.worktreeRemoved ||
      !session.providerSessionId ||
      !isLiveHarness(session.harness)
    )
      continue;
    bindHarnessSession(
      session.harness,
      session.id,
      session.providerSessionId,
      sessionWorkCwd(session),
      session.providerAccountId,
      session.blocks,
    );
  }
}

export async function hideCurrentWindow(): Promise<void> {
  await invoke("hide_window");
}

export async function closeCurrentWindow(): Promise<void> {
  await invoke("destroy_window");
}

/** Set for one reload of this window: an agent may still be working, so no chat goes on by itself after it. */
const ASK_FIRST = "ante-ask-before-continuing";
/** False when it could not be noted. */
function askFirst(ask: boolean): boolean {
  try {
    if (ask) window.sessionStorage.setItem(ASK_FIRST, "1");
    else window.sessionStorage.removeItem(ASK_FIRST);
    return true;
  } catch {
    return false;
  }
}
function asksFirst(): boolean {
  try {
    return window.sessionStorage.getItem(ASK_FIRST) !== null;
  } catch {
    return false;
  }
}
let reloading = false;
/** An agent that does not stop must not keep the window from reloading. */
const STOP_WAIT_MS = 5_000;
const KILL_WAIT_MS = 1_000;

/** Whether a chat that works now goes on by itself after a reload. The others end with it, so they are asked about. */
function goesOnAfterReload(session: Session, refs: { sessionId: string }[]): boolean {
  return refs.some((ref) => ref.sessionId === session.id) && canAutoContinue(markTurnInterrupted(session));
}

/** What a reload would end. Null when there is nothing to ask. Chats that go on by themselves are named only beside it. */
function reloadQuestion(drafts: number): string | null {
  if (!liveWorkspace) return null;
  const unsaved = liveWorkspace.unsavedFiles() > 0;
  const refs = inFlightRefs(liveWorkspace.sessions(), liveWorkspace.tabs());
  const working = runningTurns();
  const ending = working.filter((session) => !goesOnAfterReload(session, refs));
  if (!unsaved && ending.length === 0 && drafts === 0) return null;
  const lines = [unsaved ? "Reload Ante Desktop and discard unsaved changes?" : "Reload Ante Desktop?"];
  if (working.length > 0) lines.push(`${working.length === 1 ? "1 chat is" : `${working.length} chats are`} still working and will stop.`);
  if (ending.length === 1) lines.push(`“${sessionDisplayTitle(ending[0].title, ending[0].harness)}” will not go on by itself afterwards.`);
  else if (ending.length > 1) lines.push(`${ending.length} of them will not go on by themselves afterwards.`);
  if (drafts > 0) lines.push(unsentText(drafts));
  return lines.join("\n\n");
}

/** Reloads the window. What only it holds is lost with it, so it is saved first, and asked about when it cannot be. */
export async function reloadWorkspaceWindow(): Promise<void> {
  if (reloading) return;
  reloading = true;
  try {
    await fileWritesSettled();
    const asked = askedNow();
    const confirm = (text: string, okLabel: string) => oneDialog(() => confirmDialog(text, okLabel)).catch(() => false);
    const question = reloadQuestion(asked.drafts.size);
    if (question !== null && !(await confirm(question, "Reload"))) return;
    const agreed = await savedOrAgreed("reload", asked, (problem) =>
      confirm(
        `Ante Desktop could not save your latest changes: ${problem}\n\nCancel to keep them and try again, or reload and lose them.`,
        "Reload anyway",
      ),
    );
    if (!agreed) return;
    if (liveWorkspace) {
      // The old page may be gone before it could stop them, and they would go on beside the new one's agents.
      // From here on what a stopped agent reports no longer counts as the end of its turn.
      quitting = true;
      holdInput();
      const goOn = inFlightRefs(liveWorkspace.sessions(), liveWorkspace.tabs());
      const stopped = await reapWindowRuntime(liveWorkspace.sessions(), liveWorkspace.tabs(), liveWorkspace.projectTerminals());
      // What the agents wrote last.
      const error = await within(settleSaves(), STOP_WAIT_MS).then(() => null, errorText);
      if (error !== null) {
        giveInputBack();
        if (
          !(await confirm(
            `Ante Desktop could not save what the agents wrote last: ${error}\n\nThey were stopped. Cancel to keep it and try again, or reload and lose it.`,
            "Reload anyway",
          ))
        ) {
          quitting = false;
          // Their agents are gone, and how their turns ended did not count while the window was leaving.
          for (const session of runningTurns()) liveWorkspace?.stopTurn(session.id);
          return;
        }
        holdInput();
      }
      // The last save emptied the list. An agent that did not say that it stopped may still work, and then no chat goes on
      // by itself: what the person sends starts a new agent, and that ends the old one of the chat (`begin_spawn`). When
      // the list cannot be written nothing goes on either.
      // The chats are named either way, so that their turns are marked as interrupted. One that the last save was refused
      // for belongs to another window by now.
      const noted = askFirst(!stopped);
      const own = stopped || noted ? goOn.filter((ref) => !refusedChat(ref.sessionId)) : [];
      if (own.length > 0) await within(replaceInFlightSessions(own), KILL_WAIT_MS).catch(() => undefined);
    }
    window.location.reload();
  } finally {
    reloading = false;
  }
}
setReloadHandler(reloadWorkspaceWindow);

export async function persistLiveTranscripts(
  sessions: Session[],
): Promise<void> {
  await Promise.all(
    sessions
      .filter(shouldPersistSession)
      .map((session) => saveChat(unsavedChat(session.id) ?? session).catch(() => undefined)),
  );
}

/** A chat as it is written when the window goes. A refused chat's turn stops in its copy: the chat itself is not this window's to go on with. */
const asLeft = (session: Session, interrupted: ReadonlySet<string>): Session =>
  interrupted.has(session.id) || (refusedChat(session.id) && isInFlightSession(session)) ? markTurnInterrupted(session) : session;

export async function persistQuitState(
  sessions: Session[],
  tabs: WorkspaceTab[],
  activeTabId: string,
  projectCwd: string,
  memory: ProjectReturnMemory,
  mode: "quit" | "reload" | "unload" = "quit",
  projectTerminals: ProjectTerminalDock[] = [],
  lastDockSide?: DockSide,
  keepTab?: (tab: WorkspaceTab) => boolean,
): Promise<void> {
  const interrupted = new Set(inFlightRefs(sessions, tabs).map((ref) => ref.sessionId));
  // A quit ends the process, so a swallowed write is work that never comes
  // back: let it reject and let the caller call the quit off. So does a reload
  // that was asked for. When the page is already going, best effort is all.
  const write = <T,>(pending: Promise<T>): Promise<T | null> =>
    mode === "unload" ? pending.catch(() => null) : pending;

  // Every write is tried even after one fails, so quitting anyway loses as
  // little as possible. A chat that fails is held, and `settleSaves` tries and reports it.
  await Promise.all(
    sessions.map(async (session) => {
      if (!shouldPersistSession(session)) return;
      await saveChat(session, asLeft(session, interrupted)).catch(() => undefined);
    }),
  );
  // Not before the saves: one of them may have been refused, and that chat is then not to go on by itself.
  const refs = inFlightRefs(sessions, tabs);
  const layout = [write(
    saveWorkspaceSnapshot(
      collectWorkspaceSnapshot(
        tabs,
        sessions,
        activeTabId,
        projectCwd,
        memory,
        projectTerminals,
        lastDockSide,
        keepTab,
      ),
    ),
  )];
  // Vite/webview reload must not wipe a restored snapshot: those chats are idle
  // in this process until Continue runs.
  if (mode === "quit" || interrupted.size > 0 || sessions.some((session) => refusedChat(session.id))) {
    // A reload fills it only when the agents have stopped.
    layout.push(write(replaceInFlightSessions(mode === "reload" ? [] : refs)).then(() => null));
  }
  throwFirstFailure(await Promise.allSettled(layout));
}

async function persistBootingResume(workspace: ResumedWorkspace): Promise<void> {
  await Promise.all(
    workspace.sessions
      .filter(shouldPersistSession)
      .map((session) => upsertSession(session).catch(() => null)),
  );
  await saveWorkspaceSnapshot(
    collectWorkspaceSnapshot(
      workspace.tabs,
      workspace.sessions,
      workspace.activeTabId,
      workspace.projectCwd,
      workspace.projectReturnMemory ?? new Map(),
      workspace.projectTerminals ?? [],
      workspace.lastDockSide,
    ),
  ).catch(() => undefined);
  await replaceInFlightSessions(
    workspace.sessions
      .filter((session) => workspace.continues?.includes(session.id))
      .map((session) => ({
        sessionId: session.id,
        cwd: session.cwd,
      })),
  ).catch(() => undefined);
}

/** Stops what this window runs. False when an agent did not confirm it in time: that one is then ended natively. */
export async function reapWindowRuntime(
  sessions: Session[],
  tabs: WorkspaceTab[],
  projectTerminals: ProjectTerminalDock[] = [],
  includeAllChildren = true,
): Promise<boolean> {
  // One that hangs must not keep the others, the terminals and the rest from being stopped.
  const confirmed = await Promise.all(
    sessions.map((session) =>
      within(
        Promise.all(
          sessionChildHarnesses(session).map((harness) =>
            forgetHarnessSession(harness, session.id),
          ),
        ),
        STOP_WAIT_MS,
      ).then(
        () => true,
        async () => {
          await within(invoke("harness_kill", { sessionId: session.id }), KILL_WAIT_MS).catch(() => undefined);
          return false;
        },
      ),
    ),
  );
  await within(
    Promise.all(
      [...terminalFileIds(tabs), ...projectTerminalFileIds(projectTerminals)].map(
        (id) => killPty(id),
      ),
    ),
    KILL_WAIT_MS,
  ).catch(() => undefined);
  // Catalog probes, title generators, and usage scrapers are not session
  // children. Drop them so an unused Pi/Codex probe cannot outlive the window.
  // The backend keeps them when another window is open: one may be its agent.
  if (includeAllChildren) await within(invoke("workspace_reap_children"), KILL_WAIT_MS).catch(() => undefined);
  return confirmed.every(Boolean);
}

function terminalFileIds(tabs: WorkspaceTab[]): string[] {
  const ids: string[] = [];
  for (const tab of tabs) {
    for (const pane of [...tab.editorPanes, ...(tab.terminalPanes ?? [])]) {
      for (const file of pane.files) {
        if (file.terminal) ids.push(file.id);
      }
    }
  }
  return ids;
}
