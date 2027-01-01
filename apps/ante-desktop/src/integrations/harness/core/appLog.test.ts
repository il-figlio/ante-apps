import { afterEach, describe, expect, it, vi } from "vitest";
import { appLog, logBootUiReady, setAppLogSink, timed } from "./appLog";
import { registerHarness, sendHarnessTurn, type HarnessAdapter } from "./registry";
import type { HarnessEvent, SendTurnInput } from "./types";

type Line = { event: string; fields: Record<string, unknown> };

function capture(): Line[] {
  const lines: Line[] = [];
  setAppLogSink((event, fields) => lines.push({ event, fields }));
  return lines;
}

afterEach(() => {
  setAppLogSink(null);
  vi.useRealTimers();
});

describe("appLog", () => {
  it("passes events through and drops bursts, reporting the count later", () => {
    vi.useFakeTimers();
    const lines = capture();
    for (let i = 0; i < 50; i += 1) appLog("burst.event", { i });
    expect(lines.filter((l) => l.event === "burst.event")).toHaveLength(30);
    vi.advanceTimersByTime(11_000);
    appLog("burst.event", { i: 99 });
    const suppressed = lines.find((l) => l.event === "log.suppressed");
    expect(suppressed?.fields).toMatchObject({ key: "ui:burst.event", dropped: 20 });
  });

  it("never throws without a backend", () => {
    expect(() => appLog("x.y", { a: 1 })).not.toThrow();
  });

  it("timed logs only slow or failed work", async () => {
    const lines = capture();
    await timed("invoke.slow", { command: "fast" }, async () => 1);
    expect(lines).toHaveLength(0);
    await expect(
      timed("invoke.slow", { command: "boom" }, async () => {
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");
    expect(lines[0]).toMatchObject({
      event: "invoke.slow",
      fields: { command: "boom", ok: false, error: "nope" },
    });
    await timed("invoke.slow", { command: "slow" }, async () => 2, 0);
    expect(lines[1].fields).toMatchObject({ command: "slow", ok: true });
  });
});

describe("turn logging in sendHarnessTurn", () => {
  function adapter(run: (input: SendTurnInput) => Promise<void>): HarnessAdapter {
    return {
      id: "pi",
      live: true,
      sendTurn: run,
      async steerTurn() {},
      async cancelTurn() {},
      respondApproval() {},
      async stopSession() {},
      async forgetSession() {},
      bindSession() {},
    };
  }

  const base = {
    harness: "pi" as const,
    sessionId: "s-log",
    cwd: "/tmp",
    model: "m",
    text: "SECRET PROMPT TEXT",
    runtimeMode: "auto",
  } as unknown as SendTurnInput & { harness: "pi" };

  it("logs start, first token, approvals and end without the prompt", async () => {
    const lines = capture();
    registerHarness(
      adapter(async (input) => {
        input.onEvent({ type: "message.delta", text: "hello" } as HarnessEvent);
        input.onEvent({
          type: "approval.requested",
          requestId: 7,
          title: "rm -rf secret",
          kind: "execute",
        } as HarnessEvent);
        input.onEvent({
          type: "approval.resolved",
          requestId: 7,
          decision: "allow",
        } as HarnessEvent);
      }),
    );
    const seen: string[] = [];
    await sendHarnessTurn({ ...base, onEvent: (e: HarnessEvent) => seen.push(e.type) });
    const names = lines.map((l) => l.event);
    expect(names).toEqual([
      "turn.start",
      "turn.first_token",
      "approval.pending",
      "approval.resolved",
      "turn.end",
    ]);
    expect(seen).toEqual(["message.delta", "approval.requested", "approval.resolved"]);
    const start = lines[0].fields;
    expect(start).toMatchObject({ session: "s-log", harness: "pi", bytes: 18, was_queued: false });
    expect(lines[2].fields).toMatchObject({ kind: "execute", request: 7 });
    expect(JSON.stringify(lines)).not.toContain("SECRET PROMPT");
    expect(JSON.stringify(lines)).not.toContain("rm -rf");
  });

  it("logs a failed turn and a turn queued behind another", async () => {
    const lines = capture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    registerHarness(
      adapter(async () => {
        calls += 1;
        if (calls === 1) await gate;
        else throw new Error("harness refused");
      }),
    );
    const first = sendHarnessTurn({ ...base, onEvent: () => undefined });
    const second = sendHarnessTurn({ ...base, onEvent: () => undefined });
    release();
    await first;
    await expect(second).rejects.toThrow("harness refused");
    const names = lines.map((l) => l.event);
    expect(names).toContain("turn.queued");
    expect(names).toContain("turn.error");
    expect(lines.find((l) => l.event === "turn.start" && l.fields.was_queued)).toBeTruthy();
  });
});

describe("logBootUiReady", () => {
  it("writes boot.ui_ready once with rounded ms and workspace_ms", () => {
    const lines = capture();
    logBootUiReady(120.6, 842.4);
    logBootUiReady(1, 2);
    const boot = lines.filter((l) => l.event === "boot.ui_ready");
    expect(boot).toHaveLength(1);
    expect(boot[0].fields).toEqual({ ms: 842, workspace_ms: 121 });
  });
});
