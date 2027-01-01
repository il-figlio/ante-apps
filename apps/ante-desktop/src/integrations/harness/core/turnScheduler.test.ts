import { describe, expect, it } from "vitest";
import scenarios from "./turnSlotScenarios.json";
import {
  TurnSlotLedger,
  automaticTurnSlotLimit,
  sanitizeTurnSlotLimits,
  slotWaitDetail,
  slotWaitLine,
  type TurnSlotLimits,
  type TurnSlotStatus,
} from "./turnScheduler";

type Expect = "running" | { ahead: number; limit: number; scope: string; running: number } | null;
type Step = {
  op: string;
  ticket?: string;
  machine?: string;
  owner?: string;
  processors?: number;
  limits?: TurnSlotLimits;
  expect?: Expect;
  granted?: string[];
  dropped?: string[];
  released?: string[];
  running?: string[];
  waiting?: string[];
};
type Scenario = {
  name: string;
  capacity?: Record<string, number>;
  limits?: TurnSlotLimits;
  steps: Step[];
};

function shape(status: TurnSlotStatus | undefined) {
  if (status === undefined) return null;
  if (status === "running") return "running";
  const { ahead, limit, scope, running } = status;
  return { ahead, limit, scope, running };
}

describe("turn slot ledger (shared scenarios)", () => {
  for (const scenario of scenarios.scenarios as Scenario[]) {
    it(scenario.name, () => {
      const ledger = new TurnSlotLedger(scenario.capacity, scenario.limits);
      let version = ledger.snapshot().version;
      for (const [index, step] of scenario.steps.entries()) {
        const where = `${scenario.name} step ${index} (${step.op})`;
        switch (step.op) {
          case "acquire":
            expect(shape(ledger.acquire(step.ticket!, step.machine!, step.owner!)), where).toEqual(
              step.expect,
            );
            break;
          case "status":
            expect(shape(ledger.status(step.ticket!)), where).toEqual(step.expect);
            break;
          case "release":
            expect(ledger.release(step.ticket!), where).toEqual(step.granted);
            break;
          case "releaseOwner":
            expect(ledger.releaseOwner(step.owner!), where).toEqual(step.granted);
            break;
          case "limits":
            expect(ledger.setLimits(step.limits!), where).toEqual(step.granted);
            break;
          case "capacity":
            expect(ledger.setCapacity(step.machine!, step.processors!), where).toEqual(step.granted);
            break;
          case "forgetMachine":
            expect(ledger.forgetMachine(step.machine!), where).toEqual({
              dropped: step.dropped,
              released: step.released,
              granted: step.granted,
            });
            break;
          case "state": {
            const snapshot = ledger.snapshot();
            expect(snapshot.running.map((entry) => entry.ticket), where).toEqual(step.running);
            expect(snapshot.waiting.map((entry) => entry.ticket), where).toEqual(step.waiting);
            break;
          }
          default:
            throw new Error(`unknown op ${step.op}`);
        }
        const next = ledger.snapshot().version;
        expect(next, where).toBeGreaterThanOrEqual(version);
        version = next;
      }
    });
  }
});

describe("turn slot ledger", () => {
  it("bumps the version on every change so stale snapshots can be ignored", () => {
    const ledger = new TurnSlotLedger({ local: 1 });
    const v0 = ledger.snapshot().version;
    ledger.acquire("a", "local", "w");
    const v1 = ledger.snapshot().version;
    ledger.acquire("a", "local", "w");
    expect(ledger.snapshot().version).toBe(v1);
    ledger.release("a");
    expect(v1).toBeGreaterThan(v0);
    expect(ledger.snapshot().version).toBeGreaterThan(v1);
  });

  it("reports waiting turns with their reason in the snapshot", () => {
    const ledger = new TurnSlotLedger({ local: 1 });
    ledger.acquire("a", "local", "w");
    ledger.acquire("b", "local", "w");
    expect(ledger.snapshot()).toMatchObject({
      capacity: { local: 1 },
      running: [{ ticket: "a", machine: "local" }],
      waiting: [{ ticket: "b", machine: "local", ahead: 0, limit: 1, scope: "machine", running: 1 }],
    });
  });

  it("sanitizes limits and derives the automatic limit from processors", () => {
    expect(sanitizeTurnSlotLimits({ overall: -2, machines: { local: 3.7, bad: "x", "": 2 } })).toEqual({
      overall: 0,
      machines: { local: 3 },
    });
    expect(sanitizeTurnSlotLimits(undefined)).toEqual({ overall: null, machines: {} });
    expect(automaticTurnSlotLimit(10)).toBe(10);
    expect(automaticTurnSlotLimit(0)).toBe(1);
    expect(automaticTurnSlotLimit(undefined)).toBe(1);
  });
});

describe("slot wait copy", () => {
  it("says how far back the turn is and which limit holds it", () => {
    expect(slotWaitDetail({ machine: "local", ahead: 2, limit: 4, scope: "machine", running: 4 })).toBe(
      "2 ahead · limit 4 running",
    );
    expect(slotWaitDetail({ machine: "local", ahead: 0, limit: 4, scope: "machine", running: 4 })).toBe(
      "Next in line · limit 4 running",
    );
    expect(slotWaitLine({ machine: "local", ahead: 0, limit: 0, scope: "machine", running: 0 })).toBe(
      "Waiting for a slot · Held: limit is 0 (Settings › Providers)",
    );
    expect(slotWaitDetail({ machine: "local", ahead: 0, limit: 0, scope: "overall", running: 0 })).toBe(
      "Held: overall limit is 0 (Settings › Providers)",
    );
  });
});
