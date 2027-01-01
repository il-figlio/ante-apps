import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { vi } from "vitest";
import type { Session } from "../../src/features/sessions/model/session";
import type { WorkspaceTab } from "../../src/features/workspace/model/layout";

type Answer = (args: Record<string, unknown>) => unknown;

/**
 * The whole window, `App` as it is, on a backend that answers with nothing. A test says what a command answers, and
 * may let it wait. Nothing real is started or read: every native call ends here. Needs happy-dom.
 */
export async function openAppWindow(input: {
  sessions: Session[];
  tabs: WorkspaceTab[];
  answers?: Record<string, Answer>;
  /** The chats that the start found stopped by the quit, and that go on by themselves. */
  continues?: string[];
}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const answers: Record<string, Answer> = { ...input.answers };
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockWindows("main");
  let listener = 0;
  mockIPC((cmd, args) => {
    const given = (args ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args: given });
    if (answers[cmd]) return answers[cmd](given);
    if (cmd === "plugin:event|listen") return ++listener;
    if (cmd === "resolve_project_location") return { path: given.path, identity: "1" };
    if (cmd === "session_upsert") {
      const session = given.session as Session;
      return { ...session, createdAt: 1, updatedAt: 1 };
    }
    if (/list|reminders|history|catalog/.test(cmd)) return [];
    return null;
  });
  const { default: App } = await import("../../src/app/App");
  const host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  const root = createRoot(host);
  const resumed = { sessions: input.sessions, tabs: input.tabs, activeTabId: input.tabs[0].id, projectCwd: input.sessions[0].cwd, continues: input.continues };
  await act(async () => root.render(createElement(App, { resumed, history: [], historyCwd: null } as never)));
  const wait = (ms: number) => act(async () => void (await new Promise((done) => setTimeout(done, ms))));
  await wait(100);
  return {
    host,
    answers,
    calls,
    wait,
    act: (work: () => unknown) => act(async () => void (await work())),
    until: (check: () => unknown) => vi.waitFor(async () => {
      await wait(5);
      if (!check()) throw new Error(`Never happened: ${check}`);
    }, { timeout: 5000 }),
    composer: () => host.querySelector<HTMLTextAreaElement>("textarea")!,
    async type(text: string) {
      await act(async () => {
        const area = host.querySelector<HTMLTextAreaElement>("textarea")!;
        area.focus();
        area.value = text;
        area.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    async press(key: string, init: KeyboardEventInit = {}) {
      await act(async () => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
    },
    saved: (id: string) => calls.filter((call) => call.cmd === "session_upsert" && (call.args.session as Session).id === id).map((call) => call.args.session as Session),
    async close() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
