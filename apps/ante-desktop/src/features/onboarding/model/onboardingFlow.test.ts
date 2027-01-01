import { describe, expect, it } from "vitest";
import type { OnboardingState } from "./onboardingApi";
import {
  compareVersions,
  defaultWorkspace,
  finishMode,
  planEngine,
  routeFor,
} from "./onboardingFlow";

const base: OnboardingState = {
  schema: 1,
  completedAt: null,
  mode: null,
  anteBin: null,
  workspaceRoot: null,
  installedVersion: null,
  detected: { path: null, version: null },
  install: { supported: true, scriptUrl: "https://ante.run/install.sh" },
  firstRun: true,
  isExistingUser: false,
};
const s = (o: Partial<OnboardingState>): OnboardingState => ({ ...base, ...o });

describe("routeFor", () => {
  it("fails open without state", () => expect(routeFor(null)).toBe("app"));
  it("skips everything after the first run", () =>
    expect(routeFor(s({ firstRun: false, mode: "existing" }))).toBe("app"));
  it("shows splash then onboarding to new users", () =>
    expect(routeFor(s({}))).toBe("splash-then-onboarding"));
  it("never shows onboarding to existing users", () =>
    expect(routeFor(s({ isExistingUser: true }))).toBe("splash-then-existing"));
});

describe("routeFor by window and lifecycle", () => {
  it("fresh user: the first window runs the flow", () =>
    expect(routeFor(s({}), { owner: true })).toBe("splash-then-onboarding"));
  it("existing user: recorded silently, no flow, in any window", () => {
    expect(routeFor(s({ isExistingUser: true }), { owner: true })).toBe("splash-then-existing");
    expect(routeFor(s({ isExistingUser: true }), { owner: false })).toBe("splash-then-existing");
  });
  it("skipped: a completed skip never shows the flow again", () => {
    const skipped = s({ firstRun: false, mode: "skipped", completedAt: 1 });
    expect(routeFor(skipped, { owner: true })).toBe("app");
    expect(routeFor(skipped, { owner: false })).toBe("app");
  });
  it("second window while setup is unfinished waits instead of running a second flow", () =>
    expect(routeFor(s({}), { owner: false })).toBe("wait-for-onboarding"));
  it("second window opens the app once setup is complete", () =>
    expect(routeFor(s({ firstRun: false, mode: "installed", completedAt: 1 }), { owner: false })).toBe(
      "app",
    ));
  it("window transfer (no state) is exempt in every window", () => {
    expect(routeFor(null, { owner: false })).toBe("app");
    expect(routeFor(null, { owner: true })).toBe("app");
  });
  it("reset: a completed user whose completion was cleared sees the flow again", () => {
    const done = s({ firstRun: false, mode: "existing", completedAt: 1, isExistingUser: true });
    expect(routeFor(done)).toBe("app");
    // onboarding_reset clears completedAt/mode and the frozen existing flag.
    const reset = s({ firstRun: true, mode: null, completedAt: null, isExistingUser: false, anteBin: "/a/ante" });
    expect(routeFor(reset, { owner: true })).toBe("splash-then-onboarding");
  });
});

describe("compareVersions", () => {
  it("compares numerically", () => {
    expect(compareVersions("1.2.10", "1.2.9")).toBe(1);
    expect(compareVersions("0.9.0", "0.9")).toBe(0);
    expect(compareVersions("v0.8.1", "0.9.0")).toBe(-1);
  });
  it("sorts pre-releases below the release", () => {
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
  });
});

describe("planEngine", () => {
  it("uses a detected ante and offers upgrade only when the ante.run release is newer", () => {
    expect(
      planEngine(s({ detected: { path: "/a/ante", version: "0.8.0" } }), "0.9.0"),
    ).toEqual({ kind: "use", path: "/a/ante", version: "0.8.0", upgradeTo: "0.9.0" });
    expect(
      planEngine(s({ detected: { path: "/a/ante", version: "0.9.0" } }), "0.9.0"),
    ).toMatchObject({ kind: "use", upgradeTo: null });
  });

  it("never offers a downgrade", () => {
    expect(
      planEngine(s({ detected: { path: "/a/ante", version: "1.2.0" } }), "0.9.0"),
    ).toMatchObject({ upgradeTo: null });
  });

  it("does not offer an upgrade when versions are unknown or the app cannot install", () => {
    expect(planEngine(s({ detected: { path: "/a/ante", version: null } }), "0.9.0")).toMatchObject({
      upgradeTo: null,
    });
    expect(planEngine(s({ detected: { path: "/a/ante", version: "0.1.0" } }))).toMatchObject({
      upgradeTo: null,
    });
    expect(
      planEngine(
        s({
          detected: { path: "/a/ante", version: "0.1.0" },
          install: { supported: false, scriptUrl: "https://ante.run/install.sh" },
        }),
        "0.9.0",
      ),
    ).toMatchObject({ upgradeTo: null });
  });

  it("installs from ante.run when nothing is found, or reports unavailable", () => {
    expect(planEngine(s({}), "0.9.0")).toEqual({ kind: "install", latestVersion: "0.9.0" });
    expect(planEngine(s({}))).toEqual({ kind: "install", latestVersion: null });
    expect(
      planEngine(s({ install: { supported: false, scriptUrl: "https://ante.run/install.sh" } }), "0.9.0"),
    ).toEqual({ kind: "unavailable" });
  });
});

describe("finishMode / defaultWorkspace", () => {
  it("maps outcomes to modes", () => {
    const use = planEngine(s({ detected: { path: "/a", version: "0.9.0" } }));
    expect(finishMode({ installed: true, plan: use })).toBe("installed");
    expect(finishMode({ installed: false, plan: use })).toBe("existing");
    expect(finishMode({ installed: false, plan: { kind: "unavailable" } })).toBe("skipped");
  });
  it("builds ~/Ante from home", () => {
    expect(defaultWorkspace("/Users/a/")).toBe("/Users/a/Ante");
  });
});
