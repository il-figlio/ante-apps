import { describe, expect, it, vi } from "vitest";
import {
  PARALLEL_TURN_TIMEOUT_MAX_MS,
  PARALLEL_TURN_TIMEOUT_MIN_MS,
  ParallelController,
  clampTurnTimeout,
  parallelHarnessIntent,
  type ParallelHost,
  type ParallelSessionInfo,
} from "./parallelController";
import { buildParallelMemberSession } from "./useParallelBridge";
import {
  councilMemberTitle,
  councilMissingDisclosure,
  councilSynthesisPrompt,
  councilSynthesisTitle,
} from "./council";
import { canReplaceSessionTitle } from "../../sessions/model/session";
import type { ParallelGroup, ParallelTarget } from "./parallelGroup";

const opus: ParallelTarget = { harness: "claude", model: "opus", modelSettings: {} };
const gpt: ParallelTarget = { harness: "codex", model: "gpt-5", modelSettings: {} };
const grok: ParallelTarget = { harness: "grok", model: "grok-4", modelSettings: {} };
const MIN = 60_000;

function setup() {
  const infos = new Map<string, ParallelSessionInfo>();
  const clock = { now: 1_000_000 };
  let ids = 0;
  const host: ParallelHost = {
    createWorktree: vi.fn(async (_c, b) => ({ path: `/wt/${b}`, branch: b })),
    addSession: vi.fn(async () => {}),
    submit: vi.fn(() => true),
    stop: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    reveal: vi.fn(async () => {}),
    diffStats: vi.fn(async () => ({ files: 0, additions: 0, deletions: 0 })),
    removeCleanWorktree: vi.fn(async () => {}),
    sessionInfo: (id) => infos.get(id),
    saveCouncilNote: vi.fn(async () => ({ id: "n" })),
    load: vi.fn(async () => null),
    save: vi.fn(async () => {}),
    newId: () => `id${String(++ids).padStart(8, "0")}`,
    now: () => clock.now,
  };
  const controller = new ParallelController();
  controller.bind(host);
  const input = {
    prompt: "Pick a cache",
    projectCwd: "/repo",
    harness: "claude" as const,
    model: "opus",
    modelSettings: {},
    runtimeMode: "full-access" as const,
    count: 3,
    kind: "council" as const,
    members: [opus, gpt, grok],
    council: { synthesizer: gpt, worktrees: false },
  };
  return { controller, host, infos, clock, input };
}

async function finishCouncil(c: ReturnType<typeof setup>, groupId: string) {
  const g = c.controller.get(groupId)!;
  await vi.waitFor(() => expect(c.controller.get(groupId)!.council?.synthesis).toBeDefined());
  const sid = c.controller.get(groupId)!.council!.synthesis!.sessionId;
  c.infos.set(sid, { busy: false, hasReply: true, lastAssistantText: "synth" });
  c.controller.observe();
  await vi.waitFor(() => expect(c.controller.get(g.id)!.status).toBe("synthesized"));
}

describe("council dismissal is presentation only", () => {
  it("does not reveal members, synthesis or retired syntheses, and keeps the group", async () => {
    const c = setup();
    const group = await c.controller.start(c.input);
    const [a, b, d] = group.members.map((m) => m.sessionId);
    c.infos.set(a, { busy: false, hasReply: true, lastAssistantText: "A" });
    c.infos.set(b, { busy: false, hasReply: true, lastAssistantText: "B" });
    c.infos.set(d, { busy: false, hasReply: false, failure: "boom" });
    c.controller.observe();
    await finishCouncil(c, group.id);
    await c.controller.dismiss(group.id);
    expect(c.host.reveal).not.toHaveBeenCalled();
    expect(c.host.archive).not.toHaveBeenCalled();
    const kept = c.controller.get(group.id)!;
    expect(kept.dismissed).toBe(true);
    expect(kept.members).toHaveLength(3);
    expect(c.controller.forSession(a)?.id).toBe(group.id);
    c.controller.restore(group.id);
    expect(c.controller.get(group.id)!.dismissed).toBe(false);
  });

  it("still ignores dismiss while running", async () => {
    const c = setup();
    const group = await c.controller.start(c.input);
    await c.controller.dismiss(group.id);
    expect(c.controller.get(group.id)!.dismissed).toBeUndefined();
  });
});

describe("per-member turn timeout", () => {
  it("clamps the configured value", () => {
    expect(clampTurnTimeout(1)).toBe(PARALLEL_TURN_TIMEOUT_MIN_MS);
    expect(clampTurnTimeout(1e12)).toBe(PARALLEL_TURN_TIMEOUT_MAX_MS);
    expect(clampTurnTimeout(NaN)).toBeGreaterThan(0);
  });

  it("fails a member that keeps producing output past the timeout, with a reason", async () => {
    const c = setup();
    c.controller.setTurnTimeout(10 * MIN);
    c.controller.setIdleTimeout(5 * MIN);
    const group = await c.controller.start(c.input);
    const ids = group.members.map((m) => m.sessionId);
    let tick = 0;
    const chatty = () => {
      for (const id of ids.slice(0, 2))
        c.infos.set(id, { busy: true, hasReply: false, activityKey: String(++tick) });
    };
    chatty();
    c.infos.set(ids[2], { busy: false, hasReply: true, lastAssistantText: "ok" });
    c.controller.observe();
    for (let i = 0; i < 4; i += 1) {
      c.clock.now += 3 * MIN;
      chatty();
      c.controller.observe();
      c.controller.checkIdle();
    }
    const now = c.controller.get(group.id)!;
    expect(now.members[0].state).toBe("failed");
    expect(now.members[0].error).toMatch(/Timed out after 10 minutes/);
    expect(c.host.stop).toHaveBeenCalledWith(ids[0]);
    // the failed members are disclosed to the synthesizer
    await vi.waitFor(() => expect(c.controller.get(group.id)!.status).toBe("synthesizing"));
    const prompt = councilSynthesisPrompt(c.controller.get(group.id)!);
    expect(prompt).toContain("No answer: Timed out after 10 minutes");
    expect(councilMissingDisclosure(c.controller.get(group.id)!).length).toBe(2);
  });

  it("does not time out while the member waits on a human", async () => {
    const c = setup();
    c.controller.setTurnTimeout(PARALLEL_TURN_TIMEOUT_MIN_MS);
    const group = await c.controller.start({ ...c.input, count: 2, members: [opus, gpt] });
    const [a] = group.members.map((m) => m.sessionId);
    c.infos.set(a, { busy: true, hasReply: false, activityKey: "1", awaitingInput: true });
    c.controller.observe();
    for (let i = 0; i < 6; i += 1) {
      c.clock.now += 30_000;
      c.controller.checkIdle();
    }
    expect(c.controller.get(group.id)!.members[0].state).toBe("working");
  });
});

describe("synthesis discloses partial failure", () => {
  it("lists failed, stopped and silent members with their reasons", async () => {
    const c = setup();
    const group = await c.controller.start(c.input);
    const g: ParallelGroup = {
      ...group,
      members: [
        { ...group.members[0], state: "done", answer: "fine" },
        { ...group.members[1], state: "failed", error: "rate limited" },
        { ...group.members[2], state: "stopped" },
      ],
    };
    const lines = councilMissingDisclosure(g);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Failed - rate limited");
    expect(lines[1]).toContain("Stopped");
    const prompt = councilSynthesisPrompt(g);
    expect(prompt).toContain("1 answered and 2 did not");
    expect(prompt).toContain("No answer: rate limited");
    expect(prompt).toContain("No answer: Stopped");
  });
});

describe("council names", () => {
  it("are deterministic, with a fallback for a blank prompt", () => {
    expect(councilMemberTitle("Pick a cache\nmore", 2, "Codex · GPT-5")).toBe(
      "Council · Pick a cache · Member 2 (Codex · GPT-5)",
    );
    expect(councilMemberTitle("  ", 1)).toBe("Council · Council · Member 1");
    expect(councilSynthesisTitle("Pick a cache")).toBe("Council · Pick a cache · Synthesis");
  });

  it("creates sessions with those titles, and a user rename is never replaceable", async () => {
    const c = setup();
    await c.controller.start(c.input);
    const titles = vi.mocked(c.host.addSession).mock.calls.map((x) => x[0].title);
    expect(titles[0]).toMatch(/^Council · Pick a cache · Member 1 \(/);
    expect(canReplaceSessionTitle("My own name", "claude", titles[0])).toBe(false);
  });
});

describe("member spawn input (startup trace)", () => {
  it("a read-only council member session carries the project cwd, supervised mode and plan intent", async () => {
    const c = setup();
    const group = await c.controller.start(c.input);
    const calls = vi.mocked(c.host.addSession).mock.calls;
    expect(calls).toHaveLength(3);
    for (const [member, g] of calls) {
      const session = buildParallelMemberSession(member, g);
      expect(session.cwd).toBe("/repo");
      expect(session.worktreeCwd).toBeUndefined(); // sessionWorkCwd -> project cwd
      expect(session.runtimeMode).toBe("supervised"); // never the group's full-access
      expect(session.sidebarHidden).toBe(true);
      expect(parallelHarnessIntent(undefined, member.sessionId, c.controller)).toBe("plan");
    }
    expect(group.runtimeMode).toBe("full-access");
  });

  it("a worktree member runs in its worktree with the group's mode and the default intent", async () => {
    const c = setup();
    const group = await c.controller.start({
      ...c.input,
      council: { synthesizer: gpt, worktrees: true },
    });
    const [member, g] = vi.mocked(c.host.addSession).mock.calls[0];
    const session = buildParallelMemberSession(member, g);
    expect(session.cwd).toBe("/repo");
    expect(session.worktreeCwd).toBe(member.worktreePath);
    expect(session.runtimeMode).toBe("full-access");
    expect(parallelHarnessIntent(undefined, member.sessionId, c.controller)).toBe("default");
    expect(group.members).toHaveLength(3);
  });
});
