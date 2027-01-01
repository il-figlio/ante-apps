import { describe, expect, it } from "vitest";
import {
  engineStateFromStatus,
  summarizeHealth,
  type EngineSession,
  type HealthSnapshot,
  type ServiceHealth,
  type ServiceHealthState,
} from "./healthModel";

const quiet: HealthSnapshot = {
  at: 1,
  services: [],
  markets: { pausedForSecs: null, strikes: 0 },
  watchdog: { unresponsiveMs: 0, lastFreezeRecoveryAt: null },
};
const svc = (state: ServiceHealthState, extra: Partial<ServiceHealth> = {}): ServiceHealth => ({
  pluginId: "slides",
  serviceId: "dev",
  project: "/p",
  state,
  missedPolls: 0,
  error: null,
  ...extra,
});
const withServices = (...services: ServiceHealth[]): HealthSnapshot => ({ ...quiet, services });

describe("summarizeHealth", () => {
  it("is quiet with no snapshot, an empty one, or healthy parts", () => {
    for (const s of [null, quiet, withServices(svc("running"), svc("starting"))]) {
      expect(summarizeHealth(s, [{ sessionId: "a", state: "connected" }])).toEqual({
        level: "ok",
        label: "",
        problems: [],
      });
    }
  });

  it.each([
    ["unhealthy", "warning", ["retry-service", "open-plugin-logs"]],
    ["restarting", "warning", ["open-plugin-logs"]],
    ["exhausted", "error", ["retry-service", "open-plugin-logs"]],
    ["exited", "error", ["retry-service", "open-plugin-logs"]],
  ] as const)("service %s is a %s with the right actions", (state, level, actions) => {
    const s = summarizeHealth(withServices(svc(state, { missedPolls: 2 })));
    expect(s.level).toBe(level);
    expect(s.problems).toHaveLength(1);
    expect(s.problems[0]!.actions.map((a) => a.kind)).toEqual(actions);
  });

  it("bounds each log preview to a known event and validated metrics", () => {
    const privateText = "synthetic-private-value".repeat(1000);
    const summary = summarizeHealth({
      ...quiet,
      services: [
        svc("restarting", { missedPolls: privateText as unknown as number }),
        svc(privateText as ServiceHealthState),
      ],
      watchdog: { unresponsiveMs: 0, lastFreezeRecoveryAt: 1_700_000_000_000 },
    }, [{ sessionId: privateText, title: privateText, state: "exhausted" }]);
    expect(summary.problems.map((problem) => problem.logPreview)).toEqual([
      "Ante engine: automatic restarts exhausted",
      "Plugin service: restarting\nMissed checks: unknown",
      "Watchdog: freeze recovery\nRelaunch (Unix ms): 1700000000000",
    ]);
  });

  it("retry carries the service identity and project", () => {
    const s = summarizeHealth(withServices(svc("exited")));
    expect(s.problems[0]!.actions[0]).toEqual({
      kind: "retry-service",
      pluginId: "slides",
      serviceId: "dev",
      project: "/p",
    });
  });

  it.each([
    ["reconnecting", "warning", []],
    ["exhausted", "error", ["open-app-log", "export-diagnostics"]],
  ] as const)("engine %s", (state, level, actions) => {
    const engine: EngineSession[] = [
      { sessionId: "a", title: "Fix tests", state },
      { sessionId: "b", state: "connected" },
    ];
    const s = summarizeHealth(quiet, engine);
    expect(s.level).toBe(level);
    expect(s.problems).toHaveLength(1);
    expect(s.problems[0]!.title).toContain("Fix tests");
    expect(s.problems[0]!.actions.map((a) => a.kind)).toEqual(actions);
  });

  it("markets pause is a warning with no action, and zero is not a pause", () => {
    const paused = summarizeHealth({ ...quiet, markets: { pausedForSecs: 42, strikes: 1 } });
    expect(paused.level).toBe("warning");
    expect(paused.problems[0]!.detail).toContain("42 s");
    expect(paused.problems[0]!.actions).toEqual([]);
    expect(summarizeHealth({ ...quiet, markets: { pausedForSecs: 0, strikes: 3 } }).level).toBe("ok");
    expect(summarizeHealth({ ...quiet, markets: { pausedForSecs: 160, strikes: 4 } }).problems[0]!.detail).toContain("3 min");
  });

  it("watchdog: short stalls are ignored, long ones are errors", () => {
    expect(summarizeHealth({ ...quiet, watchdog: { unresponsiveMs: 9_999, lastFreezeRecoveryAt: null } }).level).toBe("ok");
    const s = summarizeHealth({ ...quiet, watchdog: { unresponsiveMs: 45_000, lastFreezeRecoveryAt: null } });
    expect(s.level).toBe("error");
    expect(s.problems[0]!.actions.map((a) => a.kind)).toEqual(["open-app-log", "export-diagnostics"]);
  });

  it("a past freeze recovery is listed but keeps the indicator quiet", () => {
    const s = summarizeHealth({ ...quiet, watchdog: { unresponsiveMs: 0, lastFreezeRecoveryAt: 1_700_000_000_000 } });
    expect(s.level).toBe("ok");
    expect(s.label).toBe("");
    expect(s.problems.map((p) => p.severity)).toEqual(["info"]);
  });

  it("combines sources, sorts errors first and counts only real problems", () => {
    const s = summarizeHealth(
      {
        at: 1,
        services: [svc("unhealthy", { missedPolls: 1 }), svc("exhausted", { serviceId: "b" })],
        markets: { pausedForSecs: 10, strikes: 1 },
        watchdog: { unresponsiveMs: 0, lastFreezeRecoveryAt: 1_700_000_000_000 },
      },
      [{ sessionId: "a", state: "reconnecting" }],
    );
    expect(s.level).toBe("error");
    expect(s.label).toBe("4 problems");
    expect(s.problems[0]!.severity).toBe("error");
    expect(s.problems[s.problems.length - 1]!.severity).toBe("info");
    expect(s.problems).toHaveLength(5);
  });

  it("labels singular and warning-only counts", () => {
    expect(summarizeHealth(withServices(svc("restarting"))).label).toBe("1 issue");
    expect(summarizeHealth(withServices(svc("exited"))).label).toBe("1 problem");
    expect(summarizeHealth(withServices(svc("restarting"), svc("unhealthy", { serviceId: "b", missedPolls: 1 }))).label).toBe("2 issues");
  });
});

describe("engineStateFromStatus", () => {
  it("maps the harness-reconnect status text", () => {
    expect(engineStateFromStatus("")).toBe("connected");
    expect(engineStateFromStatus(null)).toBe("connected");
    expect(engineStateFromStatus("Ante stopped unexpectedly. Reconnecting…")).toBe("reconnecting");
    expect(
      engineStateFromStatus("Ante stopped unexpectedly. Restarting it; this turn is interrupted."),
    ).toBe("reconnecting");
    expect(engineStateFromStatus("Ante could not be restarted: boom")).toBe("exhausted");
    expect(engineStateFromStatus("Thinking")).toBe("connected");
  });
});
