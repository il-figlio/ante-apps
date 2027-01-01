import { describe, expect, it } from "vitest";
import { newSession, type Block } from "../../sessions/model/session";
import { mobileTranscript } from "./mobileTranscript";
import { stageKey, stageLabel, turnStage } from "./mobileStage";
import { watchUpdate } from "./mobileWatch";

const at = Date.UTC(2026, 9, 13, 9);
const session = (blocks: Block[], extra: object = {}) => ({
  ...newSession("claude", "/repo"),
  blocks,
  ...extra,
});
const prompt = (extra: Partial<Block> = {}) =>
  ({
    id: "u1",
    role: "user",
    text: "Fix the bug",
    startedAt: at,
    appRequestId: "device:req1",
    ...extra,
  }) as Block;
const reply = (extra: Partial<Block> = {}) =>
  ({ id: "a1", role: "assistant", text: "Done.", ...extra }) as Block;
const note = (extra: Partial<Block>) =>
  ({ id: "n1", role: "system", text: "x", ...extra }) as Block;

describe("execution stage of the latest turn", () => {
  it("is nothing for a session with no turn", () => {
    expect(turnStage(session([]))).toBeNull();
  });

  it("is starting while the turn is in flight but nothing confirms the runtime", () => {
    const stage = turnStage(session([prompt()], { busy: true }));
    expect(stage).toMatchObject({
      name: "starting",
      at,
      requestId: "device:req1",
      startedAt: at,
      lastConfirmed: "accepted",
    });
    expect(stage?.runningAt).toBeUndefined();
    expect(stageLabel("starting")).toBe("Starting runtime…");
  });

  it("is running only once the provider accepted the turn or output exists, timed from that", () => {
    const accepted = turnStage(
      session([prompt()], { busy: true, turnReady: true, turnReadyAt: at + 4_000 }),
    );
    expect(accepted).toMatchObject({ name: "running", runningAt: at + 4_000, at: at + 4_000 });
    const streaming = turnStage(
      session([prompt(), reply({ startedAt: at + 7_000, streaming: true })], { busy: true }),
    );
    expect(streaming).toMatchObject({ name: "running", runningAt: at + 7_000 });
    // The earlier of the two confirms it.
    const both = turnStage(
      session([prompt(), reply({ startedAt: at + 7_000 })], {
        busy: true,
        turnReady: true,
        turnReadyAt: at + 4_000,
      }),
    );
    expect(both?.runningAt).toBe(at + 4_000);
    // Output with no time still confirms Running, and carries no timer start.
    const untimed = turnStage(session([prompt(), reply()], { busy: true }));
    expect(untimed?.name).toBe("running");
    expect(untimed?.runningAt).toBeUndefined();
  });

  it("is waiting for approval when a call or a question blocks the running turn", () => {
    const approval = {
      id: "t1",
      role: "tool",
      text: "Run rm",
      startedAt: at + 9_000,
      approval: { decided: false },
    } as unknown as Block;
    expect(turnStage(session([prompt(), approval], { busy: true }))).toMatchObject({
      name: "waiting_approval",
      lastConfirmed: "running",
    });
    expect(
      turnStage(
        session([prompt()], {
          busy: true,
          turnReady: true,
          turnReadyAt: at + 1,
          pendingQuestion: { requestId: 1, title: "", questions: [] },
        }),
      )?.name,
    ).toBe("waiting_approval");
  });

  it("ends as completed, failed, interrupted or outcome unknown, each naming what was last confirmed", () => {
    expect(
      turnStage(session([prompt({ durationMs: 3_000 }), reply()])),
    ).toMatchObject({ name: "completed", at: at + 3_000, lastConfirmed: "running" });
    expect(
      turnStage(session([prompt(), note({ notice: "error", text: "Provider failed" })])),
    ).toMatchObject({ name: "failed", lastConfirmed: "accepted" });
    expect(
      turnStage(
        session([
          prompt(),
          reply(),
          note({ notice: "error", interrupted: { reconnected: true } }),
        ]),
      ),
    ).toMatchObject({ name: "interrupted", lastConfirmed: "running" });
    expect(
      turnStage(session([prompt(), note({ notice: "interrupt", text: "Stopped" })]))?.name,
    ).toBe("interrupted");
    // A turn the desktop recorded but never saw start or end: the restart case.
    expect(turnStage(session([prompt()]))).toMatchObject({
      name: "outcome_unknown",
      lastConfirmed: "accepted",
    });
  });

  it("reads the latest submitted turn, not a queued message or an earlier one", () => {
    const queued = prompt({ id: "u2", appRequestId: "device:req2" });
    const stage = turnStage(
      session([prompt({ durationMs: 1 }), reply(), queued], {
        busy: true,
        queuedMessages: [{ id: "device:req2", blockId: "u2", text: "next", attachments: [] }],
      }),
    );
    expect(stage?.turnId).toBe("u1");
  });

  it("does not tick between polls, so an unchanged turn is not resent", () => {
    const first = turnStage(session([prompt()], { busy: true }))!;
    const later = turnStage(session([prompt()], { busy: true }))!;
    expect(stageKey(first)).toBe(stageKey(later));
  });
});

describe("stage on watch frames", () => {
  const turns = [{ id: "u1", items: [] }];
  const base = { busy: true, older: false, turns };
  it("sends no stage field to a desktop-side caller that has none (older shape unchanged)", () => {
    const frame = watchUpdate(null, base)!;
    expect(frame.update).not.toHaveProperty("stage");
  });
  it("sends the stage with the first frame and again only when it changes", () => {
    const starting = turnStage(session([prompt()], { busy: true }))!;
    const first = watchUpdate(null, { ...base, stage: starting })!;
    expect(first.update).toMatchObject({ stage: starting });
    expect(watchUpdate(first.baseline, { ...base, stage: { ...starting } })).toBeNull();
    const running = turnStage(
      session([prompt()], { busy: true, turnReady: true, turnReadyAt: at + 1 }),
    )!;
    const next = watchUpdate(first.baseline, { ...base, stage: running })!;
    expect(next.update).toMatchObject({ stage: running });
  });
});

describe("what a live turn says before it is running", () => {
  it("says Starting runtime, never Thinking or Working, and starts no timer", () => {
    const live = session([prompt()], { busy: true });
    const stage = turnStage(live)!;
    const [turn] = mobileTranscript(live, { busy: true, stage });
    const header = turn.items.find((item) => item.type === "header");
    expect(header).toMatchObject({ live: true, label: "Starting runtime…" });
    expect(header && "startedAt" in header ? header.startedAt : undefined).toBeUndefined();
  });

  it("starts the work timer at the confirmed Running, not at submission", () => {
    const live = session([prompt()], { busy: true, turnReady: true, turnReadyAt: at + 4_000 });
    const [turn] = mobileTranscript(live, { busy: true, stage: turnStage(live) });
    const header = turn.items.find((item) => item.type === "header");
    expect(header).toMatchObject({ live: true, startedAt: at + 4_000 });
    expect(header && "label" in header ? header.label : undefined).toBeUndefined();
  });

  it("an Ante's live header also waits for Running before it thinks", () => {
    const live = session([prompt()], { busy: true });
    const [turn] = mobileTranscript(live, {
      busy: true,
      stage: turnStage(live),
      ante: { name: "Scout" },
    });
    expect(turn.items.find((item) => item.type === "header")).toMatchObject({
      label: "Starting runtime…",
    });
  });
});
