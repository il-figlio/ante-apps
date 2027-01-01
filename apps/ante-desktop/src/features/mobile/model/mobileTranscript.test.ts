import { describe, expect, it } from "vitest";
import { newSession, type Block } from "../../sessions/model/session";
import { mobileTranscript } from "./mobileTranscript";
import { acknowledgeAnteMessage, enqueueAnteMessage } from "../../antes/model/anteMessaging";
import { turnStage } from "./mobileStage";
import { watchUpdate } from "./mobileWatch";

const at = Date.UTC(2026, 9, 13, 9);

function session(blocks: Block[]) {
  return { ...newSession("claude", "/repo"), blocks };
}

const prompt = (id: string, text: string, extra: Partial<Block> = {}) =>
  ({
    id,
    role: "user",
    text,
    startedAt: at,
    durationMs: 64_000,
    ...extra,
  }) as Block;
const tool = (id: string, title: string) =>
  ({
    id,
    role: "tool",
    text: title,
    tool: { kind: "read", title, status: "completed" },
  }) as Block;
const reply = (id: string, text: string, extra: Partial<Block> = {}) =>
  ({ id, role: "assistant", text, ...extra }) as Block;

describe("mobile transcript", () => {
  it("explains only the current, otherwise empty phone turn", () => {
    const phone = (id: string) => prompt(id, "Check the bug", {
      origin: "phone", appRequestId: `request-${id}`,
    });
    const render = (blocks: Block[], busy = false) => {
      const current = { ...session(blocks), busy };
      return mobileTranscript(current, {
        busy, stage: turnStage(current), ante: { name: "Pip" },
      }).flatMap((turn) => turn.items).filter((item) => item.type === "notice");
    };
    expect(render([phone("first"), phone("next")])).toEqual([
      expect.objectContaining({ id: "next:no-reply" }),
    ]);
    expect(render([phone("first")], true)).toEqual([]);
    expect(render([prompt("desktop", "Check the bug")])).toEqual([]);
    expect(render([phone("first"), reply("a", "<reaction>👍</reaction>")])).toEqual([]);
    expect(render([phone("first"), reply("a", "All green.")])).toEqual([]);
    expect(render([phone("first"), { id: "n", role: "system", notice: "error", text: "See Desktop" }]))
      .toEqual([expect.objectContaining({ id: "n", text: "See Desktop" })]);
  });

  it("does not count a runtime status as an answer to a phone message", () => {
    const current = session([
      prompt("u", "Check the bug", { origin: "phone", appRequestId: "request-1" }),
      { id: "status", role: "system", text: "Checking available tools" },
    ]);
    const stage = turnStage(current);
    expect(stage?.name).toBe("outcome_unknown");
    for (const ante of [undefined, { name: "Pip" }]) {
      const [turn] = mobileTranscript(current, { busy: false, stage, ante });
      expect(turn.items).toContainEqual(expect.objectContaining({
        id: "u:no-reply",
        type: "notice",
        text: "No reply recorded. Check before sending again.",
      }));
    }
  });

  it.each([
    [0, "New turns paused on Desktop"],
    [2, "Waiting for a free slot…"],
  ] as const)("names a capacity wait at limit %i without starting the timer", (limit, label) => {
    const queued = {
      ...session([prompt("first", "Check the bug", { durationMs: undefined })]),
      busy: true,
      slotWait: { machine: "local", scope: "machine" as const, limit, ahead: 0, running: limit },
    };
    const stage = turnStage(queued);
    expect(stage).toMatchObject({ name: "starting", lastConfirmed: "accepted" });
    for (const ante of [undefined, { name: "Pip" }]) {
      const options = { busy: true, stage, ante };
      const [waiting] = mobileTranscript(queued, options);
      expect(waiting.items.find((item) => item.type === "header")).toMatchObject({
        live: true, label, startedAt: undefined,
      });
      const [starting] = mobileTranscript({ ...queued, slotWait: undefined }, options);
      expect(starting.items.find((item) => item.type === "header")).toMatchObject({
        label: "Starting runtime…",
      });
    }
  });

  it("shows an Ante follow-up’s queue state until delivery", () => {
    const live = { ...session([prompt("first", "Check the bug", { durationMs: undefined })]), busy: true };
    const queued = enqueueAnteMessage(live, {
      id: "phone:2", origin: "phone", text: "Check the tests", attachments: [],
    });
    const render = (state: typeof queued) => mobileTranscript(state, {
      busy: !!state.busy, stage: turnStage(state), ante: { name: "Pip" },
    });
    const pending = render(queued);
    const items = pending.flatMap((turn) => turn.items);
    const index = items.findIndex((item) => item.id === "phone:2");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(items[index + 1]).toMatchObject({ type: "notice", text: "Queued on Desktop." });
    expect(turnStage(queued)?.turnId).toBe("first");
    const paused = { ...queued, busy: false, queueStatus: "paused" as const };
    const stopped = render(paused);
    expect(stopped.flatMap((turn) => turn.items)).toContainEqual(expect.objectContaining({
      type: "notice", text: "Queue paused. Review queued messages in Ante Desktop.",
    }));
    const failed = render({
      ...paused, queuedMessages: [{ ...paused.queuedMessages![0], error: "raw failure /w/app" }],
    });
    expect(failed.flatMap((turn) => turn.items)).toContainEqual(expect.objectContaining({
      type: "notice", text: "Delivery failed. Check this message in Ante Desktop.",
    }));
    expect(JSON.stringify(failed)).not.toContain("raw failure");
    const frame = watchUpdate(null, { turns: stopped, busy: false, older: false })!;
    expect(watchUpdate(frame.baseline, { turns: failed, busy: false, older: false }, true)).not.toBeNull();
    const accepted = acknowledgeAnteMessage(paused, paused.queuedMessages![0], { mode: "new-turn" });
    const delivered = render(accepted).flatMap((turn) => turn.items);
    expect(delivered.filter((item) => item.id === "phone:2")).toHaveLength(1);
    expect(delivered.some((item) => item.type === "notice")).toBe(false);
  });

  it("folds a settled session turn's work behind its status line", () => {
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Fix the bug"),
        reply("p", "Looking into it."),
        tool("t", "Read src/app.ts"),
        reply("a", "Fixed it."),
      ]),
      { busy: false },
    );
    expect(turn.items.map((item) => item.type)).toEqual([
      "user",
      "header",
      "text",
    ]);
    const header = turn.items[1];
    expect(header).toMatchObject({ live: false, durationMs: 64_000 });
    // Opened, the fold reads as on desktop: the note, then the work after it.
    expect(header.type === "header" && header.entries).toEqual([
      { type: "prose", id: "p", text: "Looking into it." },
      expect.objectContaining({
        type: "phase",
        kind: "research",
        title: "Read src/app.ts",
      }),
    ]);
    expect(turn.items[2]).toMatchObject({ text: "Fixed it." });
    expect(turn).toMatchObject({
      footer: true,
      completedAt: at + 64_000,
      copyText: "Looking into it.\n\nFixed it.",
    });
    expect(turn.stampAt).toBeUndefined();
  });

  it("keeps a running turn live, with its work open", () => {
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Fix the bug", { durationMs: undefined }),
        tool("t", "Read src/app.ts"),
      ]),
      { busy: true },
    );
    expect(turn.items[1]).toMatchObject({
      type: "header",
      live: true,
      startedAt: at,
    });
    expect(turn.items.some((item) => item.type === "work")).toBe(true);
    expect(turn.footer).toBeUndefined();
  });

  it("signs an Ante's turn, hides its work and stamps the day", () => {
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Check the build"),
        tool("t", "Read src/app.ts"),
        reply("a", "All green."),
      ]),
      { busy: false, ante: { name: "Pip" } },
    );
    expect(turn.stampAt).toBe(at);
    expect(turn.items.map((item) => item.type)).toEqual([
      "user",
      "header",
      "text",
    ]);
    expect(turn.items[1]).toMatchObject({ label: "Pip", entries: [] });
  });

  it("pins an Ante's reaction to the message it answers", () => {
    const [turn] = mobileTranscript(
      session([prompt("u", "thanks!"), reply("a", "<reaction>👍</reaction>")]),
      { busy: false, ante: { name: "Pip" } },
    );
    expect(turn.items).toEqual([
      expect.objectContaining({ type: "user", reaction: "👍" }),
    ]);
    expect(turn.footer).toBeUndefined();
  });

  it("puts a session the Ante started on a card after the reply that follows it", () => {
    const launch = {
      sessionId: "app-1",
      cwd: "/repo",
      title: "Fix the build",
      harness: "codex" as const,
      model: "gpt-5",
    };
    const [turn] = mobileTranscript(
      session([
        prompt("u", "Fix the build", { anteSpawnedSessions: [launch] }),
        reply("a", "Started a session on it."),
        reply("b", "It's done."),
      ]),
      {
        busy: false,
        ante: { name: "Pip" },
        launch: (entry) => ({
          id: entry.sessionId,
          projectId: "repo",
          project: "repo",
          title: entry.title,
          harness: entry.harness,
          state: "working",
        }),
      },
    );
    expect(turn.items.map((item) => item.type)).toEqual([
      "user",
      "header",
      "text",
      "sessions",
      "text",
    ]);
    expect(turn.items[3]).toEqual({
      type: "sessions",
      id: "a:launches",
      sessions: [
        {
          id: "app-1",
          projectId: "repo",
          project: "repo",
          title: "Fix the build",
          harness: "codex",
          state: "working",
        },
      ],
    });
  });
});
