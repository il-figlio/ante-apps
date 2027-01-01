import { describe, expect, it } from "vitest";
import { decideAccessScope, type AccessScopeFacts } from "./outputAccessScope";

function facts(over: Partial<AccessScopeFacts> = {}): AccessScopeFacts {
  return {
    sessionId: "app-chat-r1",
    known: true,
    isAnte: false,
    isHabitRun: false,
    operatorThread: false,
    alwaysAnte: false,
    launcherHasAccess: () => true,
    ...over,
  };
}

describe("decideAccessScope", () => {
  it("keeps the scope recorded at turn start after the launcher is gone", () => {
    expect(
      decideAccessScope(
        facts({ sessionId: "plain", turnScope: "output", launcherHasAccess: () => false }),
      ),
    ).toBe("output");
    expect(
      decideAccessScope(facts({ turnScope: "output", known: false, launcherHasAccess: () => false })),
    ).toBe("output");
  });

  it("defaults a launched session to output when its launcher cannot be found", () => {
    expect(decideAccessScope(facts({ launcherHasAccess: () => false }))).toBe("output");
    expect(decideAccessScope(facts({ known: false }))).toBe("output");
  });

  it("gives agents, habit runs, /operator threads and the always policy full access", () => {
    expect(decideAccessScope(facts({ isAnte: true }))).toBe("full");
    expect(decideAccessScope(facts({ isHabitRun: true }))).toBe("full");
    expect(decideAccessScope(facts({ operatorThread: true }))).toBe("full");
    expect(decideAccessScope(facts({ alwaysAnte: true }))).toBe("full");
  });

  it("uses the live launcher lookup for sessions without the app- prefix", () => {
    expect(decideAccessScope(facts({ sessionId: "s1" }))).toBe("output");
    expect(decideAccessScope(facts({ sessionId: "s1", launcherHasAccess: () => false }))).toBe("full");
    expect(decideAccessScope(facts({ sessionId: "s1", known: false }))).toBe("full");
  });
});
