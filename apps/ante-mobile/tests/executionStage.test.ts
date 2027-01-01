import { describe, expect, it } from "vitest";
import { BOUNDS_MS, busyWords, observeStage, resolveStage, sendingBound, stageIsFor, stageLabel } from "@/features/workspace/executionStage";

const T0 = 1_000_000;
const track = (extra = {}) => ({ requestId: "req1", sentAt: T0, ...extra });
const desktop = (name: string, extra = {}) => ({
  stage: { name, requestId: "device-uuid:req1", ...extra },
  at: T0 + 2_000,
});

describe("execution stages on the phone", () => {
  it("is Sending until the desktop replies, then Accepted, and never claims work", () => {
    expect(resolveStage(track(), T0 + 1_000).name).toBe("sending");
    expect(resolveStage(track({ acceptedAt: T0 + 500 }), T0 + 1_000).name).toBe("accepted");
    for (const name of ["sending", "accepted", "starting"] as const) expect(stageLabel(name)).not.toMatch(/Thinking|Working/);
    expect(stageLabel("running")).toBe("Working…");
  });

  it("takes the desktop's stage only for the turn it sent", () => {
    expect(stageIsFor(desktop("running").stage, "req1")).toBe(true);
    expect(stageIsFor({ name: "running", requestId: "device:other" }, "req1")).toBe(false);
    expect(stageIsFor({ name: "running" }, "req1")).toBe(false);
    expect(resolveStage(track({ acceptedAt: T0, desktop: { stage: { name: "running", requestId: "d:other" }, at: T0 } }), T0 + 5).name).toBe("accepted");
    expect(resolveStage(track({ acceptedAt: T0, desktop: desktop("starting") }), T0 + 3_000).name).toBe("starting");
    expect(resolveStage(track({ acceptedAt: T0, desktop: desktop("running") }), T0 + 3_000).name).toBe("running");
  });

  it("bounds Sending and says nothing was confirmed", () => {
    const late = resolveStage(track(), T0 + BOUNDS_MS.sending + 1);
    expect(late.failure?.name).toBe("outcome_unknown");
    expect(late.failure?.message).toContain("Last confirmed: nothing yet");
    expect(late.failure?.message).toContain("Check the conversation before sending again");
    expect(late.failure?.message).not.toContain("not run twice");
    expect(resolveStage(track(), T0 + BOUNDS_MS.sending).failure).toBeUndefined();
  });

  it("bounds Accepted and Starting, each naming the last confirmed stage", () => {
    const accepted = resolveStage(track({ acceptedAt: T0 }), T0 + BOUNDS_MS.accepted + 1);
    expect(accepted.failure?.message).toContain("Last confirmed: Accepted and recorded by the desktop");
    const starting = resolveStage(track({ acceptedAt: T0, desktop: { ...desktop("starting"), at: T0 + 100 } }), T0 + 100 + BOUNDS_MS.starting + 1);
    expect(starting.failure?.message).toContain("Last confirmed: Starting runtime");
  });

  it("does not bound a long run, but reports lost contact naming Running", () => {
    const running = track({ acceptedAt: T0, desktop: desktop("running") });
    expect(resolveStage(running, T0 + 3 * 3_600_000).failure).toBeUndefined();
    const lost = resolveStage(running, T0 + 100_000, T0 + 10_000);
    expect(lost.failure?.name).toBe("outcome_unknown");
    expect(lost.failure?.message).toContain("Last confirmed: Running");
    expect(resolveStage(running, T0 + 30_000, T0 + 10_000).failure).toBeUndefined();
  });

  it("an ending carries what it stood on and is never failed by a bound", () => {
    const ended = resolveStage(
      track({ acceptedAt: T0, desktop: desktop("interrupted", { lastConfirmed: "running" }) }),
      T0 + 10 * 3_600_000,
      T0,
    );
    expect(ended).toMatchObject({ name: "interrupted", lastConfirmed: "running" });
    expect(ended.failure).toBeUndefined();
  });

  it("does not restart the bound for identical reports or regress a running turn", () => {
    const starting = observeStage(track(), desktop("starting").stage, T0);
    const polled = observeStage(starting, desktop("starting").stage, T0 + 60_000);
    expect(resolveStage(polled, T0 + BOUNDS_MS.starting + 1).failure?.name).toBe("outcome_unknown");
    const running = observeStage(starting, desktop("running").stage, T0 + 1);
    expect(observeStage(running, desktop("starting").stage, T0 + 10)).toBe(running);
    const ended = observeStage(running, desktop("completed").stage, T0 + 20);
    expect(observeStage(ended, desktop("running").stage, T0 + 30)).toBe(ended);
  });

  it.each(["missing", "partial", "present"])("preserves %s reply evidence only for a matching ending", reply => {
    const result = (name: string, extra: object) =>
      resolveStage(track({ acceptedAt: T0, desktop: desktop(name, extra) }), T0 + 5_000);
    expect(result("completed", { reply })).toMatchObject({ name: "completed", reply });
    expect(result("outcome_unknown", { reply: "partial" }).reply).toBe("partial");
    expect(result("completed", { reply, requestId: "other" }).reply).toBeUndefined();
    expect(result("running", { reply }).reply).toBeUndefined();
    expect(result("completed", {}).reply).toBeUndefined();
    expect(result("completed", { reply: "future" }).reply).toBeUndefined();
  });

  it("list rows say Working only for a confirmed Running", () => {
    expect(busyWords({ name: "running" })).toBe("Working");
    expect(busyWords({ name: "starting" })).toBe("Starting");
    expect(busyWords({ name: "waiting_approval" })).toBe("Needs attention");
    expect(busyWords(undefined)).toBe("Active");
  });
});

it("allows a send at least as long as the link does for its size", () => {
  // exchange_timeout in mobile-link's transport.rs: 35 s, and a second per 256 KiB up to 120.
  const link = (bytes: number) => 35_000 + Math.min(Math.floor(bytes / (256 * 1024)), 120) * 1000;
  for (const bytes of [0, 1_000, 10_000_000, 24 * 1024 * 1024, 64 * 1024 * 1024])
    expect(sendingBound(bytes)).toBe(link(bytes) + 10_000);
});
