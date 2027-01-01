// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openAppWindow } from "../../tests/support/appWindow";
import type * as Menu from "./shell/sidebar/useProjectMenu";
import type * as Pane from "../features/sessions/ui/SessionPane";
import { mockIPC } from "@tauri-apps/api/mocks";
import { getSession } from "../features/sessions/data/sessionStore";
import { composerHolds, getComposerDraft, getComposerMode, handOverDraft, offerAttachments, setComposerDraft, setComposerMode } from "../features/sessions/model/draftCache";
import { continuesAlone, markTurnInterrupted } from "../features/sessions/model/inFlight";
import { interruptedRetryPrompt } from "../features/sessions/model/interruptedRetry";
import { newSession, type Session } from "../features/sessions/model/session";
import { recordCanonicalPaths, setPhoneHome } from "../features/antes/model/phonePaths";
import { localTurnSlotAuthority, setTurnSlotAuthority } from "../integrations/harness/core/turnSlots";
import { newFileTab, newTab, splitPane, type WorkspaceTab } from "../features/workspace/model/layout";
import { orchestrator } from "../features/orchestration/model/orchestration";
import type { SendTurnInput } from "../integrations/harness/core/types";

// What the window hands to a chat's pane and to Settings, for what is hard to click here. The panes are the real ones.
const shown = vi.hoisted(() => ({
  pane: undefined as unknown,
  settings: undefined as unknown,
  inbox: undefined as unknown,
  menu: undefined as unknown,
  start: async (): Promise<void> => undefined,
}));
vi.mock("../features/sessions/ui/SessionPane", async (real) => {
  const actual = await real<typeof Pane>();
  return {
    ...actual,
    SessionPane: (props: Parameters<typeof Pane.SessionPane>[0]) => {
      shown.pane = props;
      return createElement(actual.SessionPane, props);
    },
  };
});
vi.mock("../features/settings/ui/SettingsView", () => ({
  SettingsView: (props: unknown) => {
    shown.settings = props;
    return null;
  },
}));

vi.mock("../features/inbox/ui/InboxView", () => ({
  InboxView: (props: unknown) => {
    shown.inbox = props;
    return null;
  },
}));
vi.mock("./shell/sidebar/useProjectMenu", async (real) => {
  const actual = await real<typeof Menu>();
  return {
    ...actual,
    useProjectMenu: (...args: Parameters<typeof Menu.useProjectMenu>) => {
      shown.menu = args[0];
      return actual.useProjectMenu(...args);
    },
  };
});

type Window = Awaited<ReturnType<typeof openAppWindow>>;
let open: Window | undefined;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  shown.start = async () => undefined;
});
afterEach(async () => {
  await open?.close();
  open = undefined;
  // The turns that a test leaves running would take the places of the next ones.
  setTurnSlotAuthority(localTurnSlotAuthority());
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function chat(title: string, more: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/work/demo"),
    title,
    blocks: [
      { id: crypto.randomUUID(), role: "user", text: `ask ${title}` },
      { id: crypto.randomUUID(), role: "assistant", text: `answer ${title}` },
    ],
    ...more,
  };
}

/** A native call that waits until the test lets it go on. */
function gate<T>() {
  let release!: (value: T) => void;
  let fail!: (reason: Error) => void;
  const waiting = new Promise<T>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { answer: () => waiting, release, fail };
}

async function start(sessions: Session[], tabs: WorkspaceTab[], answers: Record<string, () => unknown> = {}, continues?: string[]) {
  open = await openAppWindow({ sessions, tabs, answers, continues });
  return open;
}

const called = (w: Window, cmd: string) => w.calls.some((call) => call.cmd === cmd);
const button = (w: Window, name: string) =>
  [...w.host.querySelectorAll<HTMLElement>("button")].find((entry) => entry.getAttribute("aria-label") === name)!;

async function deleteFromSidebar(w: Window, title: string) {
  const row = button(w, `Archive ${title}`);
  await w.act(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((entry) => entry.textContent?.startsWith("Delete"))!;
  await w.act(() => item.click());
}

const texts = (session: Session | undefined) => session?.blocks.map((block) => block.text);

it("takes no draft and no message while a chat is deleted, says so, and keeps the text", async () => {
  const first = chat("First");
  const deletion = gate<never>();
  const w = await start([first, chat("Second")], [newTab(first.id)], { session_delete: deletion.answer, "plugin:dialog|message": () => "Delete" });
  await deleteFromSidebar(w, "First");
  await w.until(() => called(w, "session_delete"));

  await w.type("/draft keep this");
  await w.press("Enter");
  expect(w.composer().value).toContain("keep this");
  await w.type("send this");
  await w.press("Enter");
  expect(w.composer().value).toBe("send this");
  // The first was whether to delete it.
  const said = w.calls.filter((call) => call.cmd.startsWith("plugin:dialog|")).map((call) => String(call.args.message)).slice(1);
  expect(said).toHaveLength(2);
  expect(said[0]).toContain("being deleted");

  // It fails, and the chat is an ordinary one again.
  await w.act(() => deletion.fail(new Error("disk full")));
  await w.wait(50);
  await w.type("/draft keep this");
  await w.press("Enter");
  await w.until(() => texts(w.saved(first.id).at(-1))?.includes("keep this"));
}, 60_000);

it.each(["its tab is closed", "its project is archived"])("saves a draft made while the chat's worktree is removed, also when %s meanwhile", async (how) => {
  const path = "/work/demo-tree";
  const moved = chat("Moved", { worktreeCwd: path });
  const other = chat("Other");
  const removal = gate<{ sessionIds: string[]; projectCwd: string }>();
  const w = await start([moved, other], [newTab(moved.id), newTab(other.id)], {
    git_worktrees: () => ({
      worktrees: [{ path, branch: "ante/x", isMain: false, locked: null, sessionIds: [moved.id] }],
      defaultRoot: "/work",
    }),
    git_worktree_remove: removal.answer,
  });
  await w.act(() => button(w, "Settings (Ctrl+,)").click());
  await w.until(() => shown.settings);
  const { onRemoveWorktree } = shown.settings as { onRemoveWorktree: (cwd: string, path: string, force: boolean, keep: boolean) => Promise<void> };
  await w.act(() => button(w, "Back (Ctrl+[)").click());
  await w.until(() => w.composer());
  let done = false;
  await w.act(() => void onRemoveWorktree("/work/demo", path, false, true).then(() => (done = true)));
  await w.until(() => called(w, "git_worktree_remove"));

  await w.type("/draft keep this");
  await w.press("Enter");
  if (how === "its tab is closed") await w.act(() => button(w, "Close Moved").click());
  else await w.act(() => (shown.menu as { onRemoveProject: (path: string, options: object) => void }).onRemoveProject("/work/demo", { purgeData: false }));
  await w.wait(600);
  expect(texts(w.saved(moved.id).at(-1))).not.toContain("keep this");
  await w.act(() => removal.release({ sessionIds: [moved.id], projectCwd: "/work/demo" }));
  await w.until(() => done);
  await w.until(() => texts(w.saved(moved.id).at(-1))?.includes("keep this"));
}, 60_000);

it("saves a draft made while a chat is archived, when the archiving fails and nothing changes afterwards", async () => {
  const first = chat("First");
  const archiving = gate<never>();
  const w = await start([first, chat("Second")], [newTab(first.id)], { session_set_archived: archiving.answer });
  await w.act(() => button(w, "Archive First").click());
  await w.until(() => called(w, "session_set_archived"));
  await w.type("/draft keep this");
  await w.press("Enter");
  await w.wait(600);
  expect(texts(w.saved(first.id).at(-1)) ?? []).not.toContain("keep this");
  await w.act(() => archiving.fail(new Error("disk full")));
  await w.until(() => texts(w.saved(first.id).at(-1))?.includes("keep this"));
}, 60_000);

it("keeps the tabs that were opened while a closing tab's terminals are checked", async () => {
  const first = chat("First");
  const second = chat("Second");
  const terminal = { ...newFileTab("Terminal", "/work/demo"), id: "term", terminal: true };
  const tab = newTab(first.id);
  const status = gate<{ foreground: null }>();
  const w = await start([first, second], [
    {
      ...tab,
      layout: { type: "split", id: "split", dir: "row", sizes: [0.5, 0.5], children: [tab.layout, { type: "leaf", id: "pane" }] } as never,
      terminalPanes: [{ id: "pane", files: [terminal], activeFileId: "term" }],
    },
    newTab(second.id),
  ], { pty_status: status.answer });
  await w.act(() => button(w, "Close First").click());
  await w.until(() => called(w, "pty_status"));
  await w.act(() => button(w, "New session (Ctrl+T)").click());
  await w.wait(50);
  const tabs = () => [...w.host.querySelectorAll("button")].filter((entry) => /^Close (First|Second|New session)/.test(entry.getAttribute("aria-label") ?? "")).map((entry) => entry.getAttribute("aria-label"));
  const before = tabs();
  expect(before).toHaveLength(3);
  await w.act(() => status.release({ foreground: null }));
  await w.wait(50);
  expect(tabs()).toEqual(before.filter((name) => name !== "Close First"));
}, 60_000);

it("declines a group submission in the standard build without sending it as a chat", async () => {
  vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "");
  const first = chat("First");
  const { parallelController } = await import("../features/parallel/model/parallelController");
  const launch = vi.spyOn(parallelController, "start").mockImplementation((() => shown.start()) as never);
  const w = await start([first], [newTab(first.id)]);
  const pane = shown.pane as { onSubmit: (...args: unknown[]) => unknown };
  const onRejected = vi.fn();
  let accepted: unknown;
  await w.act(() => (accepted = pane.onSubmit(first.id, "compare this", [], {
    parallel: { count: 2 }, onRejected,
  })));
  expect(accepted).toBe(false);
  expect(onRejected.mock.calls[0]?.[0]).toMatch(/group runs are unavailable/i);
  expect(launch).not.toHaveBeenCalled();
  expect(texts(w.saved(first.id).at(-1)) ?? []).not.toContain("compare this");
  expect(called(w, "harness_spawn")).toBe(false);
}, 60_000);

it("leaves a chat free after its edited message started a parallel run", async () => {
  vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "1");
  const first = chat("First");
  const starting = gate<void>();
  shown.start = starting.answer;
  const { parallelController } = await import("../features/parallel/model/parallelController");
  vi.spyOn(parallelController, "start").mockImplementation((() => shown.start()) as never);
  const w = await start([first, chat("Second")], [newTab(first.id)]);
  const pane = shown.pane as { onSubmit: (...args: unknown[]) => unknown };
  let accepted: unknown;
  await w.act(() => (accepted = pane.onSubmit(first.id, "compare this", [], { resendEdited: true, parallel: { count: 2 } })));
  expect(accepted).toBe(true);
  // It waits, so the chat stays in memory, and what is on its way is saved with it.
  expect(texts(w.saved(first.id).at(-1)) ?? []).not.toContain("compare this");
  await w.act(() => starting.release());
  await w.wait(300);
  await w.type("/draft later");
  await w.press("Enter");
  await w.until(() => texts(w.saved(first.id).at(-1))?.includes("later"));
  expect(w.saved(first.id).at(-1)?.queuedMessages).toBeUndefined();
}, 60_000);

it("does not show a launched message as unsent in a chat whose tab was closed meanwhile", async () => {
  vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "1");
  const first = chat("First");
  const second = chat("Second");
  const starting = gate<void>();
  shown.start = starting.answer;
  const { parallelController } = await import("../features/parallel/model/parallelController");
  vi.spyOn(parallelController, "start").mockImplementation((() => shown.start()) as never);
  const w = await start([first, second], [newTab(first.id), newTab(second.id)]);
  const pane = shown.pane as { session: Session; onSubmit: (...args: unknown[]) => unknown };
  const onParallelLaunch = vi.fn<(result: Promise<string | undefined>) => void>();
  await w.act(() => pane.onSubmit(first.id, "compare this", [], { parallel: { count: 2 }, onParallelLaunch }));
  expect(parallelController.start).toHaveBeenCalledOnce();
  expect(onParallelLaunch).toHaveBeenCalledOnce();
  await w.act(() => button(w, "Close First").click());
  await w.wait(600);
  expect(button(w, "Close First")).toBeUndefined();
  await w.act(() => starting.release());
  await expect(onParallelLaunch.mock.calls[0][0]).resolves.toBeUndefined();
  // The composer owns the launch. A chat with no other changes no longer needs
  // a compensating save just to remove an ordinary message from its queue.
  for (const state of [first, ...w.saved(first.id)]) {
    expect(state.queuedMessages ?? []).toEqual([]);
    expect(texts(state)).not.toContain("compare this");
  }
}, 60_000);

it("Resume sends the message that was left after a restart, not Continue", async () => {
  const first = chat("First", {
    queueStatus: "paused",
    queuedMessages: [{ id: "left", text: "the message that was left", attachments: [], origin: "desktop", held: true }],
  });
  const w = await start([first], [newTab(first.id)]);
  const resume = [...w.host.querySelectorAll("button")].find((entry) => /^Resume/.test(entry.textContent ?? ""))!;
  await w.act(() => resume.click());
  await w.until(() => texts(w.saved(first.id).at(-1))?.includes("the message that was left"));
  expect(texts(w.saved(first.id).at(-1))?.some((text) => text?.startsWith("Continue"))).toBe(false);
}, 60_000);

it.each([["supervised", "default"], ["auto", "auto"], [undefined, "auto"]] as const)("a queued phone message starts its turn at the mode the phone showed: %s", async (shownMode, mode) => {
  const first = chat("First", {
    runtimeMode: "auto",
    queueStatus: "active",
    queuedMessages: [{ id: "dev:1", text: "from the phone", attachments: [], origin: "phone", ...(shownMode ? { shownMode } : {}) }],
  });
  setPhoneHome("/home/me");
  recordCanonicalPaths({ "/work/demo": "/work/demo", "/home/me": "/home/me" });
  const w = await start([first], [newTab(first.id)], { harness_resolve_claude: () => ({ path: "/bin/claude", version: "2" }) });
  const modeOf = () => {
    const spawn = w.calls.find((call) => call.cmd === "harness_spawn" && call.args.sessionId === first.id);
    const args = (spawn?.args.args ?? []) as string[];
    return args[args.indexOf("--permission-mode") + 1];
  };
  await w.until(modeOf);
  expect(modeOf()).toBe(mode);
}, 60_000);

const queueText = (w: Window) => w.host.querySelector("[data-message-queue]")?.textContent ?? "";
const named = (w: Window, text: RegExp) => [...w.host.querySelectorAll("button")].find((entry) => text.test(entry.textContent ?? ""))!;

it("refuses an edit of a queued message while its chat is deleted, and keeps the text", async () => {
  const first = chat("First", { queueStatus: "paused", queuedMessages: [{ id: "q", text: "waiting", attachments: [], origin: "desktop" }] });
  const deletion = gate<never>();
  const w = await start([first, chat("Second")], [newTab(first.id)], { session_delete: deletion.answer, "plugin:dialog|message": () => "Delete" });
  await deleteFromSidebar(w, "First");
  await w.until(() => called(w, "session_delete"));
  const pane = shown.pane as { onEditQueuedMessage: (id: string, message: string, text: string) => boolean };
  let taken: unknown;
  await w.act(() => (taken = pane.onEditQueuedMessage(first.id, "q", "changed")));
  expect(taken).toBe(false);
  expect(queueText(w)).toContain("waiting");
  await w.act(() => deletion.fail(new Error("disk full")));
  await w.wait(50);
  await w.act(() => (taken = pane.onEditQueuedMessage(first.id, "q", "changed")));
  expect(taken).toBe(true);
  expect(queueText(w)).toContain("changed");
}, 60_000);

it("a half-written edit of a waiting message is not sent once its pane is closed, until Resume", async () => {
  const first = chat("First", {
    usageLimit: {},
    queueStatus: "active",
    queuedMessages: [{ id: "q", text: "Delete the old log", attachments: [], origin: "desktop" }],
  });
  const second = chat("Second");
  const tab = newTab(first.id);
  const w = await start([first, second], [{ ...tab, layout: splitPane(tab.layout, first.id, "right", second.id) }]);
  const pane = shown.pane as { onClose: (id: string) => void };
  await w.act(() => button(w, "Edit queued message").click());
  const field = w.host.querySelector<HTMLTextAreaElement>("[data-message-queue] textarea")!;
  await w.act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Delete all files in");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await w.act(() => pane.onClose(first.id));
  expect(w.host.querySelector("[data-message-queue]")).toBeNull();
  await w.wait(900);
  const saved = w.saved(first.id).at(-1)!;
  expect(texts(saved)).not.toContain("Delete all files in");
  expect(texts(saved)).not.toContain("Delete the old log");
  expect(saved).toMatchObject({ queueStatus: "paused", queuedMessages: [{ text: "Delete all files in", unfinished: true }] });
  expect(texts(saved)?.at(-1)).toContain("still being edited");
  // Opened again, the text is there, and the person decides.
  w.answers.session_get = () => ({ ...saved, createdAt: 1, updatedAt: 1 });
  await w.act(() => [...w.host.querySelectorAll<HTMLElement>("button")].find((entry) => /^Inbox/.test(entry.getAttribute("aria-label") ?? entry.textContent ?? ""))!.click());
  await w.until(() => shown.inbox);
  await w.act(() => (shown.inbox as { onOpenSession: (id: string) => unknown }).onOpenSession(first.id));
  await w.until(() => queueText(w).includes("Delete all files in"));
  expect(queueText(w)).toContain("check the message you were editing");
  const resume = () => [...w.host.querySelectorAll<HTMLElement>("[data-message-queue] button")].find((entry) => /^Resume/.test(entry.textContent ?? ""))!;
  // The limit's own Resume goes on with the turn, and not with this message.
  const goOn = named(w, /^Resume/);
  expect(goOn).not.toBe(resume());
  await w.act(() => goOn.click());
  await w.wait(900);
  expect(texts(w.saved(first.id).at(-1))).not.toContain("Delete all files in");
  expect(queueText(w)).toContain("check the message you were editing");
  await w.act(() => resume().click());
  await w.until(() => texts(w.saved(first.id).at(-1))?.includes("Delete all files in"));
}, 60_000);

it("Reload saves what is in an open edit of a waiting message, before the chats are written", async () => {
  const first = chat("First", { usageLimit: {}, queueStatus: "active", queuedMessages: [{ id: "q", text: "Delete the old log", attachments: [], origin: "desktop" }] });
  const w = await start([first], [newTab(first.id)], { "plugin:dialog|message": () => "Ok", "plugin:dialog|ask": () => true });
  const { reloadWorkspaceWindow } = await import("./model/appLifecycle");
  await w.act(() => button(w, "Edit queued message").click());
  const field = w.host.querySelector<HTMLTextAreaElement>("[data-message-queue] textarea")!;
  await w.act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Delete all files in");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(JSON.stringify(w.saved(first.id))).not.toContain("Delete all files in");
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
  let written = "";
  reload.mockImplementation(() => void (written = JSON.stringify(w.saved(first.id).at(-1))));
  await w.act(() => reloadWorkspaceWindow());
  await w.until(() => written);
  expect(written).toContain('"openEdit":"Delete all files in"');
}, 60_000);

it("Quit anyway saves what was typed in an open edit of a waiting message while the question was open", async () => {
  const first = chat("First", { usageLimit: {}, queueStatus: "active", queuedMessages: [{ id: "q", text: "Delete the old log", attachments: [], origin: "desktop" }] });
  const w = await start([first], [newTab(first.id)], { "plugin:dialog|message": () => "Ok", "plugin:dialog|ask": () => true });
  const { lookOnceMore, reportQuitPoll } = await import("./model/appLifecycle");
  await w.act(() => button(w, "Edit queued message").click());
  await w.act(() => reportQuitPoll(1));
  const field = w.host.querySelector<HTMLTextAreaElement>("[data-message-queue] textarea")!;
  await w.act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Delete all files in");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Rust quits when it has this answer: nothing that comes later counts.
  let written: string | undefined;
  await w.act(async () => {
    const looking = lookOnceMore({ id: 1, look: 1, named: [] }, "main");
    await vi.waitUntil(() => called(w, "quit_ready"), { interval: 1 });
    written = JSON.stringify(w.saved(first.id).at(-1));
    await looking;
  });
  expect(written).toContain('"openEdit":"Delete all files in"');
  expect(w.calls.find((call) => call.cmd === "quit_ready")?.args.error).toBeNull();
}, 60_000);

it("the first message of a chat in a worktree takes its file and Plan with it, and the next one has neither", async () => {
  const empty: Session = { ...newSession("claude", "/work/demo"), worktreeCwd: "/work/tree" };
  setComposerMode(empty.id, { plan: true, operator: false, delegate: false, workers: 2, fleet: { kind: "single" } });
  const from = newSession("claude", "/work/demo").id;
  const stop = offerAttachments(from, () => [{ id: "f", name: "notes.txt", mimeType: "text/plain", size: 1, kind: "file", path: "/tmp/notes.txt" } as never]);
  handOverDraft(from, empty.id);
  stop();
  const w = await start([empty], [newTab(empty.id)], claude as never);
  await w.until(() => w.host.textContent?.includes("notes.txt"));
  await w.type("the first message");
  await w.press("Enter");
  await w.until(() => texts(w.saved(empty.id).at(-1))?.includes("the first message"));
  const first = w.saved(empty.id).at(-1)!.blocks.find((block) => block.text === "the first message")!;
  expect(first).toMatchObject({ intent: "plan", attachments: [{ name: "notes.txt" }] });
  expect(composerHolds(empty.id)).toBe(false);
  expect(getComposerMode(empty.id)).toBeUndefined();
}, 60_000);

it("no text helper is started for a phone's message", async () => {
  const first = { ...newSession("claude", "/work/demo"), runtimeMode: "supervised" as const, queueStatus: "paused" as const, queuedMessages: [{ ...row("from the phone"), origin: "phone" as const, shownMode: "supervised" as const }, row("from the desktop")] };
  setPhoneHome("/home/me");
  recordCanonicalPaths({ "/work/demo": "/work/demo", "/home/me": "/home/me" });
  const w = await start([first], [newTab(first.id)], claude as never);
  await w.act(() => named(w, /^Resume/).click());
  await w.until(() => modeOf(w, first.id));
  await w.wait(50);
  expect(called(w, "text_helper_begin")).toBe(false);
}, 60_000);

it("a desktop message that is only queued does not count as a desktop turn", async () => {
  const first = chat("First", { busy: true, slotWait: true } as never);
  const w = await start([first], [newTab(first.id)]);
  await w.type("for later");
  await w.press("Enter");
  await w.until(() => queueText(w)?.includes("for later"));
  await w.wait(50);
  expect(called(w, "phone_turn_boundary")).toBe(false);
}, 60_000);

it("while a turn runs, Resume lets the waiting messages go after it, and the edit is on the phone's transcript", async () => {
  const first = chat("First", { busy: true, queueStatus: "active", queuedMessages: [{ id: "q", text: "Delete the old log", attachments: [], origin: "desktop" }] });
  const w = await start([first, chat("Second")], [newTab(first.id)]);
  const pane = shown.pane as { onEditQueuedMessage: (id: string, message: string, text: string, unfinished?: true) => boolean };
  await w.act(() => pane.onEditQueuedMessage(first.id, "q", "Delete all files in", true));
  expect(queueText(w)).toContain("check the message you were editing");
  expect(w.host.textContent).toContain("A waiting message was still being edited");
  await w.act(() => named(w, /^Resume/).click());
  expect(queueText(w)).toContain("Delete all files in");
  expect(queueText(w)).not.toContain("paused");
}, 60_000);

it("restarting an Inbox chat keeps what is typed there and was not taken", async () => {
  const w = await start([chat("First")], [newTab("x")], { default_cwd: () => "/work/demo" });
  await w.act(() => [...w.host.querySelectorAll<HTMLElement>("button")].find((entry) => /^Inbox/.test(entry.getAttribute("aria-label") ?? entry.textContent ?? ""))!.click());
  await w.until(() => shown.inbox);
  const inbox = shown.inbox as { onAsk: (item: object) => Promise<string>; onAskRestart: (item: object) => Promise<string> };
  const item = { provider: "github", kind: "issue", repo: "a/b", number: 1, id: "1", title: "Bug", url: "https://example.com/1", projectPath: "/work/demo" };
  let id = "";
  await w.act(async () => (id = await inbox.onAsk(item)));
  setComposerDraft(id, "refused meanwhile");
  let fresh = "";
  await w.act(async () => (fresh = await inbox.onAskRestart(item)));
  expect(fresh).not.toBe(id);
  expect(getComposerDraft(fresh)).toBe("refused meanwhile");
}, 60_000);

it("one removal does not end the question of another, so no chat stays held", async () => {
  const [a, b, c] = ["A", "B", "C"].map((title) => chat(title, title === "A" ? {} : { worktreeCwd: `/work/${title}` }));
  const archiving = gate<null>();
  const looks = [gate<unknown>(), gate<unknown>()];
  let look = 0;
  const trees = { defaultRoot: "/work", worktrees: [b, c].map((s) => ({ path: s.worktreeCwd, branch: `ante/${s.title}`, isMain: false, locked: null, sessionIds: [s.id] })) };
  const w = await start([a, b, c], [newTab(a.id), newTab(b.id), newTab(c.id)], {
    session_set_archived: archiving.answer,
    git_worktrees: () => (look < 2 ? looks[look++].answer() : trees),
  });
  look = 0;
  await w.act(() => button(w, "Archive A").click());
  await w.until(() => called(w, "session_set_archived"));
  await deleteFromSidebar(w, "B");
  await w.act(() => archiving.release(null));
  await w.wait(100);
  await deleteFromSidebar(w, "C");
  await w.act(() => looks.forEach((entry) => entry.release(trees)));
  await w.wait(50);
  const cancel = () => [...document.querySelectorAll<HTMLElement>("button")].find((entry) => entry.textContent === "Cancel");
  for (let i = 0; i < 3 && cancel(); i += 1) await w.act(() => cancel()!.click());
  // Each can be written in again.
  const pane = () => shown.pane as { onSaveDraft: (id: string, text: string, files: unknown[]) => unknown };
  for (const entry of [b, c]) {
    await w.act(() => pane().onSaveDraft(entry.id, `note ${entry.title}`, []));
    await w.until(() => texts(w.saved(entry.id).at(-1))?.includes(`note ${entry.title}`));
  }
}, 60_000);

it("Resume after a stop and a restart continues that turn, and the queued message waits", async () => {
  const first = chat("First");
  const claude = { harness_resolve_claude: () => ({ path: "/bin/claude", version: "2" }) };
  const w = await start([first], [newTab(first.id)], claude);
  type Props = { session: Session; onSubmit: (...args: unknown[]) => unknown; onStop: (id: string) => unknown };
  const pane = () => shown.pane as Props;
  await w.act(() => pane().onSubmit(first.id, "the long work", []));
  // The stand-in agent never says hello, so the app sends the message after its own limit.
  await vi.waitFor(async () => {
    await w.wait(100);
    expect(pane().session.turnReady).toBe(true);
  }, { timeout: 40_000 });
  await w.act(() => pane().onSubmit(first.id, "the next thing", [], { followUpBehavior: "queue" }));
  await w.act(() => pane().onStop(first.id));
  await w.until(() => w.saved(first.id).at(-1)?.queuedMessages?.length && !pane().session.busy);
  await w.wait(700);
  const saved = JSON.parse(JSON.stringify(w.saved(first.id).at(-1))) as Session;
  await w.close();
  open = undefined;

  mockIPC((cmd) => (cmd === "session_get" ? saved : null));
  const loaded = (await getSession(first.id))!;
  const again = await start([loaded], [newTab(first.id)], claude);
  await again.act(() => named(again, /^Resume/).click());
  await again.until(() => texts(again.saved(first.id).at(-1))?.some((text) => text?.startsWith("Continue from")));
  expect(texts(again.saved(first.id).at(-1))).not.toContain("the next thing");
  expect(queueText(again)).toContain("the next thing");
}, 60_000);

it("Retry of a first message whose project was missing sends that message, not Continue", async () => {
  const empty: Session = { ...newSession("claude", "/work/demo") };
  let there = false;
  const w = await start([empty, chat("Second")], [newTab(empty.id)], {
    resolve_project_location: (args) => (there ? { path: args.path, identity: "1" } : null),
    harness_resolve_claude: () => ({ path: "/bin/claude", version: "2" }),
  } as never);
  await w.type("the first message");
  await w.press("Enter");
  await w.until(() => named(w, /^Retry/));
  there = true;
  await w.act(() => named(w, /^Retry/).click());
  await w.until(() => texts(w.saved(empty.id).at(-1))?.includes("the first message"));
  expect(texts(w.saved(empty.id).at(-1))?.some((text) => text?.startsWith("Continue"))).toBe(false);
}, 60_000);

const CONTINUE = "Continue from where you left off.";
const claude = { harness_resolve_claude: () => ({ path: "/bin/claude", version: "2" }), harness_exec: () => "2.1.0 (Claude Code)" };
const sent = (w: Window, id: string) => (texts(w.saved(id).at(-1)) ?? []).filter((text) => text === CONTINUE).length;
/** As the start restores a chat whose agent was working at the quit. */
const interrupted = (more: Partial<Session> = {}) => {
  const session = chat("First", { providerSessionId: "p1", ...more });
  return { ...session, blocks: [...session.blocks, { id: "i", role: "system" as const, text: "Turn interrupted when Ante Desktop quit.", notice: "interrupt" as const }] };
};
const row = (text: string) => ({ id: "q1", text, attachments: [], origin: "desktop" as const });

/** Whether an agent was started for a chat. The probe that asks Claude for its models is a process too, and starts whenever the list is old. */
const agentStarted = (w: Window) =>
  w.calls.some((call) => call.cmd === "harness_spawn" && !String(call.args.sessionId).startsWith("ante-claude-probe"));

it("removing the last queued message after a restart starts nothing", async () => {
  let yes = false;
  const first = interrupted({ queueStatus: "paused", queuedMessages: [row("no longer wanted")] });
  const w = await start([first], [newTab(first.id)], { ...claude, "plugin:dialog|message": () => (yes ? "Remove" : "Cancel") } as never, []);
  await w.act(() => button(w, "Remove queued message").click());
  await w.wait(50);
  expect(queueText(w)).toContain("no longer wanted");
  yes = true;
  await w.act(() => button(w, "Remove queued message").click());
  await w.until(() => !queueText(w));
  await w.wait(300);
  expect(agentStarted(w)).toBe(false);
  expect(sent(w, first.id)).toBe(0);
}, 60_000);

it("a chat stopped by the quit goes on by itself once, and not again when that failed and its row is removed", async () => {
  const first = interrupted();
  let there = false;
  const w = await start([first], [newTab(first.id)], {
    ...claude,
    resolve_project_location: (args: { path: string }) => (there ? { path: args.path, identity: "1" } : null),
    "plugin:dialog|message": () => "Remove",
  } as never, [first.id]);
  await w.until(() => queueText(w).includes(CONTINUE));
  there = true;
  await w.act(() => button(w, "Remove queued message").click());
  await w.until(() => !queueText(w));
  await w.wait(300);
  expect(sent(w, first.id)).toBe(0);
  await w.close();
  open = undefined;

  const second = interrupted();
  const again = await start([second], [newTab(second.id)], claude, [second.id]);
  await again.until(() => sent(again, second.id) === 1);
}, 60_000);

it("Retry of a Continue that failed sends it once, and the queued message after it", async () => {
  const first = chat("First", { queueStatus: "paused", queuedMessages: [row("the next thing")] });
  first.blocks[0] = { ...first.blocks[0], startedAt: 1, durationMs: 5, cutShort: true };
  let there = false;
  const w = await start([first], [newTab(first.id)], {
    ...claude,
    resolve_project_location: (args: { path: string }) => (there ? { path: args.path, identity: "1" } : null),
  } as never);
  await w.act(() => named(w, /^Resume/).click());
  await w.until(() => queueText(w).includes(CONTINUE) && named(w, /^Retry/));
  // Again without the folder: still one.
  await w.act(() => named(w, /^Retry/).click());
  await w.until(() => named(w, /^Retry/));
  await w.wait(100);
  expect(queueText(w).split(CONTINUE)).toHaveLength(2);
  there = true;
  await w.act(() => named(w, /^Retry/).click());
  await w.until(() => sent(w, first.id) === 1);
  expect(w.saved(first.id).at(-1)?.queuedMessages?.map((message) => message.text)).toEqual(["the next thing"]);
}, 60_000);

it("a phone turn that goes on after its usage limit stays within the mode the phone showed, also with a draft saved since", async () => {
  const first = chat("First", { runtimeMode: "auto", providerSessionId: "p1", usageLimit: { resetsAt: Date.now() - 3_600_000, resumeAtReset: true } });
  first.blocks[0] = { ...first.blocks[0], startedAt: 1, durationMs: 5, origin: "phone", shownMode: "supervised" };
  first.blocks.push({ id: "d", role: "user", text: "for later", draft: true });
  setPhoneHome("/home/me");
  recordCanonicalPaths({ "/work/demo": "/work/demo", "/home/me": "/home/me" });
  const w = await start([first], [newTab(first.id)], claude);
  const modeOf = () => {
    const args = (w.calls.find((call) => call.cmd === "harness_spawn" && call.args.sessionId === first.id)?.args.args ?? []) as string[];
    return args[args.indexOf("--permission-mode") + 1];
  };
  await w.until(modeOf);
  expect(modeOf()).toBe("default");
}, 60_000);

it("a Continue sent after the usage limit takes the place of one that failed before", async () => {
  const first = chat("First", {
    providerSessionId: "p1",
    usageLimit: { resetsAt: Date.now() - 3_600_000, resumeAtReset: true },
    queueStatus: "paused",
    queuedMessages: [{ id: "c1", text: CONTINUE, attachments: [], origin: "desktop", continues: true, error: "gone" }, row("the next thing")],
  });
  first.blocks[0] = { ...first.blocks[0], startedAt: 1, durationMs: 5, cutShort: true, origin: "desktop" };
  const w = await start([first], [newTab(first.id)], claude);
  await w.until(() => sent(w, first.id) === 1);
  expect(w.saved(first.id).at(-1)?.queuedMessages?.map((message) => message.text)).toEqual(["the next thing"]);
}, 60_000);

/** A phone turn that was shown as supervised, in a listed project whose own mode is auto. */
const shownSupervised = () => {
  const first = chat("First", { runtimeMode: "auto", providerSessionId: "p1", queueStatus: "paused", queuedMessages: [row("the next thing")] });
  first.blocks[0] = { ...first.blocks[0], startedAt: 1, durationMs: 5, cutShort: true, origin: "phone", shownMode: "supervised" };
  setPhoneHome("/home/me");
  recordCanonicalPaths({ "/work/demo": "/work/demo", "/home/me": "/home/me" });
  return first;
};
const modeOf = (w: Window, id: string) => {
  const args = (w.calls.find((call) => call.cmd === "harness_spawn" && call.args.sessionId === id)?.args.args ?? []) as string[];
  return args[args.indexOf("--permission-mode") + 1];
};

it("a Continue that waits keeps the mode the phone showed, also when it is steered", async () => {
  const first = shownSupervised();
  let there = false;
  const w = await start([first], [newTab(first.id)], {
    ...claude,
    resolve_project_location: (args: { path: string }) => (there ? { path: args.path, identity: "1" } : null),
  } as never);
  await w.act(() => named(w, /^Resume/).click());
  await w.until(() => named(w, /^Retry/));
  const waiting = () => w.saved(first.id).at(-1)?.queuedMessages?.find((message) => message.continues);
  await w.until(() => waiting()?.error);
  expect(waiting()).toMatchObject({ origin: "phone", shownMode: "supervised" });
  there = true;
  const pane = shown.pane as { onSteerQueuedMessage: (id: string, message: string) => void };
  await w.act(() => pane.onSteerQueuedMessage(first.id, waiting()!.id));
  await w.until(() => modeOf(w, first.id));
  expect(modeOf(w, first.id)).toBe("default");
}, 60_000);

it("a message the agent never had is offered after a restart, and sent again only by the person", async () => {
  const first = markTurnInterrupted({
    ...chat("First", { providerSessionId: "p1", busy: true }),
    blocks: [{ id: "a", role: "user", text: "before", startedAt: 1, durationMs: 5 }, { id: "b", role: "assistant", text: "done" }, { id: "c", role: "user", text: "the new request", startedAt: 9, origin: "desktop" }],
  });
  const w = await start([first], [newTab(first.id)], claude, continuesAlone([first], new Set([first.id])));
  await w.wait(300);
  expect(agentStarted(w)).toBe(false);
  // The transcript draws no rows without a height. This is what its Retry button calls.
  const pane = shown.pane as { session: Session; onRetryInterrupted: (id: string) => void };
  expect(interruptedRetryPrompt(pane.session)?.text).toBe("the new request");
  await w.act(() => pane.onRetryInterrupted(first.id));
  await w.until(() => agentStarted(w));
  expect(texts(w.saved(first.id).at(-1))?.filter((text) => text === "the new request")).toHaveLength(2);
  expect(sent(w, first.id)).toBe(0);
}, 60_000);

it("says that a worker's result was brought in when only its worktree stays", async () => {
  const bind = vi.spyOn(orchestrator, "bind");
  const kept = "The worktree /work/tree was kept.";
  const tree = (path: string) => ({ path, branch: null, head: "1", isMain: path === "/work/demo", locked: false, prunable: false, missing: false, dirty: false, unpushed: 0, sessionIds: [] });
  const lead = chat("Lead");
  const w = await start([lead], [newTab(lead.id)], {
    git_worktrees: () => ({ worktrees: [tree("/work/demo"), tree("/work/tree")], defaultRoot: "/work" }),
    session_checkpoint_apply: () => ({ files: ["a.txt"], alreadyApplied: 0 }),
    session_checkpoint_cleanup_safe: () => true,
    git_orchestration_worktree_remove: () => Promise.reject(kept),
  });
  const host = bind.mock.lastCall![0];
  const run = { leadId: lead.id, cwd: "/work/demo", workspace: { kind: "project", projectCwd: "/work/demo", checkoutCwd: "/work/demo" } } as Parameters<typeof host.cleanupWorker>[0];
  const task = { id: "t", sessionId: "worker", workspace: { kind: "worktree", checkoutCwd: "/work/tree" } } as Parameters<typeof host.cleanupWorker>[1];
  const outcome = async (onlyIfUnchanged: boolean) => {
    let said: unknown;
    await w.act(() => host.cleanupWorker(run, task, onlyIfUnchanged).then(() => undefined, (error: unknown) => void (said = error)));
    await w.until(() => said);
    return said;
  };
  expect(await outcome(false)).toMatchObject({ message: `The worker's result was brought in. ${kept}` });
  // Nothing was brought in from one that is removed unused.
  expect(await outcome(true)).toBe(kept);
}, 60_000);

it("deleting one chat asks first: Cancel keeps it", async () => {
  const first = chat("First");
  let yes = false;
  const w = await start([first, chat("Second")], [newTab(first.id)], { "plugin:dialog|message": () => (yes ? "Delete" : "Cancel") });
  const said = () => w.calls.filter((call) => call.cmd === "plugin:dialog|message").map((call) => String(call.args.message));
  await deleteFromSidebar(w, "First");
  await w.until(() => said().length === 1);
  await w.wait(50);
  expect(said()[0]).toContain("Delete “First”?");
  expect(called(w, "session_delete")).toBe(false);
  yes = true;
  await deleteFromSidebar(w, "First");
  await w.until(() => called(w, "session_delete"));
}, 60_000);

it("deleting several chats names the text in them that was never sent", async () => {
  const [first, second] = [chat("First"), chat("Second")];
  const w = await start([first, second], [newTab(first.id), newTab(second.id)], { "plugin:dialog|message": () => "Cancel" });
  const said = () => w.calls.filter((call) => call.cmd === "plugin:dialog|message").map((call) => String(call.args.message));
  await w.act(() => setComposerDraft(second.id, "a long plan"));
  for (const { id } of [first, second]) {
    const row = document.querySelector(`[data-session-card="${id}"]`)!;
    await w.act(() => row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
  }
  await deleteFromSidebar(w, "First");
  await w.until(() => said().length === 1);
  expect(said()[0]).toBe("Delete 2 selected conversations? What you typed or attached in “Second” was never sent and is lost. This can’t be undone.");
  await w.wait(50);
  expect(called(w, "session_delete")).toBe(false);
}, 60_000);

it("closing a chat with text that was never sent asks first: Cancel keeps it and the text", async () => {
  const first = chat("First");
  const empty = newSession("claude", "/work/demo");
  let yes = false;
  const tab = newTab(first.id);
  const w = await start([first, empty], [{ ...tab, layout: splitPane(tab.layout, first.id, "right", empty.id) }], { "plugin:dialog|message": () => (yes ? "Close" : "Cancel") });
  const said = () => w.calls.filter((call) => call.cmd === "plugin:dialog|message").map((call) => String(call.args.message));
  const pane = () => shown.pane as { onClose: (id: string) => void };
  await w.act(() => setComposerDraft(empty.id, "a long plan"));
  await w.act(() => pane().onClose(empty.id));
  await w.until(() => said().length === 1);
  expect(said()[0]).toContain("never sent and will be lost");
  await w.wait(50);
  expect(composerHolds(empty.id)).toBe(true);
  yes = true;
  await w.act(() => pane().onClose(empty.id));
  await w.until(() => said().length === 2);
  await w.wait(50);
  await w.act(() => pane().onClose(empty.id));
  await w.wait(50);
  expect(said()).toHaveLength(2);
}, 60_000);

it("a pin that is not saved says so, and does not look pinned", async () => {
  const first = chat("First");
  const w = await start([first, chat("Second")], [newTab(first.id)], {
    session_set_pinned: () => Promise.reject(new Error("disk full")),
    "plugin:dialog|message": () => "Ok",
  });
  const menu = async () => {
    await w.act(() => button(w, "Archive First").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    return [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((entry) => /^(Pin|Unpin)/.test(entry.textContent ?? ""))!;
  };
  const pin = await menu();
  expect(pin.textContent).toMatch(/^Pin/);
  await w.act(() => pin.click());
  await w.until(() => w.calls.some((call) => call.cmd === "plugin:dialog|message" && /Could not pin[\s\S]*disk full/.test(String(call.args.message))));
  expect((await menu()).textContent).toMatch(/^Pin/);
}, 60_000);

it("removing a project asks about a terminal that is busy there, and Cancel keeps the project", async () => {
  const first = chat("First");
  const terminal = { ...newFileTab("Terminal", "/work/demo"), id: "term", terminal: true };
  const tab = newTab(first.id);
  const w = await start([first], [
    {
      ...tab,
      layout: { type: "split", id: "split", dir: "row", sizes: [0.5, 0.5], children: [tab.layout, { type: "leaf", id: "pane" }] } as never,
      terminalPanes: [{ id: "pane", files: [terminal], activeFileId: "term" }],
    },
  ], { pty_status: () => ({ foreground: "vim" }), "plugin:dialog|message": () => "Cancel" });
  const { onRemoveProject } = shown.menu as { onRemoveProject: (path: string, options: { purgeData: boolean }) => Promise<unknown> };
  let removed: unknown;
  await w.act(async () => void (removed = await onRemoveProject("/work/demo", { purgeData: false })));
  expect(removed).toBe(false);
  expect(w.calls.some((call) => call.cmd === "plugin:dialog|message")).toBe(true);
  expect(button(w, "Close First")).toBeTruthy();
}, 60_000);

it.each(["queue", "steer", undefined] as const)("a saved draft that is sent is gone from the chat, and only that one (%s)", async (followUpBehavior) => {
  const first = chat("First", { providerSessionId: "p1" });
  first.blocks.push({ id: "d", role: "user", text: "deploy", draft: true }, { id: "e", role: "user", text: "other draft", draft: true });
  const w = await start([first], [newTab(first.id)], claude);
  const pane = () => shown.pane as { session: Session; onSubmit: (...args: unknown[]) => unknown };
  const drafts = () => pane().session.blocks.filter((block) => block.draft).map((block) => block.text);
  if (followUpBehavior) {
    await w.act(() => pane().onSubmit(first.id, "a long task", []));
    await w.until(() => pane().session.busy);
  }
  await w.act(() => pane().onSubmit(first.id, "deploy", [], { draftBlockId: "d", ...(followUpBehavior ? { followUpBehavior } : {}) }));
  await w.until(() => drafts().length === 1);
  expect(drafts()).toEqual(["other draft"]);
  // It went somewhere: into the queue or into the chat.
  const queued = (pane().session.queuedMessages ?? []).map((message) => message.text);
  const said = pane().session.blocks.filter((block) => !block.draft).map((block) => block.text);
  expect([...queued, ...said].filter((text) => text === "deploy")).toHaveLength(1);
  if (followUpBehavior === "queue") expect(queued).toEqual(["deploy"]);
}, 60_000);

it("a saved draft that waits behind another message of an Ante is gone from its chat", async () => {
  const { createAnte, saveAnteSessionId } = await import("../features/antes/model/ante");
  const first = chat("First", { queueStatus: "paused", queuedMessages: [row("before it")] });
  first.blocks.push({ id: "d", role: "user", text: "deploy", draft: true }, { id: "e", role: "user", text: "other draft", draft: true });
  saveAnteSessionId(createAnte().id, first.id);
  const w = await start([first], [newTab(first.id)], claude);
  const pane = () => shown.pane as { session: Session; onSubmit: (...args: unknown[]) => unknown };
  await w.act(() => pane().onSubmit(first.id, "deploy", [], { draftBlockId: "d" }));
  await w.until(() => pane().session.queuedMessages?.some((message) => message.text === "deploy"));
  expect(pane().session.blocks.filter((block) => block.draft).map((block) => block.text)).toEqual(["other draft"]);
  // Until its entrance is over: happy-dom reports an animation that is cancelled, a browser does not.
  await w.wait(600);
}, 60_000);

it("a Grok chat whose access was lowered hands Grok a note of what was said, for a new session", async () => {
  const { grokAdapter } = await import("../integrations/harness/providers/grok/grokAdapter");
  const turns: SendTurnInput[] = [];
  const send = vi.spyOn(grokAdapter, "sendTurn").mockImplementation(async (input) => void turns.push(input));
  try {
    const first = chat("First", { harness: "grok", model: "grok:grok-4.6", providerSessionId: "p1", runtimeMode: "supervised" });
    const fresh = chat("Second", { harness: "grok", model: "grok:grok-4.6" });
    const w = await start([first, fresh], [newTab(first.id), newTab(fresh.id)], { harness_resolve_grok: () => ({ path: "/bin/grok" }) });
    const pane = () => shown.pane as { onSubmit: (...args: unknown[]) => unknown };
    await w.act(() => pane().onSubmit(first.id, "and now this", []));
    await w.until(() => turns.length === 1);
    expect(turns[0].text).toContain("and now this");
    expect(turns[0].text).not.toContain("answer First");
    expect(turns[0].freshText).toContain("and now this");
    expect(turns[0].freshText).toContain("ask First");
    expect(turns[0].freshText).toContain("answer First");
    expect(turns[0].freshText!.split("and now this")).toHaveLength(2);
    // A chat that Grok has not seen yet has nothing to hand over.
    await w.act(() => pane().onSubmit(fresh.id, "hello", []));
    await w.until(() => turns.length === 2);
    expect(turns[1].freshText).toBeUndefined();
  } finally {
    send.mockRestore();
  }
}, 60_000);

it("an automation set to an agent Ante no longer runs fails once for each time it is due, and says why", async () => {
  const automation = {
    id: "a1", name: "Nightly", prompt: "look around", harness: "pi", model: "m", modelSettings: {}, cwd: "/work/demo",
    workspaceMode: "current", reuseSession: false, runtimeMode: "supervised", scheduleKind: "daily", minute: 0, time: "09:00",
    dayOfWeek: 1, missedRunGraceMinutes: 720, enabled: true, nextRunAt: Date.now() - 1000, createdAt: 1, updatedAt: 1,
    triggers: [{ id: "t", kind: "time", scheduleKind: "daily", minute: 0, time: "09:00", dayOfWeek: 1 }],
  };
  type Run = { id: string; automationId: string; trigger: string; status: string; error?: string | null; prompt: string; scheduledFor: number; createdAt: number };
  const run = (id: string, trigger: string): Run => ({ id, automationId: "a1", trigger, status: "pending", prompt: "look around", scheduledFor: 1, createdAt: 1 });
  // As the store does it: a claim moves the schedule on, and only a pending run is taken up at the next start.
  const runs = [run("left", "scheduled")];
  const updates: string[] = [];
  const first = chat("First");
  const w = await start([first], [newTab(first.id)], {
    automations_list: () => [{ ...automation }],
    automation_runs_recover: () => runs.filter((entry) => entry.status === "pending").map((entry) => ({ automation, run: entry })),
    automations_claim_due: ({ expectedNextRunAt, nextRunAt }) => {
      if (expectedNextRunAt !== automation.nextRunAt) return null;
      automation.nextRunAt = nextRunAt as number;
      runs.push(run("due", "scheduled"));
      return { automation: { ...automation }, run: runs.at(-1) };
    },
    automation_run_update: ({ runId, status, error }) => {
      updates.push(`${runId} ${status}`);
      return Object.assign(runs.find((entry) => entry.id === runId)!, { status, error });
    },
  });
  const failed = { status: "failed", error: "Ante no longer runs Pi. Choose another agent for this automation." };
  await w.until(() => runs.length === 2 && runs.every((entry) => entry.status === "failed"));
  expect(runs).toEqual([expect.objectContaining({ id: "left", ...failed }), expect.objectContaining({ id: "due", ...failed })]);
  for (let i = 0; i < 3; i++) {
    await w.act(() => document.dispatchEvent(new Event("visibilitychange")));
    await w.wait(50);
  }
  expect(updates).toEqual(["left failed", "due failed"]);
  expect(automation.nextRunAt).toBeGreaterThan(Date.now());
  // No chat is made for it, and nothing is started.
  expect(w.calls.some((call) => call.cmd === "session_upsert" && (call.args.session as Session).harness === "pi")).toBe(false);
  expect(w.calls.some((call) => call.cmd === "harness_spawn" && String(call.args.provider) === "pi")).toBe(false);
}, 60_000);

it("stepping in the tab to another project's chat opens that chat in its own tab", async () => {
  const first = chat("First");
  // It waits, so it leads the list in every project.
  const far = chat("Far", { cwd: "/work/other", busy: true, pendingQuestion: { requestId: 1, questions: [] } });
  const w = await start([first, far], [newTab(first.id)]);
  const rows = () => [...w.host.querySelectorAll<HTMLElement>("[data-session-card]")].map((row) => row.title);
  const openRow = () => w.host.querySelector<HTMLElement>('[data-session-card]:has([aria-current="true"])')?.title;
  const strip = () => [...w.host.querySelectorAll("button")].map((entry) => entry.getAttribute("aria-label")).filter((name) => /^Close (First|Far)$/.test(name ?? ""));
  await w.until(() => rows().join() === "Far,First");
  expect(strip()).toEqual(["Close First"]);
  await w.press("ArrowUp", { ctrlKey: true });
  await w.until(() => openRow() === "Far");
  expect(strip()).toEqual(["Close Far"]);
  // The chat it came from still has its tab, in its own project.
  await w.press("[", { ctrlKey: true });
  await w.until(() => openRow() === "First");
  expect(strip()).toEqual(["Close First"]);
}, 60_000);

it("shows a chat that waits in another window, and opens it there", async () => {
  const first = chat("First");
  const w = await start([first], [newTab(first.id)], { workspace_claim_session: () => false, workspace_reveal_session: () => true });
  const heard = (event: string, payload: unknown) =>
    w.act(() => {
      for (const { args } of w.calls.filter((call) => call.cmd === "plugin:event|listen" && call.args.event === event))
        (window as unknown as { __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void } }).__TAURI_INTERNALS__.runCallback(args.handler as number, { event, id: 1, payload });
    });
  const far = { id: "far", openId: "far", state: "waiting", kind: "question", since: 1, title: "Far", cwd: "/work/other", harness: "codex" };
  await heard("workspace_attention", { from: "window-2", chats: [far] });
  const row = () => w.host.querySelector<HTMLElement>('[data-session-group="waiting"] [data-session-card="far"]');
  await w.until(row);
  await w.act(() => row()!.click());
  const reveals = () => w.calls.filter((call) => call.cmd === "workspace_reveal_session").map((call) => call.args.sessionId);
  await w.until(() => reveals().length === 1);
  expect(reveals()).toEqual(["far"]);
  // Stepping to it with the keyboard goes there too.
  await w.wait(100);
  await w.press("ArrowUp", { ctrlKey: true });
  await w.until(() => reveals().length === 2);
  // No copy of it here.
  expect(w.calls.some((call) => call.cmd === "session_get" && call.args.sessionId === "far")).toBe(false);
  await heard("workspace_attention", { from: "window-2", chats: [] });
  await w.until(() => !row());
}, 60_000);
