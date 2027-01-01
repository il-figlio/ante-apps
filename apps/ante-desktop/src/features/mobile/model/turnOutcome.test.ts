import { describe, expect, it } from "vitest";
import { newSession, type Block } from "../../sessions/model/session";
import { turnEvidence } from "./mobileCommandStatus";
import { turnStage } from "./mobileStage";
import { mobileTranscript } from "./mobileTranscript";
import { watchUpdate } from "./mobileWatch";

const base = newSession("ante", "/synthetic");
const input: Block = {
  id: "u", appRequestId: "device:request", role: "user", text: "Read it",
  startedAt: 10, origin: "phone",
};
const events: Record<string, Omit<Block, "id">> = {
  T: { role: "tool", text: "Read file", tool: { title: "Read file", kind: "read", status: "completed" } },
  A: { role: "assistant", text: "The file defines two routes." },
  P: { role: "assistant", text: "Checking the file." },
  B: { role: "assistant", text: "" },
  R: { role: "reasoning", text: "Considering routes." },
};

function history(seq: string, ended: boolean) {
  return {
    ...base, busy: false,
    blocks: [
      { ...input, ...(ended ? { durationMs: 0 } : {}) },
      ...Array.from(seq, (symbol, i) => ({ ...events[symbol], id: String(i) })),
    ],
  };
}

function render(session: ReturnType<typeof history>, named: boolean) {
  return mobileTranscript(session, {
    stage: turnStage(session), busy: session.busy,
    ...(named ? { ante: { name: "Pip" } } : {}),
  });
}

describe("phone turn outcomes", () => {
  it("agrees across status, recovery and both views for 312 idle histories", () => {
    const seqs = [""];
    for (const seq of seqs)
      if (seq.length < 3) for (const key of Object.keys(events)) seqs.push(seq + key);
    expect(seqs).toHaveLength(156);
    for (const seq of seqs) for (const ended of [false, true]) {
      const id = JSON.stringify({ seq, ended });
      const session = history(seq, ended);
      const stage = turnStage(session);
      const evidence = turnEvidence(session, 0);
      const closed = ended && seq.length > 0;
      const text = Math.max(seq.lastIndexOf("A"), seq.lastIndexOf("P"));
      const reply = text < 0 ? "missing" : !closed || seq.lastIndexOf("T") > text ? "partial" : "present";
      expect(evidence.stage, id).toBe(!seq ? "received" : ended ? "completed" : "incomplete");
      expect(stage?.name, id).toBe(closed ? "completed" : "outcome_unknown");
      expect(stage?.reply, id).toBe(reply);
      for (const named of [false, true]) {
        const items = render(session, named).flatMap((t) => t.items);
        expect(items.filter((item) => item.id === "u:no-reply"), id).toHaveLength(reply === "present" ? 0 : 1);
        if (text >= 0)
          expect(items.some((item) => item.type === "text" && item.text.includes(events[seq[text]].text)), id).toBe(true);
      }
    }
  });

  it("changes a partial result to an answer in the same watch without changing request ID", () => {
    function snapshot(seq: string) {
      const s = history(seq, true);
      return { stage: turnStage(s), turns: render(s, true), busy: false, older: false };
    }
    const first = watchUpdate(null, snapshot("PT"))!;
    const done = snapshot("PTA");
    expect(watchUpdate(first.baseline, done, true)?.update).toMatchObject({
      stage: { requestId: input.appRequestId, name: "completed", reply: "present" },
    });
    expect(done.turns[0].items.some((i) => i.id === "u:no-reply")).toBe(false);
  });

  it("uses a joined turn's original end and ignores earlier answers and queued drafts", () => {
    const session = history("A", true);
    session.blocks.push({ ...input, id: "follow", appRequestId: "device:next", sentAt: 20, startedAt: undefined },
      { ...events.T, id: "read" }, { ...input, id: "draft", draft: true });
    expect(turnStage(session)).toMatchObject({ turnId: "follow", name: "completed", reply: "missing" });
    expect(turnEvidence(session, 2)).toMatchObject({ stage: "completed", latest: true });
    for (const named of [true, false])
      expect(render(session, named).flatMap((t) => t.items)).toContainEqual(expect.objectContaining({ id: "follow:no-reply" }));
  });

  it("does not treat a desktop ID as a phone send, and leaves the Box origin untouched", () => {
    const session = history("T", true);
    delete session.blocks[0].origin;
    expect(turnStage(session)?.reply).toBeUndefined();
    expect(turnStage(session, { box: true })?.reply).toBe("missing");
    expect(session.blocks[0].origin).toBeUndefined();
  });

  it("does not convert an interrupted provider into a finished answer when cleanup stamped a duration", () => {
    const session = history("A", true);
    Object.assign(session.blocks[0], { cutShort: true });
    expect(turnStage(session)).toMatchObject({ name: "outcome_unknown", reply: "partial" });
    expect(turnEvidence(session, 0).stage).toBe("incomplete");
  });

  it("ignores hidden output and reports explicit failures ahead of activity", () => {
    const session = history("TA", true);
    session.blocks[2].internal = true;
    expect(turnStage(session)?.reply).toBe("missing");
    session.blocks.push({ id: "error", role: "system", notice: "error", text: "Provider stopped" });
    expect(turnStage(session)?.name).toBe("failed");
    expect(turnEvidence(session, 0).stage).toBe("failed");
    expect(turnStage(session)?.reply).toBeUndefined();
  });
});
