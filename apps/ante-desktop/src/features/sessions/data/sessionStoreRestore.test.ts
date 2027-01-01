import { previousFields } from "../../../shared/lib/desktopUpgrade";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord } from "./sessionStore";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

const { getSession, readSession, repairSession, applySessionRepair } =
  await import("./sessionStore");

/** A saved Codex session holding the one row this PR repairs. */
function codexRecord(): SessionRecord {
  return {
    id: "s1",
    harness: "codex",
    model: "gpt-5",
    cwd: "/repo",
    providerSessionId: "01a0e6f4-13e3-7692-9250-4befceed807b",
    blocks: [
      { id: "b0", role: "user", text: "list the agents" },
      {
        id: "b1",
        role: "tool",
        text: "Shell",
        tool: {
          callId: "exec-1",
          title: "Shell",
          kind: "execute",
          status: "completed",
          preview: {
            kind: "shell",
            title: "rg --files -g AGENTS.md -g '!node_modules'",
          },
        },
      },
    ],
  } as unknown as SessionRecord;
}

describe("restoring a session whose repair cannot be persisted", () => {
  beforeEach(() => invoke.mockReset());

  it("restores sidebar visibility when a hidden session is opened by id", async () => {
    const record = codexRecord();
    record.sidebarHidden = true;
    invoke.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === "session_get" ? record : null),
    );
    const session = await getSession(record.id);
    expect(session?.sidebarHidden).toBe(true);
    expect(session?.blocks[0].text).toBe("list the agents");
    const repaired = invoke.mock.calls.find(
      ([cmd]) => cmd === "session_upsert",
    );
    expect(repaired?.[1].session.sidebarHidden).toBe(true);
  });

  it("restores saved chat, habit, launch and queued completion data under the current names", async () => {
    const launch = {
      sessionId: "review", cwd: "/repo", title: "Review", harness: "codex", model: "gpt-5",
    };
    const completion = { sessionId: "review", title: "Review", status: "completed" };
    const habit = { id: "habit", name: "Daily", at: 1234 };
    const position = { before: null, firstBlockId: "u" };
    const record = {
      ...codexRecord(),
      id: "old-session",
      [previousFields.anteTranscript]: position,
      blocks: [
        {
          id: "u", role: "user", text: "review",
          [previousFields.operatorAccess]: true,
          [previousFields.anteSpawnedSessions]: [launch],
          btwThreads: [{
            id: "side-thread", sourceEndBlockId: "u", createdAt: 1, updatedAt: 2, status: "ready",
            messages: [{
              id: "note", role: "assistant", text: "done", createdAt: 2,
              blocks: [{ id: "step", role: "assistant", text: "ok", [previousFields.anteHabit]: habit }],
            }],
          }],
        },
        { id: "a", role: "assistant", text: "done", [previousFields.anteHabit]: habit },
      ],
      queuedMessages: [{
        id: "pending", text: "results", internal: true,
        [previousFields.anteSessionCompletion]: completion,
      }],
    };
    invoke.mockResolvedValue(record);
    const restored = await readSession(record.id);
    expect(restored?.anteTranscript).toEqual(position);
    expect(restored?.blocks[0]).toMatchObject({ operatorAccess: true, anteSpawnedSessions: [launch] });
    expect(restored?.blocks[1].anteHabit).toEqual(habit);
    expect(restored?.blocks[0].btwThreads?.[0].messages[0].blocks?.[0].anteHabit).toEqual(habit);
    expect(restored?.queuedMessages?.[0].anteSessionCompletion).toEqual(completion);
    expect(restored?.blocks[0]).not.toHaveProperty(previousFields.operatorAccess);
  });

  it("restores the turn's launched session links", async () => {
    const record = codexRecord();
    const launch = {
      sessionId: "app-review",
      cwd: "/repo",
      title: "Review",
      harness: "codex" as const,
      model: "gpt-6",
    };
    record.blocks[0].anteSpawnedSessions = [launch];
    invoke.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === "session_get" ? record : null),
    );
    expect((await getSession("s1"))?.blocks[0].anteSpawnedSessions).toEqual([
      launch,
    ]);
  });

  it("still returns the repaired session when the write fails", async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === "session_get") return Promise.resolve(codexRecord());
      if (cmd === "session_upsert")
        return Promise.reject(new Error("db locked"));
      return Promise.resolve(null);
    });

    // A failed persistence must not cost the reader the session: the repair
    // stays in memory and the next load retries the write.
    const session = await getSession("s1");
    expect(session).not.toBeNull();
    expect(session?.blocks[1].text).toBe("Find files");
  });

  it("persists the repair when the write succeeds", async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === "session_get") return Promise.resolve(codexRecord());
      return Promise.resolve(null);
    });

    const session = await getSession("s1");
    expect(session?.blocks[1].text).toBe("Find files");
    expect(invoke.mock.calls.some(([cmd]) => cmd === "session_upsert")).toBe(
      true,
    );
  });
});

describe("progressive session restoration", () => {
  beforeEach(() => invoke.mockReset());

  it("returns saved text without reading provider logs or writing repairs", async () => {
    const record = { ...codexRecord(), harness: "claude" } as SessionRecord;
    invoke.mockResolvedValue(record);
    const session = await readSession("s1");
    expect(session?.blocks[1].text).toBe("Shell");
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["session_get"]);
  });

  it("does not mutate or persist a conversation while repairing it for a visible caller", async () => {
    invoke.mockResolvedValueOnce(codexRecord());
    const source = (await readSession("s1"))!;
    const repaired = await repairSession(source, { persist: false });
    expect(source.blocks[1].text).toBe("Shell");
    expect(repaired.blocks[1].text).toBe("Find files");
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["session_get"]);
    const renamed = { ...source, title: "Renamed while loading" };
    expect(applySessionRepair(renamed, source, repaired)).toMatchObject({
      title: "Renamed while loading",
      blocks: repaired.blocks,
    });
  });

  it("discards late repairs after streaming, editing, or a provider change", async () => {
    invoke.mockResolvedValueOnce(codexRecord());
    const source = (await readSession("s1"))!;
    const repaired = await repairSession(source, { persist: false });
    for (const current of [
      {
        ...source,
        blocks: [
          ...source.blocks,
          { id: "new", role: "assistant" as const, text: "Live output" },
        ],
      },
      { ...source, blocks: source.blocks.slice(0, 1) },
      { ...source, providerSessionId: "new-provider-session" },
      { ...source, harness: "claude" as const },
    ])
      expect(applySessionRepair(current, source, repaired)).toBe(current);
  });
});
