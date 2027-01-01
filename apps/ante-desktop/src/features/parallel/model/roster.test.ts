import { beforeEach, describe, expect, it } from "vitest";
import {
  delegateRoutingRules,
  emptyRoster,
  loadRoster,
  parseRoster,
  resolveCouncil,
  resolveDelegateWorker,
  resolveParallelMembers,
  saveRoster,
  setRosterRow,
  type RosterMember,
} from "./roster";

const composer: RosterMember = {
  harness: "claude",
  model: "claude:opus-5-5",
  modelSettings: { effort: "high" },
};
const codex: RosterMember = {
  harness: "codex",
  model: "codex:gpt-5",
  modelSettings: { reasoningEffort: "low" },
};
const always = () => true;

describe("orchestration roster", () => {
  beforeEach(() => localStorage.clear());

  it("defaults every role to the composer", () => {
    const roster = emptyRoster();
    expect(resolveParallelMembers(roster, composer, 3, always)).toEqual([
      composer,
      composer,
      composer,
    ]);
    const council = resolveCouncil(roster, composer, 2, always);
    expect(council.members).toEqual([composer, composer]);
    expect(council.synthesizer).toEqual(composer);
    expect(council.worktrees).toBe(false);
    expect(resolveDelegateWorker(roster, composer, always)).toBeNull();
  });

  it("mirrors the composer until Vary is on, then pads rows with it", () => {
    const roster = {
      ...emptyRoster(),
      parallel: { vary: false, members: [codex] },
    };
    expect(resolveParallelMembers(roster, composer, 2, always)).toEqual([
      composer,
      composer,
    ]);
    roster.parallel.vary = true;
    expect(resolveParallelMembers(roster, composer, 3, always)).toEqual([
      codex,
      composer,
      composer,
    ]);
  });

  it("replaces rows the pickers no longer offer with the composer", () => {
    const roster = {
      ...emptyRoster(),
      council: { members: [codex, composer], synthesizer: codex, worktrees: true },
    };
    const notCodex = (t: RosterMember) => t.harness !== "codex";
    const council = resolveCouncil(roster, composer, 2, notCodex);
    expect(council.members).toEqual([composer, composer]);
    expect(council.synthesizer).toEqual(composer);
    expect(council.worktrees).toBe(true);
    expect(
      resolveDelegateWorker(
        { ...emptyRoster(), delegate: { worker: codex } },
        composer,
        notCodex,
      ),
    ).toBeNull();
  });

  it("returns a delegate worker only when it differs from the composer", () => {
    expect(
      resolveDelegateWorker(
        { ...emptyRoster(), delegate: { worker: { ...composer } } },
        composer,
        always,
      ),
    ).toBeNull();
    expect(
      resolveDelegateWorker(
        { ...emptyRoster(), delegate: { worker: codex } },
        composer,
        always,
      ),
    ).toEqual(codex);
  });

  it("fills earlier rows when one row is set", () => {
    expect(setRosterRow([], 2, composer, { model: "x" })).toEqual([
      composer,
      composer,
      { ...composer, model: "x" },
    ]);
  });

  it("persists the last-used roster per project", () => {
    const roster = {
      ...emptyRoster(),
      parallel: { vary: true, members: [codex] },
    };
    saveRoster("/repo/a", roster);
    expect(loadRoster("/repo/a")).toEqual(roster);
    expect(loadRoster("/repo/a/")).toEqual(roster);
    expect(loadRoster("/repo/b")).toEqual(emptyRoster());
    expect(loadRoster(undefined)).toEqual(emptyRoster());
  });

  it("drops malformed stored data", () => {
    expect(parseRoster(null)).toEqual(emptyRoster());
    expect(parseRoster({ version: 2 })).toEqual(emptyRoster());
    const parsed = parseRoster({
      version: 1,
      parallel: { vary: true, members: [codex, { harness: "nope", model: "m" }, 5] },
      delegate: { worker: { harness: "codex", model: "" } },
      council: { members: "x", synthesizer: codex, worktrees: "yes" },
    });
    expect(parsed.parallel).toEqual({ vary: true, members: [codex] });
    expect(parsed.delegate.worker).toBeNull();
    expect(parsed.council).toEqual({
      members: [],
      synthesizer: codex,
      worktrees: false,
    });
  });
});

describe("Delegate routing rules in the roster", () => {
  it("round-trips per project and reads older rosters as no rules", () => {
    const parsed = parseRoster({ ...emptyRoster(), delegate: { worker: null, rules: "  tests: fast \r\n" } });
    expect(parsed.delegate.rules).toBe("tests: fast");
    expect(delegateRoutingRules(parsed)).toBe("tests: fast");
    expect(parseRoster({ version: 1, delegate: { worker: null } }).delegate.rules).toBe("");
    expect(parseRoster({ version: 1, delegate: { worker: null, rules: 12 } }).delegate.rules).toBe("");
    expect(delegateRoutingRules({ ...emptyRoster(), delegate: { worker: null, rules: "   " } })).toBe("");
  });
});
