import { describe, expect, it } from "vitest";
import type { Session } from "../../sessions/model/session";
import { commandEvidence } from "./mobileCommandStatus";

const CMD = "dev-1:m1-abc";
type B = Record<string, unknown> & { role: string };
function session(id: string, blocks: B[], extra: Partial<Session> = {}): Session {
  return {
    id,
    blocks: blocks.map((block, index) => ({ id: `b${index}`, text: "synthetic", ...block })),
    ...extra,
  } as unknown as Session;
}
const user = (extra: Record<string, unknown> = {}): B => ({ role: "user", appRequestId: CMD, startedAt: 1, ...extra });
const ask = (s: Session, method = "conversation.send") => commandEvidence(CMD, method, [s.id], () => s);

describe("commandEvidence (command.status, window side)", () => {
  it("a completed turn: output and a recorded end", async () => {
    const s = session("s1", [user({ durationMs: 5 }), { role: "assistant" }]);
    const found = await ask(s);
    expect(found).toEqual({
      checked: true, found: true, where: "turn", sessionId: "s1", busy: false, latestTurnIsThis: true,
      stage: "completed", executed: true,
    });
    expect(JSON.stringify(found)).not.toContain("synthetic");
  });

  it("queued work is queued, not ran", async () => {
    const s = session("s1", [{ role: "user", appRequestId: "other" }, { role: "user", appRequestId: CMD, id: "q" }], {
      busy: true,
      queuedMessages: [{ id: CMD, blockId: "q" }] as unknown as Session["queuedMessages"],
    });
    expect(await ask(s)).toMatchObject({ found: true, where: "queued", stage: "queued", executed: false });
  });

  it("a transcript with only the user message is a receipt, not execution", async () => {
    expect(await ask(session("s1", [user()]))).toMatchObject({ found: true, stage: "received", executed: false });
    // A draft saved but never submitted.
    expect(await ask(session("s1", [user({ draft: true })]))).toMatchObject({ stage: "received", executed: false });
  });

  it("starting: busy, no provider accept, no output", async () => {
    expect(await ask(session("s1", [user()], { busy: true }))).toMatchObject({ stage: "starting", executed: false });
  });

  it("running: the provider accepted the turn (turnReady), or output exists", async () => {
    expect(await ask(session("s1", [user()], { busy: true, turnReady: true, turnReadyAt: 2 }))).toMatchObject({ stage: "running", executed: true });
    expect(await ask(session("s1", [user(), { role: "reasoning" }], { busy: true }))).toMatchObject({ stage: "running", executed: true });
  });

  it("an approval wait or a pending question", async () => {
    const s = session("s1", [user(), { role: "approval", approval: { decided: false } }], { busy: true, turnReady: true });
    expect(await ask(s)).toMatchObject({ stage: "waiting_approval", executed: true });
    const q = session("s1", [user()], { busy: true, turnReady: true, pendingQuestion: {} as Session["pendingQuestion"] });
    expect(await ask(q)).toMatchObject({ stage: "waiting_approval" });
  });

  it("a startup failure: an error ending with no output", async () => {
    const s = session("s1", [user({ durationMs: 1 }), { role: "system", notice: "error" }]);
    expect(await ask(s)).toMatchObject({ stage: "failed", executed: false });
  });

  it("a runtime restart mid-turn records an interruption", async () => {
    const s = session("s1", [user(), { role: "assistant" }, { role: "system", interrupted: { reconnected: false } }]);
    expect(await ask(s)).toMatchObject({ stage: "interrupted", executed: true });
  });

  it("a frontend restart (webview reload) mid-turn: output, nothing running, no end recorded", async () => {
    const s = session("s1", [user(), { role: "assistant" }]);
    expect(await ask(s)).toMatchObject({ stage: "incomplete", executed: true });
    // After the reload the runtime is still running it: running.
    expect(await ask(session("s1", [user(), { role: "assistant" }], { busy: true }))).toMatchObject({ stage: "running" });
  });

  it("a lost reply for a message sent into a running turn: judged by that turn", async () => {
    const s = session("s1", [
      { role: "user", appRequestId: "first", startedAt: 1 },
      { role: "assistant" },
      user({ sentAt: 2, startedAt: undefined }),
    ], { busy: true, turnReady: true });
    expect(await ask(s)).toMatchObject({ found: true, stage: "running" });
    // A later turn started after it, and its end was recorded: completed.
    const later = session("s1", [user({ durationMs: 5 }), { role: "assistant" }, { role: "user", appRequestId: "next", startedAt: 3 }]);
    expect(await ask(later)).toMatchObject({ stage: "completed", latestTurnIsThis: false });
  });

  it("a turn that lost its runtime is not completed just because a later turn exists (RC-F2)", async () => {
    const later = session("s1", [user(), { role: "assistant" }, { role: "user", appRequestId: "next", startedAt: 3 }]);
    expect(await ask(later)).toMatchObject({ stage: "incomplete", executed: true, latestTurnIsThis: false });
  });

  it("reports no trace in a conversation that holds neither", async () => {
    const s = session("s1", [{ role: "user", appRequestId: "other" }]);
    expect(await ask(s)).toMatchObject({ checked: true, found: false, where: null, stage: null });
  });

  it("cannot check a send when the conversation cannot be loaded", async () => {
    expect(await commandEvidence(CMD, "conversation.send", ["gone"], () => undefined)).toEqual({ checked: false });
    expect(await commandEvidence(CMD, "conversation.send", ["gone"], () => Promise.reject(new Error("io")))).toEqual({ checked: false });
    expect(await commandEvidence(CMD, "conversation.send", [], () => undefined)).toEqual({ checked: false });
  });

  it("a start: the session alone is a receipt; its turn says how far it got; the session id is kept", async () => {
    expect(await ask(session("derived", []), "session.start")).toMatchObject({ found: true, where: "session", sessionId: "derived", stage: "received", executed: false });
    expect(await ask(session("derived", [user({ durationMs: 3 }), { role: "assistant" }]), "session.start")).toMatchObject({ where: "turn", sessionId: "derived", stage: "completed" });
    expect(await commandEvidence(CMD, "session.start", ["derived"], () => undefined)).toMatchObject({ checked: true, found: false });
  });
});
