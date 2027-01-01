import { describe, expect, it } from "vitest";
import {
  formatLiveElapsed,
  liveAgentsFromSessions,
  liveAgentsHeading,
  type LiveAgent,
} from "./liveAgents";
import { newSession, type Block, type Session } from "./session";

function chat(cwd: string, patch: Partial<Session> = {}): Session {
  const session = newSession("claude", cwd);
  session.title = "claude · Fix the sidebar";
  session.blocks = [{ id: "u1", role: "user", text: "hello", startedAt: 1_000 }];
  return { ...session, ...patch, blocks: patch.blocks ?? session.blocks };
}

function edit(id: string, path = "src/App.tsx", status = "in_progress"): Block {
  const fileName = path.split("/").pop() ?? path;
  return {
    id,
    role: "tool",
    text: `Edited ${path}`,
    tool: {
      kind: "edit",
      title: `Edited ${path}`,
      status,
      preview: { kind: "write", path, fileName },
    },
  };
}

describe("liveAgentsFromSessions", () => {
  it("excludes Ante activity while keeping regular working and finished sessions", () => {
    const working = chat("/repo", { id: "working", busy: true });
    const done = chat("/repo", { id: "done" });
    const anteWorking = chat("~", { id: "ante-working", busy: true });
    const anteWaiting = chat("~", {
      id: "ante-waiting",
      blocks: [{
        id: "approval",
        role: "approval",
        text: "Run a command",
        approval: { requestId: 1 },
      }],
    });
    const anteDone = chat("~", { id: "ante-done" });
    const agents = liveAgentsFromSessions(
      [anteWaiting, anteWorking, anteDone, done, working],
      new Set([anteDone.id, done.id]),
      new Set([anteWorking.id, anteWaiting.id, anteDone.id]),
    );
    expect(agents.map((agent) => agent.id)).toEqual([working.id, done.id]);
    expect(agents[1].done).toBe(true);
  });

  it("keeps internal workers in their lead's agent panel", () => {
    const lead = chat("/repo", { id: "lead", busy: true });
    const worker = chat("/repo", { id: "worker", busy: true, orchestrationLeadId: "lead" });
    expect(liveAgentsFromSessions([lead, worker]).map((agent) => agent.id)).toEqual(["lead"]);
  });
  it("skips idle sessions", () => {
    expect(liveAgentsFromSessions([chat("/tmp/a")])).toEqual([]);
  });

  it("maps a busy turn into a live agent", () => {
    const session = chat("/tmp/agent-terminal", {
      busy: true,
      blocks: [
        { id: "u1", role: "user", text: "hello", startedAt: 1_000 },
        edit("t1"),
      ],
    });
    expect(liveAgentsFromSessions([session])).toEqual([
      {
        id: session.id,
        cwd: "/tmp/agent-terminal",
        title: "Fix the sidebar",
        harness: "claude",
        activity: "Edited src/App.tsx",
        startedAt: 1_000,
        durationMs: undefined,
        needsApproval: false,
        done: false,
      },
    ]);
  });

  it("puts sessions waiting on approval first", () => {
    const working = chat("/tmp/a", {
      busy: true,
      blocks: [
        { id: "u1", role: "user", text: "go", startedAt: 1_000 },
        edit("t1"),
      ],
    });
    const waiting = chat("/tmp/b", {
      busy: true,
      blocks: [
        { id: "u1", role: "user", text: "go", startedAt: 2_000 },
        {
          id: "a1",
          role: "approval",
          text: "run rm",
          approval: { requestId: 1 },
        },
      ],
    });
    expect(liveAgentsFromSessions([working, waiting]).map((row) => row.id)).toEqual(
      [waiting.id, working.id],
    );
    expect(liveAgentsFromSessions([working, waiting])[0]?.needsApproval).toBe(
      true,
    );
  });

  it("treats a parked clarifying question as needing approval", () => {
    const waiting = chat("/tmp/ask", {
      busy: true,
      pendingQuestion: {
        requestId: 4,
        title: "Which file?",
        questions: [
          {
            id: "q1",
            prompt: "Which file?",
            multiSelect: false,
            allowCustom: true,
            options: [{ id: "a.ts", label: "a.ts" }],
          },
        ],
      },
    });
    expect(liveAgentsFromSessions([waiting])[0]).toMatchObject({
      id: waiting.id,
      activity: "Which file?",
      waiting: { kind: "question", text: "Which file?" },
      needsApproval: true,
      done: false,
    });
  });

  it("sorts working agents by longest-running turn first", () => {
    const newer = chat("/tmp/new", {
      busy: true,
      blocks: [{ id: "u1", role: "user", text: "go", startedAt: 5_000 }],
    });
    const older = chat("/tmp/old", {
      busy: true,
      blocks: [{ id: "u1", role: "user", text: "go", startedAt: 1_000 }],
    });
    expect(liveAgentsFromSessions([newer, older]).map((row) => row.cwd)).toEqual(
      ["/tmp/old", "/tmp/new"],
    );
  });

  it("keeps an unfocused finished session until it is seen", () => {
    const finished = chat("/tmp/done", {
      blocks: [
        {
          id: "u1",
          role: "user",
          text: "go",
          startedAt: 1_000,
          durationMs: 12_000,
        },
        edit("t1", "src/App.tsx", "completed"),
      ],
    });
    expect(liveAgentsFromSessions([finished])).toEqual([]);
    expect(
      liveAgentsFromSessions([finished], new Set([finished.id])),
    ).toEqual([
      {
        id: finished.id,
        cwd: "/tmp/done",
        title: "Fix the sidebar",
        harness: "claude",
        activity: "Done",
        startedAt: 1_000,
        durationMs: 12_000,
        needsApproval: false,
        done: true,
      },
    ]);
  });

  it("keeps a working session above a finished one", () => {
    const working = chat("/tmp/a", {
      busy: true,
      blocks: [{ id: "u1", role: "user", text: "go", startedAt: 5_000 }],
    });
    const finished = chat("/tmp/b", {
      blocks: [
        {
          id: "u1",
          role: "user",
          text: "go",
          startedAt: 1_000,
          durationMs: 8_000,
        },
      ],
    });
    expect(
      liveAgentsFromSessions(
        [finished, working],
        new Set([finished.id]),
      ).map((row) => row.cwd),
    ).toEqual(["/tmp/a", "/tmp/b"]);
  });
});

describe("liveAgentsFromSessions, waiting and titles", () => {
  const approval: Block = {
    id: "a1",
    role: "approval",
    text: "curl -H s3cr3t",
    approval: { requestId: 1, request: { tool: "Bash", args: { command: "curl -H s3cr3t" } } },
  };

  it("carries what the chat waits for, without the command's arguments", () => {
    const [agent] = liveAgentsFromSessions([chat("/repo", { busy: true, blocks: [approval] })]);
    expect(agent.waiting).toEqual({ kind: "approval", text: "Bash: curl" });
    expect(JSON.stringify(agent)).not.toContain("s3cr3t");
  });

  it("shows a lead as waiting while one of its workers waits", () => {
    const lead = chat("/repo", { id: "lead" });
    const worker = chat("/repo", { id: "w", orchestrationLeadId: "lead", blocks: [approval] });
    expect(liveAgentsFromSessions([lead, worker], new Set(["lead"]))).toMatchObject([
      { id: "lead", waiting: { kind: "input" }, needsApproval: true, done: false },
    ]);
  });

  it("does not wait on a chat whose worktree is gone", () => {
    const gone = chat("/repo", { id: "gone", blocks: [approval], worktreeRemoved: true });
    expect(liveAgentsFromSessions([gone])).toEqual([]);
    expect(liveAgentsFromSessions([gone], new Set(["gone"]))[0]).toMatchObject({
      needsApproval: false,
      done: true,
    });
  });

  it("takes an Ante's name from the titles", () => {
    const ante = chat("~", { id: "ante", busy: true });
    const other = chat("/repo", { id: "other", busy: true });
    const rows = liveAgentsFromSessions([ante, other], undefined, undefined, new Map([["ante", "Scout"]]));
    expect(rows.map((row) => row.title)).toEqual(["Scout", "Fix the sidebar"]);
  });
});

describe("liveAgentsHeading", () => {
  const rows = (waiting: number, working: number, done: number) =>
    [
      ...Array(waiting).fill({ needsApproval: true, done: false }),
      ...Array(working).fill({ needsApproval: false, done: false }),
      ...Array(done).fill({ needsApproval: false, done: true }),
    ] as LiveAgent[];

  it.each([
    [1, 0, 0, "Waiting for you", "1 chat waiting for you"],
    [2, 0, 0, "Waiting for you", "2 chats waiting for you"],
    [0, 1, 0, "Working", "1 chat working"],
    [0, 2, 0, "Working", "2 chats working"],
    [0, 0, 1, "Finished", "1 chat finished"],
    [0, 0, 2, "Finished", "2 chats finished"],
    [1, 2, 0, "Working", "1 chat waiting for you, 2 working"],
    [2, 0, 1, "Waiting for you", "2 chats waiting for you, 1 finished"],
    [0, 1, 2, "Working", "1 chat working, 2 finished"],
    [2, 1, 3, "Working", "2 chats waiting for you, 1 working, 3 finished"],
  ])("%i waiting, %i working, %i finished", (waiting, working, done, title, spoken) => {
    expect(liveAgentsHeading(rows(waiting, working, done))).toEqual({ title, spoken });
  });
});

describe("formatLiveElapsed", () => {
  it("formats seconds, minutes, and hours", () => {
    expect(formatLiveElapsed(0, 1_000)).toBe("1s");
    expect(formatLiveElapsed(0, 38_000)).toBe("38s");
    expect(formatLiveElapsed(0, 72_000)).toBe("1m 12s");
    expect(formatLiveElapsed(0, 120_000)).toBe("2m");
    expect(formatLiveElapsed(0, 3_600_000)).toBe("1h");
    expect(formatLiveElapsed(0, 3_720_000)).toBe("1h 2m");
  });
});
