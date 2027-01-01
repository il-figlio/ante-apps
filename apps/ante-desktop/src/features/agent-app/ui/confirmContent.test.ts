// @vitest-environment happy-dom
// What the desktop's own dialog shows before an app action is allowed: every value given, everything it changes as
// that is now, and nothing that hides or reorders text. The actions come from the catalog: a new one that changes
// anything has to be put in a list here.
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { newSession, type Session } from "../../sessions/model/session";
import type { Habit } from "../../antes/model/anteHabits";
import { visible } from "../../mobile/model/phoneToolApprovals";

/** Reads as "x" and hides a right-to-left override, a zero-width space and a tag character. */
const HIDDEN = "x\u202e\u200b\u{e0041}";
const h = (text: string) => `${text}${HIDDEN}`;

const automations = vi.hoisted(() => ({ list: [] as Record<string, unknown>[], saved: [] as unknown[] }));
vi.mock("../../mobile/model/operatorLink", () => import("../../mobile/model/operatorLink.memory"));
vi.mock("../../../integrations/harness/core/availability", () => ({ isHarnessAvailable: () => true }));
vi.mock("../../automations/model/automations", async (original) => ({
  ...(await original<object>()),
  listAutomations: async () => automations.list,
  setAutomationEnabled: async (automation: object, enabled: boolean) => {
    automations.saved.push({ ...automation, enabled });
    return { ...automation, enabled };
  },
}));
import { handleAgentApp, type AgentAppHost } from "../model/agentApp";
import { answerAgentAppConfirmation, resetAgentAppConfirmations, subscribeAgentAppConfirmations } from "../model/agentAppConfirm";
import { BUILT_IN_CATALOG } from "../model/agentAppCatalog";
import { AgentAppConfirmDialog } from "./AgentAppConfirmDialog";

const PROJECT = "/tmp/project";
const DAILY = { kind: "daily", time: "09:00" };

function fixture() {
  const chief: Session = { ...newSession("claude", PROJECT, "claude:test"), id: "chief-session", title: h("Chief") };
  const target: Session = { ...newSession("codex", "/tmp/elsewhere", "codex:test"), id: "target", title: h("Target") };
  const habits: Habit[] = [
    {
      id: "h-1", name: h("Deploy watcher"), instructions: h("deploy main"), enabled: false,
      schedule: { scheduleKind: "daily", minute: 0, time: "09:00", dayOfWeek: 1 }, createdAt: 0, nextRunAt: 0,
    },
  ];
  automations.list = [
    {
      id: "auto-1", name: h("Nightly"), prompt: h("tidy the repo"), harness: "claude", model: "claude:test", cwd: PROJECT,
      workspaceMode: "current", runtimeMode: "full-access", enabled: false, triggerKind: "schedule",
      scheduleKind: "daily", minute: 0, time: "02:00", dayOfWeek: 1,
    },
  ];
  automations.saved = [];
  const state = {
    /** How often the agent still has the project "elsewhere". */
    lookups: 0,
    memory: `- 2026-10-01 · ${h("the server is called blue")}\n`,
    soul: h("be kind"),
    note: { id: "note-1", title: h("Buy milk"), body: h("two litres"), tags: [], kind: "note", createdAt: 0, updatedAt: 1, status: "open" },
  };
  const writes: string[] = [];
  const wrote = (what: string) => vi.fn(async () => void writes.push(what));
  const host = {
    start: wrote("start"),
    stop: wrote("stop"),
    remove: wrote("remove"),
    send: vi.fn(async () => (writes.push("send"), {})),
    draft: vi.fn(async () => (writes.push("draft"), {})),
    sessions: async () => [{ id: "target" }],
    session: async (id: string) => (id === "target" ? target : null),
    worktrees: async () => ({ worktrees: [], defaultRoot: "/tmp" }),
    note: async (id: string) => (id === "note-1" ? state.note : null),
    notes: async () => [state.note],
    itemTools: { folders: async () => [], deleteItem: wrote("item"), config: async () => ({ kinds: [], statuses: [] }), agentIds: () => [] },
    habits: {
      load: async () => habits,
      update: async (_id: string, change: (all: Habit[]) => { habits: Habit[]; result: unknown }) => {
        const next = change(habits);
        habits.splice(0, habits.length, ...next.habits);
        writes.push("habits");
        return next.result;
      },
    },
    antes: {
      list: () => [{ id: "ante-2", name: h("Helper") }],
      update: wrote("ante"),
      create: vi.fn(async () => ({ id: "ante-3" })),
      archive: () => true,
    },
    isAnte: (id: string) => id === chief.id,
    anteOf: (id: string) =>
      id === chief.id ? { id: "ante-workspace", projects: state.lookups-- > 0 ? [PROJECT, "/tmp/elsewhere"] : [PROJECT] } : undefined,
    turnOrigin: () => "desktop",
    projectPaths: () => [PROJECT, "/tmp/elsewhere"],
    chiefAnteId: () => "ante-workspace",
    readAgentFile: async () => ({ text: state.memory, hash: "h" }),
    writeAgentFile: vi.fn(async () => (writes.push("file"), "h2")),
    agentFiles: async () => ({ soul: state.soul, soulHash: "h1", memory: state.memory, topics: [] }),
    now: () => new Date(2026, 9, 4, 12),
  };
  const run = (action: string, input: Record<string, unknown>) =>
    handleAgentApp(chief, "req1", action, input, host as unknown as AgentAppHost);
  return { run, state, habits, writes, host };
}

/** Each action that asks: a call with every value it takes, what must be shown besides, and what may change meanwhile. */
/** `lookups`: the agent loses the project after so many looks at it, the only way to get to that question. */
type Case = { lookups?: number; input: Record<string, unknown>; now?: string[]; meanwhile?: (f: ReturnType<typeof fixture>) => void };
const habitNow = [h("Deploy watcher"), h("deploy main"), "now paused", "Daily at"];
const otherHabit = (f: ReturnType<typeof fixture>) => void (f.habits[0] = { ...f.habits[0], instructions: "something else" });
const otherMemory = (f: ReturnType<typeof fixture>) => void (f.state.memory = f.state.memory.replace("the server", "the old server"));
const otherSoul = (f: ReturnType<typeof fixture>) => void (f.state.soul = "be quick");
const otherAutomation = () => void (automations.list = [{ ...automations.list[0], prompt: "something else" }]);
const memoryNow = [h("the server is called blue")];
const change = { id: "h-1", name: h("Weather"), enabled: true, schedule: { kind: "hourly", minute: 5 } };
const ASKS: Record<string, Case[]> = {
  "soul.update": [{ input: { text: h("new soul"), expectedHash: "h1" }, now: [h("be kind")], meanwhile: otherSoul }],
  "memory.add": [{ input: { fact: h("likes tea"), until: "2027-01-01" } }],
  "memory.replace": [{ input: { find: "called blue", fact: h("it is green") }, now: memoryNow, meanwhile: otherMemory }],
  "memory.remove": [{ input: { find: "called blue" }, now: memoryNow, meanwhile: otherMemory }],
  "habits.add": [{ input: { name: h("Digest"), instructions: h("sum up"), schedule: DAILY }, now: ["Daily at"] }],
  "habits.update": [
    { input: change, now: habitNow, meanwhile: otherHabit },
    { input: { id: "h-1", instructions: h("new text") }, now: habitNow, meanwhile: otherHabit },
  ],
  "habits.run": [{ input: { id: "h-1" }, now: habitNow, meanwhile: otherHabit }],
  "habits.remove": [{ input: { id: "h-1" }, now: habitNow, meanwhile: otherHabit }],
  "automations.setEnabled": [
    { input: { id: "auto-1", enabled: true }, now: [h("Nightly"), h("tidy the repo"), "full-access", "now paused", "Daily at"], meanwhile: otherAutomation },
  ],
  "antes.update": [
    { input: { id: "ante-2", habit: { op: "update", ...change } }, now: [...habitNow, h("Helper")], meanwhile: otherHabit },
    { input: { id: "ante-2", habit: { op: "add", name: h("Digest"), instructions: h("sum up"), schedule: DAILY } }, now: [h("Helper"), "Daily at"] },
    { input: { id: "ante-2", name: h("New"), soul: h("new soul"), soulHash: "h1", identity: { mascot: h("cat") }, providerDefaults: { model: h("m") } }, now: [h("be kind")], meanwhile: otherSoul },
  ],
  "items.delete": [{ input: { id: "note-1" }, now: [h("Buy milk"), h("two litres")], meanwhile: (f) => void (f.state.note = { ...f.state.note, body: "now important" }) }],
  // These ask when the project is not the agent's any more by the time they would run.
  "sessions.send": [{ lookups: 1, input: { sessionId: "target", project: "/tmp/elsewhere", prompt: h("go"), notifyOnComplete: false }, now: [h("Target"), "/tmp/elsewhere", "supervised"] }],
  "sessions.start": [{ lookups: 2, input: { project: "/tmp/elsewhere", prompt: h("go"), runtimeMode: "full-access", notifyOnComplete: false }, now: ["/tmp/elsewhere", "full-access"] }],
  "sessions.stop": [{ lookups: 1, input: { sessionId: "target", project: "/tmp/elsewhere" }, now: [h("Target")] }],
  "sessions.archive": [{ lookups: 1, input: { sessionId: "target", project: "/tmp/elsewhere" }, now: [h("Target")] }],
  "sessions.delete": [{ lookups: 1, input: { sessionId: "target", project: "/tmp/elsewhere" }, now: [h("Target")] }],
};
for (const action of ["add", "replace", "remove"]) ASKS[`chief.memory.${action}`] = ASKS[`memory.${action}`];

/** Changes something without this dialog, in a turn the person started at the desktop. */
const DOES_NOT_ASK = [
  "sessions.draft", "worktrees.create", "folders.move", "notes.write", "browse.call", "artifacts.write", "chat.card",
  "items.create", "items.update", "items.move", "itemFolders.create", "itemFolders.rename", "browse.end",
  "markets.watchlist.add", "markets.watchlist.remove", "markets.alerts.pause", "markets.open", "automations.run",
  "views.open", "antes.create", "antes.archive", "attention.raise", "preview.open", "preview.screenshot",
];

const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
const shown = () => document.querySelector('[data-testid="agent-app-confirm"]')?.textContent ?? "";
const cases = Object.entries(ASKS).flatMap(([action, list]) => list.map((one, index) => [`${action} ${index + 1}`, action, one] as const));

/** Runs the call until it asks. */
async function ask(f: ReturnType<typeof fixture>, action: string, input: Record<string, unknown>, lookups = 0) {
  f.state.lookups = lookups;
  mount(createElement(AgentAppConfirmDialog));
  let waiting: string | undefined;
  const stop = subscribeAgentAppConfirmations((list) => void (waiting = list[0]?.id));
  let result!: Promise<unknown>;
  await act(async () => {
    result = f.run(action, input);
    result.catch(() => undefined);
    await vi.waitFor(() => expect(waiting, `${action} did not ask`).toBeDefined());
  });
  const answer = (allowed: boolean) => act(async () => answerAgentAppConfirmation(waiting!, allowed));
  return { result, answer, stop };
}

beforeEach(() => resetAgentAppConfirmations());
afterEach(() => {
  cleanupMounted();
  resetAgentAppConfirmations();
});

describe("the question before an app action", () => {
  it("is asked for the listed actions and no others", () => {
    const changing = BUILT_IN_CATALOG.filter((entry) => entry.mutates || entry.destructive).map((entry) => entry.name);
    expect(changing.filter((name) => !ASKS[name] && !DOES_NOT_ASK.includes(name)), "say here whether it asks").toEqual([]);
    expect([...Object.keys(ASKS), ...DOES_NOT_ASK].filter((name) => !changing.includes(name))).toEqual([]);
  });

  it.each(cases)("%s shows every value given and everything it changes, with nothing hidden", async (_name, action, { input, now, lookups }) => {
    const f = fixture();
    const { result, answer } = await ask(f, action, input, lookups);
    const text = shown();
    for (const value of [...strings(input), ...(now ?? [])]) expect(text, value).toContain(visible(value));
    expect(text).not.toMatch(/[\u202e\u200b]|\u{e0041}/u);
    expect(f.writes).toEqual([]);
    await answer(false);
    await expect(result).rejects.toThrow("the user declined it");
    expect(f.writes).toEqual([]);
  });

  it.each(cases.filter(([, , one]) => one.meanwhile))("%s does nothing when what it changes was changed meanwhile", async (_name, action, { input, meanwhile }) => {
    const f = fixture();
    const { result, answer } = await ask(f, action, input);
    meanwhile!(f);
    await answer(true);
    await expect(result).rejects.toThrow("while the user was being asked");
    expect(f.writes).toEqual([]);
    expect(automations.saved).toEqual([]);
  });

  it("applies a chief's change once it is allowed, name and soul together", async () => {
    const f = fixture();
    const { result, answer } = await ask(f, "antes.update", { id: "ante-2", name: "New", soul: "new soul", soulHash: "h1" });
    await answer(true);
    await expect(result).resolves.toMatchObject({ applied: ["name", "soul"] });
    expect(f.writes).toEqual(["file", "ante"]);
  });
});
