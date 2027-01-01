import { describe, expect, it } from "vitest";
import {
  PARALLEL_CONCURRENCY,
  cancelGroup,
  canKeep,
  clampParallelCount,
  firstLine,
  keepMember,
  parallelBranchName,
  parseGroups,
  setMemberState,
  slotCaption,
  startable,
  type ParallelGroup,
  type ParallelMember,
} from "./parallelGroup";

function group(count: number, extra: Partial<ParallelGroup> = {}): ParallelGroup {
  const members: ParallelMember[] = Array.from({ length: count }, (_, i) => ({
    n: i + 1,
    sessionId: `s${i + 1}`,
    worktreePath: `/wt/${i + 1}`,
    branch: parallelBranchName("abcdef12-3456", i + 1),
    state: "queued",
  }));
  return {
    version: 1,
    id: "abcdef12-3456",
    prompt: "do it",
    projectCwd: "/repo",
    harness: "claude",
    model: "m",
    modelSettings: {},
    runtimeMode: "supervised",
    createdAt: 1,
    status: "running",
    members,
    ...extra,
  };
}

describe("parallel branch naming", () => {
  it("uses ante/<group8>-<n> with eight lowercase alphanumerics", () => {
    expect(parallelBranchName("ABCDEF12-3456-7890", 2)).toBe("ante/abcdef12-2");
    expect(parallelBranchName("a-b", 1)).toBe("ante/ab-1");
  });
});

describe("parallel count", () => {
  it("clamps to 2-6", () => {
    expect(clampParallelCount(1)).toBe(2);
    expect(clampParallelCount(9)).toBe(6);
    expect(clampParallelCount(4)).toBe(4);
    expect(clampParallelCount("x")).toBe(2);
  });
  it("explains queueing honestly", () => {
    expect(slotCaption(5)).toBe("3 run at once · 2 will queue");
    expect(slotCaption(2)).toBe("2 run at once");
  });
});

describe("parallel queue", () => {
  it("starts at most three, lowest n first", () => {
    const g = group(5);
    expect(startable(g).map((m) => m.n)).toEqual([1, 2, 3]);
    expect(PARALLEL_CONCURRENCY).toBe(3);
  });
  it("starts the next queued member as a slot frees", () => {
    let g = group(5);
    for (const id of ["s1", "s2", "s3"])
      g = setMemberState(g, id, { state: "working" });
    expect(startable(g)).toEqual([]);
    g = setMemberState(g, "s2", { state: "done" });
    expect(startable(g).map((m) => m.n)).toEqual([4]);
  });
  it("never reverts a finished member to running", () => {
    let g = group(2);
    g = setMemberState(g, "s1", { state: "done" });
    g = setMemberState(g, "s1", { state: "working" });
    expect(g.members[0].state).toBe("done");
  });
  it("moves to choosing when every member has ended", () => {
    let g = group(2);
    g = setMemberState(g, "s1", { state: "done" });
    expect(g.status).toBe("running");
    g = setMemberState(g, "s2", { state: "failed" });
    expect(g.status).toBe("choosing");
  });
});

describe("parallel cancel", () => {
  it("stops running members and marks queued ones stopped", () => {
    let g = group(5);
    for (const id of ["s1", "s2", "s3"])
      g = setMemberState(g, id, { state: "working" });
    g = setMemberState(g, "s1", { state: "done" });
    const { group: next, toStop } = cancelGroup(g);
    expect(toStop.map((m) => m.sessionId)).toEqual(["s2", "s3"]);
    expect(next.members.map((m) => m.state)).toEqual([
      "done",
      "stopped",
      "stopped",
      "stopped",
      "stopped",
    ]);
    expect(next.status).toBe("cancelled");
    expect(startable(next)).toEqual([]);
  });
});

describe("choose and keep", () => {
  it("keeps one and archives the rest together", () => {
    let g = group(3);
    for (const id of ["s1", "s2", "s3"])
      g = setMemberState(g, id, { state: "done" });
    expect(canKeep(g, "s2")).toBe(true);
    const { group: kept, toArchive } = keepMember(g, "s2");
    expect(kept.status).toBe("kept");
    expect(kept.keptSessionId).toBe("s2");
    expect(toArchive).toEqual(["s1", "s3"]);
    expect(kept.archivedSessionIds).toEqual(["s1", "s3"]);
  });
  it("cannot keep while still running or an unknown session", () => {
    const g = group(2);
    expect(canKeep(g, "s1")).toBe(false);
    expect(keepMember(g, "s1").toArchive).toEqual([]);
  });
});

describe("summaries and persistence", () => {
  it("takes the first meaningful line", () => {
    expect(firstLine("\n## Done\nmore")).toBe("Done");
    expect(firstLine(undefined)).toBe("");
    expect(firstLine("x".repeat(300), 10)).toHaveLength(10);
  });
  it("drops malformed persisted groups", () => {
    const good = group(2);
    expect(parseGroups({ groups: [good, { id: 1 }, null] })).toEqual([good]);
    expect(parseGroups(null)).toEqual([]);
  });
});
