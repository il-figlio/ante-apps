// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import { resetHarnessModelOverlays, setHarnessModels } from "../../sessions/model/models";
import type { AgentFilePath } from "../../antes/model/anteFiles";
import type { Habit } from "../../antes/model/anteHabits";
import type { Automation } from "../../automations/model/automations";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { handleAgentApp, outsideAgentAppProjects, soulChangeDetail, type AgentAppHost } from "./agentApp";
import { createAppReceipts } from "./appReceipts";
import {
  CONFIRM_DETAIL_MAX,
  CONFIRM_TIMEOUT_MS,
  answerAgentAppConfirmation,
  requestAgentAppConfirmation,
  resetAgentAppConfirmations,
  subscribeAgentAppConfirmations,
  type AgentAppConfirmAsk,
  type AgentAppConfirmOutcome,
  type AgentAppConfirmRequest,
} from "./agentAppConfirm";

vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: (id: string) => id === "codex",
}));

const automation = vi.hoisted(() => ({
  setEnabled: vi.fn(),
  list: [] as unknown[],
}));
vi.mock("../../automations/model/automations", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listAutomations: async () => automation.list,
  setAutomationEnabled: async (a: Automation, enabled: boolean) => {
    automation.setEnabled(a.id, enabled);
    return { ...a, enabled };
  },
}));

const storedValues = new Map<string, string>();
vi.stubGlobal("localStorage", {
  clear: () => storedValues.clear(),
  getItem: (key: string) => storedValues.get(key) ?? null,
  setItem: (key: string, value: string) => storedValues.set(key, value),
  removeItem: (key: string) => storedValues.delete(key),
});

beforeEach(() => {
  localStorage.clear();
  automation.setEnabled.mockReset();
  setHarnessModels("codex", [{ id: "codex:test", harness: "codex", name: "Test model", settings: [] }]);
});
afterEach(() => {
  resetHarnessModelOverlays();
  resetAgentAppConfirmations();
  vi.useRealTimers();
});

describe("confirmation broker", () => {
  const ask: AgentAppConfirmAsk = { sessionId: "s", action: "memory.add", summary: "Remember" };

  it("refuses at once when no confirmation UI is mounted", async () => {
    await expect(requestAgentAppConfirmation(ask)).resolves.toBe("unavailable");
  });

  it("passes the user's answer through and clears the request", async () => {
    let seen: readonly AgentAppConfirmRequest[] = [];
    const stop = subscribeAgentAppConfirmations((list) => (seen = list));
    const allowed = requestAgentAppConfirmation(ask);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ action: "memory.add", summary: "Remember", sessionId: "s" });
    answerAgentAppConfirmation(seen[0].id, true);
    await expect(allowed).resolves.toBe("allowed");
    expect(seen).toHaveLength(0);
    const denied = requestAgentAppConfirmation(ask);
    answerAgentAppConfirmation(seen[0].id, false);
    await expect(denied).resolves.toBe("denied");
    stop();
  });

  it("expires well before the CLI tells the agent the app is busy", () => {
    const control = readFileSync(
      resolve(process.cwd(), "src-tauri/src/control.rs"),
      "utf8",
    );
    const body = control.slice(control.indexOf("fn request_deadline"));
    const secs = [...body.slice(0, body.indexOf("\n}\n")).matchAll(/from_secs\((\d+)\)/g)].map((m) => Number(m[1]));
    expect(secs.length).toBeGreaterThan(0);
    // At least 5 s of headroom under the shortest deadline an app action gets.
    expect(CONFIRM_TIMEOUT_MS + 5_000).toBeLessThanOrEqual(Math.min(...secs) * 1000);
  });

  it("asks about an identical call as well: one Allow is for one call", async () => {
    let seen: readonly AgentAppConfirmRequest[] = [];
    subscribeAgentAppConfirmations((list) => (seen = list));
    const first = requestAgentAppConfirmation(ask);
    const second = requestAgentAppConfirmation({ ...ask });
    expect(seen).toHaveLength(2);
    answerAgentAppConfirmation(seen[0].id, true);
    await expect(first).resolves.toBe("allowed");
    expect(seen).toHaveLength(1);
    answerAgentAppConfirmation(seen[0].id, false);
    await expect(second).resolves.toBe("denied");
  });

  it("times out after 25 seconds", async () => {
    vi.useFakeTimers();
    subscribeAgentAppConfirmations(() => {});
    const result = requestAgentAppConfirmation(ask);
    vi.advanceTimersByTime(CONFIRM_TIMEOUT_MS - 1);
    let settled = false;
    void result.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(result).resolves.toBe("timeout");
    expect(CONFIRM_TIMEOUT_MS).toBe(25_000);
  });

  it("refuses waiting requests when the UI goes away", async () => {
    const stop = subscribeAgentAppConfirmations(() => {});
    const result = requestAgentAppConfirmation(ask);
    stop();
    await expect(result).resolves.toBe("unavailable");
  });
});

/** An Ante (projects /tmp/project and /tmp/other) with soul, memory and habits. */
function fixture(answer: AgentAppConfirmOutcome) {
  const source = newSession("codex", "/tmp/project", "codex:test");
  source.id = "agent";
  const files = new Map<string, string>([["MEMORY.md", "## Facts\n- 2026-10-01 old fact\n"]]);
  const write = vi.fn(async (_m: string, path: AgentFilePath, text: string) => {
    files.set(path, text);
    return `${path}@next`;
  });
  let habits: Habit[] = [];
  const confirm = vi.fn(async (_ask: AgentAppConfirmAsk) => answer);
  const host = {
    turnOrigin: () => "desktop",
    isAnte: (id: string) => id === "agent",
    anteOf: (id: string) =>
      id === "agent" ? { id: "ante-1", projects: ["/tmp/project", "/tmp/other"] } : undefined,
    readAgentFile: async (_m: string, path: AgentFilePath) => ({ text: files.get(path) ?? null, hash: "h" }),
    writeAgentFile: write,
    agentFiles: async () => ({
      id: "a",
      dir: "/d",
      soul: "be kind",
      soulHash: "soul-hash",
      memory: files.get("MEMORY.md") ?? "",
      memoryHash: "h",
      memoryPath: "/d/MEMORY.md",
      topics: [],
    }),
    habits: {
      load: async () => habits,
      update: async <T,>(_m: string, change: (list: Habit[]) => { habits: Habit[]; result: T }) => {
        const next = change(habits);
        habits = next.habits;
        return next.result;
      },
    },
    start: vi.fn(async () => {}),
    send: vi.fn(async () => ({ alreadySubmitted: false })),
    sessions: vi.fn(async (cwd: string) => [
      { id: cwd === "/tmp/other" ? "far" : "near", title: "T", harness: "codex", model: "codex:test", busy: false, hasDraft: false, archived: false },
    ]),
    session: vi.fn(async (id: string) =>
      id === "far"
        ? { ...newSession("codex", "/tmp/other"), id }
        : id === "near"
          ? { ...newSession("codex", "/tmp/project"), id }
          : null,
    ),
    worktrees: vi.fn(async () => ({ worktrees: [], defaultRoot: "/tmp/w" })),
    now: () => new Date(2026, 9, 5, 8),
    confirm,
  } as unknown as AgentAppHost;
  const run = (action: string, input: Record<string, unknown> = {}) =>
    handleAgentApp(source, `req${Math.floor(Math.random() * 1e9)}`, action, input, host);
  return { run, host, confirm, write, files, habits: () => habits, setHabits: (h: Habit[]) => (habits = h) };
}

const habitInput = { name: "Digest", instructions: "Summarize the inbox", schedule: { kind: "daily", time: "09:00" } };

describe("persistent and cross-project actions need the user's confirmation", () => {
  it("soul.update", async () => {
    const denied = fixture("denied");
    await expect(denied.run("soul.update", { text: "new soul", expectedHash: "soul-hash" })).rejects.toThrow(
      /soul\.update needs the user's confirmation.*declined/,
    );
    expect(denied.write).not.toHaveBeenCalled();
    expect(denied.confirm.mock.calls[0][0]).toMatchObject({
      action: "soul.update",
      sessionId: "agent",
      detail: expect.stringContaining("- be kind\n  + new soul"),
    });
    const allowed = fixture("allowed");
    await expect(allowed.run("soul.update", { text: "new soul", expectedHash: "soul-hash" })).resolves.toMatchObject({ updated: true });
  });

  it.each([
    ["memory.add", { fact: "likes tea" }],
    ["memory.replace", { find: "old fact", fact: "new fact" }],
    ["memory.remove", { find: "old fact" }],
  ])("%s", async (action, input) => {
    const denied = fixture("timeout");
    await expect(denied.run(action, input)).rejects.toThrow(/nobody answered within 25 seconds/);
    expect(denied.write).not.toHaveBeenCalled();
    expect(denied.confirm).toHaveBeenCalledWith(expect.objectContaining({ action }));
    const allowed = fixture("allowed");
    await allowed.run(action, input);
    expect(allowed.write).toHaveBeenCalled();
  });

  it("habits.add, update, run and remove", async () => {
    const f = fixture("allowed");
    const { habit } = (await f.run("habits.add", habitInput)) as { habit: { id: string } };
    expect(f.habits()).toHaveLength(1);
    f.confirm.mockResolvedValue("denied");
    for (const [action, input] of [
      ["habits.add", habitInput],
      ["habits.update", { id: habit.id, enabled: false }],
      ["habits.run", { id: habit.id }],
      ["habits.remove", { id: habit.id }],
    ] as const) {
      const before = JSON.stringify(f.habits());
      await expect(f.run(action, input)).rejects.toThrow(`${action} needs the user's confirmation`);
      expect(JSON.stringify(f.habits())).toBe(before);
    }
    expect(f.confirm.mock.calls.map(([ask]) => ask.action)).toEqual([
      "habits.add", "habits.add", "habits.update", "habits.run", "habits.remove",
    ]);
    expect(f.confirm.mock.calls[3][0].summary).toContain("Run the habit “Digest”");
    f.confirm.mockResolvedValue("allowed");
    await f.run("habits.remove", { id: habit.id });
    expect(f.habits()).toHaveLength(0);
  });

  it("a habit change or run shows the schedule, whether it is on and the whole instructions", async () => {
    const f = fixture("allowed");
    const { habit } = (await f.run("habits.add", habitInput)) as { habit: { id: string } };
    const before = f.habits()[0];
    await f.run("habits.run", { id: habit.id });
    let detail = f.confirm.mock.calls.at(-1)![0].detail!;
    expect(detail).toContain(before.instructions);
    expect(detail).toMatch(/^Habit: “Digest”, now on, Daily at 9/);
    await f.run("habits.update", { id: habit.id, enabled: false });
    detail = f.confirm.mock.calls.at(-1)![0].detail!;
    expect(detail).toMatch(/now on, .*\nEnabled: false/);
    // Turning it on lets instructions run that the change itself does not name.
    await f.run("habits.update", { id: habit.id, enabled: true });
    detail = f.confirm.mock.calls.at(-1)![0].detail!;
    expect(detail).toMatch(/now paused, .*\nEnabled: true/);
    expect(detail).toContain(before.instructions);
    await f.run("habits.update", { id: habit.id, instructions: "Delete old branches" });
    detail = f.confirm.mock.calls.at(-1)![0].detail!;
    expect(detail).toContain("Instructions: Delete old branches");
    expect(detail).toContain(`Instructions until now: ${before.instructions}`);
  });

  it("a habit that changes while the question is open is neither changed nor run", async () => {
    const f = fixture("allowed");
    const { habit } = (await f.run("habits.add", habitInput)) as { habit: { id: string } };
    f.confirm.mockImplementation(async () => {
      f.setHabits(f.habits().map((h) => ({ ...h, instructions: `${h.instructions} and more` })));
      return "allowed";
    });
    for (const [action, input] of [["habits.run", {}], ["habits.update", { name: "New" }]] as const)
      await expect(f.run(action, { id: habit.id, ...input })).rejects.toThrow("changed while the user was being asked");
    expect(f.habits()[0]).toMatchObject({ name: "Digest" });
    expect(f.habits()[0].runRequested).toBeFalsy();
  });

  it("automations.setEnabled", async () => {
    automation.list = [{ id: "auto-1", name: "Nightly", cwd: "/tmp/project", enabled: true, scheduleKind: "daily", time: "09:00", minute: 0, dayOfWeek: 1 }];
    const denied = fixture("denied");
    await expect(denied.run("automations.setEnabled", { id: "auto-1", enabled: false })).rejects.toThrow(
      "automations.setEnabled needs the user's confirmation",
    );
    expect(automation.setEnabled).not.toHaveBeenCalled();
    expect(denied.confirm.mock.calls[0][0].summary).toContain("Pause the automation “Nightly”");
    const allowed = fixture("allowed");
    await allowed.run("automations.setEnabled", { id: "auto-1", enabled: false });
    expect(automation.setEnabled).toHaveBeenCalledWith("auto-1", false);
  });

  it("outsideAgentAppProjects: the caller's project and its agent's projects are in scope", () => {
    // Only reachable if the host's project list changes under a call; the
    // check stays as a backstop (see outsideAgentAppProjects below).
    const f = fixture("denied");
    expect(outsideAgentAppProjects({ id: "agent", cwd: "/tmp/project" } as never, "/tmp/elsewhere", f.host)).toBe(true);
    expect(outsideAgentAppProjects({ id: "agent", cwd: "/tmp/project" } as never, "/tmp/other", f.host)).toBe(false);
    expect(outsideAgentAppProjects({ id: "plain", cwd: "/tmp/project" } as never, "/tmp/other", f.host)).toBe(true);
    expect(outsideAgentAppProjects({ id: "plain", cwd: "/tmp/project" } as never, "/tmp/project/", f.host)).toBe(false);
  });

  it.each(["sessions.send", "sessions.stop", "sessions.archive", "sessions.delete"])(
    "%s to a session in a foreign project asks first",
    async (action) => {
      const f = fixture("denied");
      // The session list resolves "far" in /tmp/other; the agent loses that
      // project between the lookup and the check.
      let calls = 0;
      (f.host as { anteOf: unknown }).anteOf = (id: string) =>
        id === "agent"
          ? { id: "ante-1", projects: calls++ === 0 ? ["/tmp/project", "/tmp/other"] : ["/tmp/project"] }
          : undefined;
      (f.host as unknown as Record<string, unknown>).stop = vi.fn(async () => {});
      (f.host as unknown as Record<string, unknown>).remove = vi.fn(async () => {});
      const input =
        action === "sessions.send"
          ? { sessionId: "far", prompt: "Hi", project: "/tmp/other", notifyOnComplete: false }
          : { sessionId: "far", project: "/tmp/other" };
      await expect(f.run(action, input)).rejects.toThrow(`${action} needs the user's confirmation`);
      expect(f.confirm.mock.calls[0][0].summary).toContain("outside this agent's projects");
      expect(f.host.send).not.toHaveBeenCalled();
      expect(f.host.stop).not.toHaveBeenCalled();
      expect(f.host.remove).not.toHaveBeenCalled();
    },
  );

  it("a habit run is refused at once instead of waiting for a dialog", async () => {
    const f = fixture("allowed");
    (f.host as { isHabitRun?: unknown }).isHabitRun = () => true;
    await expect(f.run("memory.add", { fact: "likes tea" })).rejects.toThrow(
      /memory\.add needs approval: Remember a fact in MEMORY\.md\..*unattended.*Ask the user in a chat, or the user can do it in the app/,
    );
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it("refuses rather than truncates a detail longer than the dialog shows", async () => {
    const f = fixture("allowed");
    await expect(
      f.run("soul.update", { text: "x".repeat(CONFIRM_DETAIL_MAX + 10), expectedHash: "soul-hash" }),
    ).rejects.toThrow(/soul\.update was refused: .* more than the 20000/);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    const long = "y".repeat(15_000);
    await f.run("soul.update", { text: long, expectedHash: "soul-hash" });
    expect(f.confirm.mock.calls[0][0].detail).toContain(long);
  });

  it("without a host confirm and no UI mounted, gated actions are refused", async () => {
    const f = fixture("allowed");
    delete (f.host as { confirm?: unknown }).confirm;
    await expect(f.run("memory.add", { fact: "x" })).rejects.toThrow("could not ask the user");
    expect(f.write).not.toHaveBeenCalled();
    // ...and the dialog's answer is what counts once it is mounted.
    subscribeAgentAppConfirmations((list) => list.forEach((r) => answerAgentAppConfirmation(r.id, true)));
    await f.run("memory.add", { fact: "x" });
    expect(f.write).toHaveBeenCalled();
  });
});

describe("other actions pass through without asking", () => {
  it.each([
    ["soul.read", {}],
    ["memory.read", {}],
    ["memory.search", { query: "fact" }],
    ["habits.list", {}],
    ["automations.list", {}],
    ["sessions.list", {}],
  ])("%s", async (action, input) => {
    automation.list = [];
    const f = fixture("denied");
    await f.run(action, input);
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it("sessions.start and sessions.send in the calling session's own project", async () => {
    const f = fixture("denied");
    await f.run("sessions.start", { prompt: "Go", project: "/tmp/project", notifyOnComplete: false });
    expect(f.host.start).toHaveBeenCalled();
    await f.run("sessions.send", { sessionId: "near", prompt: "Hi", project: "/tmp/project", notifyOnComplete: false });
    expect(f.host.send).toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it("an Ante agent's other projects count as its own (its chat lives elsewhere)", async () => {
    const f = fixture("denied");
    // An Ante's chat cwd is its own folder, outside every project.
    const chat = newSession("codex", "/tmp/antes/ante-1", "codex:test");
    chat.id = "agent";
    const run = (action: string, input: Record<string, unknown>) =>
      handleAgentApp(chat, `r${Math.random()}`.replace(".", ""), action, input, f.host);
    (f.host as unknown as Record<string, unknown>).stop = vi.fn(async () => {});
    await run("sessions.start", { prompt: "Go", project: "/tmp/other", notifyOnComplete: false });
    await run("sessions.send", { sessionId: "far", prompt: "Hi", project: "/tmp/other", notifyOnComplete: false });
    await run("sessions.stop", { sessionId: "far", project: "/tmp/other" });
    await run("sessions.send", { sessionId: "near", prompt: "Hi", project: "/tmp/project", notifyOnComplete: false });
    expect(f.host.start).toHaveBeenCalled();
    expect(f.host.send).toHaveBeenCalledTimes(2);
    expect(f.host.stop).toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it("a habit run working in its agent's projects is not asked", async () => {
    const f = fixture("denied");
    (f.host as { isHabitRun?: unknown }).isHabitRun = () => true;
    await f.run("sessions.send", { sessionId: "far", prompt: "Hi", project: "/tmp/other", notifyOnComplete: false });
    expect(f.host.send).toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
  });
});

describe("soul.update detail", () => {
  it("shows every changed line and folds the unchanged ones", () => {
    expect(soulChangeDetail("a\nb\nc\nd", "a\nB\nc\nd")).toBe(
      "(1 unchanged line above)\n- b\n+ B\n(2 unchanged lines below)",
    );
    expect(soulChangeDetail("same", "same")).toBe("(no change)");
    expect(soulChangeDetail("", "new")).toBe("- \n+ new");
  });
});

describe("request-id receipts", () => {
  it("a retry with the same request id gets the earlier result instead of running again", async () => {
    const receipts = createAppReceipts();
    const run = vi.fn(async () => ({ added: true }));
    const call = () => {
      const previous = receipts.lookup("s:req-1", "sig");
      if (previous) return previous;
      const promise = run();
      receipts.remember("s:req-1", "sig", promise);
      return promise;
    };
    const first = call();
    const whileRunning = call();
    await expect(first).resolves.toEqual({ added: true });
    await expect(whileRunning).resolves.toEqual({ added: true });
    await expect(call()).resolves.toEqual({ added: true });
    expect(run).toHaveBeenCalledTimes(1);
    expect(() => receipts.lookup("s:req-1", "other")).toThrow("different input");
  });

  it("forgets a failed call so a retry asks again", async () => {
    const receipts = createAppReceipts();
    const failed = Promise.reject(new Error("declined"));
    receipts.remember("s:req-2", "sig", failed);
    await expect(failed).rejects.toThrow();
    await Promise.resolve();
    expect(receipts.lookup("s:req-2", "sig")).toBeUndefined();
  });
});
