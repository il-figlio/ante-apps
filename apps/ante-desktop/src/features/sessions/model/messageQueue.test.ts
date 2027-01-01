import { describe, expect, it, vi } from "vitest";
import { appendPreparingHandoff } from "./handoff";
import {
  canSteerQueued,
  withSwarmItems,
  canDispatchQueuedHead,
  canSteerQueuedHead,
  dequeueQueuedMessage,
  editedQueuedMessage,
  isEditingQueuedHead,
  queuedHead,
  queuedMessageAction,
  queuedMessageForSubmit,
} from "./messageQueue";
import { newSession, type QueuedMessage, type Session } from "./session";

function queued(id: string, text = id): QueuedMessage {
  return { id, text, attachments: [] };
}

function chat(patch: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/tmp/project"),
    queuedMessages: [queued("a", "first"), queued("b", "second")],
    queueStatus: "active",
    ...patch,
  };
}

describe("queuedHead", () => {
  it.each(["/swarm test", " /Parallel 3", "/council", "/delegate plan", "/draft /orchestrator example"])(
    "holds a restored or edited group command (%s) without swallowing the next message",
    (text) => {
      try {
        vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "");
        const literal = { ...queued("report", text), verbatim: true };
        for (const command of [queued("group", text), editedQueuedMessage(literal, text + " now")]) {
          const session = chat({ queuedMessages: [command, queued("next")] });
          expect(queuedHead(session)?.id).toBe("next");
          expect(queuedMessageAction(session, command, true)).toBeUndefined();
          expect(queuedMessageForSubmit(session, command.id, "dispatch")).toBeUndefined();
          expect(queuedMessageForSubmit(session, command.id, "steer")).toBeUndefined();
          expect(canSteerQueued({ ...session, busy: true, turnReady: true }, command)).toBe(false);
          expect(queuedHead(chat({ queuedMessages: [editedQueuedMessage(command, "Do this alone")] }))?.id).toBe(command.id);
        }
        expect(queuedHead(chat({ queuedMessages: [literal] }))).toBe(literal);
        vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "1");
        expect(queuedHead(chat({ queuedMessages: [queued("group", text)] }))?.id).toBe("group");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("keeps saved group drafts without sending them or blocking the next ordinary turn", () => {
    const group = { ...queued("group", "Split the work"), intent: "orchestrate" as const };
    const session = chat({ queuedMessages: [group, queued("next")] });
    try {
      vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "");
      expect(queuedHead(session)?.id).toBe("next");
      expect(queuedMessageAction(session, group, true)).toBeUndefined();
      expect(queuedMessageForSubmit(session, "group", "dispatch")).toBeUndefined();
      expect(queuedMessageForSubmit(session, "group", "steer")).toBeUndefined();
      vi.stubEnv("VITE_EXPERIMENTAL_GROUP_RUNS", "1");
      expect(queuedHead(session)).toBe(group);
      expect(queuedMessageAction({ ...session, busy: true }, group, true)).toBe("wait");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the first queued follow-up", () => {
    expect(queuedHead(chat())?.id).toBe("a");
    expect(queuedHead(chat({ queuedMessages: undefined }))).toBeUndefined();
  });
});

describe("isEditingQueuedHead", () => {
  it("is true only when the head row is the one being edited", () => {
    expect(isEditingQueuedHead(chat())).toBe(false);
    expect(isEditingQueuedHead(chat({ editingQueuedMessageId: "a" }))).toBe(
      true,
    );
    expect(isEditingQueuedHead(chat({ editingQueuedMessageId: "b" }))).toBe(
      false,
    );
  });
});

describe("canDispatchQueuedHead", () => {
  it("dispatches an idle session with a queued head", () => {
    expect(canDispatchQueuedHead(chat())).toBe(true);
  });

  it("holds while the session is busy, paused, or resuming", () => {
    expect(canDispatchQueuedHead(chat({ busy: true }))).toBe(false);
    expect(canDispatchQueuedHead(chat({ queueStatus: "paused" }))).toBe(false);
    expect(canDispatchQueuedHead(chat({ queueStatus: "resuming" }))).toBe(
      false,
    );
  });

  it("holds while the last turn is stopped at a usage limit", () => {
    expect(
      canDispatchQueuedHead(chat({ usageLimit: { resetsAt: 1_000 } })),
    ).toBe(false);
  });

  it("holds only when the head item is being edited", () => {
    expect(canDispatchQueuedHead(chat({ editingQueuedMessageId: "a" }))).toBe(
      false,
    );
    expect(canDispatchQueuedHead(chat({ editingQueuedMessageId: "b" }))).toBe(
      true,
    );
  });

  it("does not dispatch during a preparing handoff", () => {
    const preparing = appendPreparingHandoff(
      chat({ queuedMessages: [queued("a")] }),
      "claude",
      "cursor",
    );
    expect(canDispatchQueuedHead(preparing)).toBe(false);
  });

  it("does not dispatch an empty queue", () => {
    expect(canDispatchQueuedHead(chat({ queuedMessages: undefined }))).toBe(
      false,
    );
  });
});

describe("actions on a queued message", () => {
  const running = chat({ harness: "ante", busy: true, turnReady: true });
  const message = queued("a", "Also check comments");

  it("offers steering only to the first eligible row in a named-agent conversation", () => {
    const second = queued("b");
    expect(queuedMessageAction(running, message, true, true)).toBe("steer");
    expect(queuedMessageAction(running, second, true, true)).toBe("wait");
    expect(queuedMessageAction(running, second, true)).toBe("steer");
    expect(queuedMessageAction({ ...running, busy: false }, second, true, true)).toBe("send");
  });

  it("does not offer mid-turn delivery for work requiring a new turn", () => {
    expect(queuedMessageAction(running, { ...message, intent: "plan" }, true)).toBe("wait");
    expect(queuedMessageAction(running, queued("a", "/operator"), true)).toBe("wait");
    expect(queuedMessageAction(running, message, false)).toBe("wait");
    expect(queuedMessageAction(running, message, true)).toBe("steer");
  });

  it("offers no shortcut past waiting for an edit, resume or unavailable project", () => {
    for (const state of [
      { queueStatus: "paused" }, { queueStatus: "resuming" },
      { editingQueuedMessageId: "a" }, { worktreePreparing: true },
    ] as const) {
      expect(queuedMessageAction({ ...running, ...state }, message, true)).toBeUndefined();
    }
    expect(queuedMessageAction(running, { ...message, unfinished: true }, true)).toBeUndefined();
    expect(queuedMessageAction(running, { ...message, held: true }, false)).toBeUndefined();
  });
});

describe("canSteerQueuedHead", () => {
  it("still takes follow-ups while an optional asynchronous question is open", () => {
    expect(
      canSteerQueuedHead(
        chat({
          busy: true,
          turnReady: true,
          pendingQuestion: { requestId: 1, questions: [], autoResolveAt: 1000 },
        }),
      ),
    ).toBe(true);
  });
  it("holds during startup and allows delivery once the busy turn is ready", () => {
    expect(canSteerQueuedHead(chat({ busy: true }))).toBe(false);
    expect(canSteerQueuedHead(chat({ busy: true, turnReady: true }))).toBe(
      true,
    );
    expect(canSteerQueuedHead(chat({ turnReady: true }))).toBe(false);
  });

  it.each([
    { queueStatus: "paused" as const },
    { queueStatus: "resuming" as const },
    { editingQueuedMessageId: "a" },
    { worktreePreparing: true },
    { worktreeRemoved: true },
    { slotWait: { machine: "local", ahead: 0, limit: 1, scope: "machine" as const, running: 1 } },
    { usageLimit: { resetsAt: 1000 } },
    { pendingQuestion: { requestId: 1, questions: [] } },
  ])("holds an unavailable session: %j", (patch) => {
    expect(
      canSteerQueuedHead(chat({ busy: true, turnReady: true, ...patch })),
    ).toBe(false);
  });

  it.each(["plan", "orchestrate"] as const)(
    "waits for an idle turn for %s",
    (intent) => {
      expect(
        canSteerQueuedHead(
          chat({
            busy: true,
            turnReady: true,
            queuedMessages: [{ ...queued("a"), intent }],
          }),
        ),
      ).toBe(false);
    },
  );
});

describe("dequeueQueuedMessage", () => {
  it("drops the id and clears queue state when the last item goes", () => {
    const one = chat({ queuedMessages: [queued("a")], queueStatus: "active" });
    expect(dequeueQueuedMessage(one, "a")).toMatchObject({
      queuedMessages: undefined,
      queueStatus: undefined,
    });
  });

  it("keeps editing another row after the head is sent", () => {
    const next = dequeueQueuedMessage(
      chat({ editingQueuedMessageId: "b" }),
      "a",
    );
    expect(next.queuedMessages?.map((message) => message.id)).toEqual(["b"]);
    expect(next.editingQueuedMessageId).toBe("b");
    expect(next.queueStatus).toBe("active");
  });
});

describe("queuedMessageForSubmit", () => {
  it("only auto-dispatches the idle head", () => {
    expect(queuedMessageForSubmit(chat(), "a", "dispatch")?.id).toBe("a");
    expect(queuedMessageForSubmit(chat(), "b", "dispatch")).toBeUndefined();
    expect(
      queuedMessageForSubmit(chat({ busy: true }), "a", "dispatch"),
    ).toBeUndefined();
  });

  it("does not send a row that is being edited, or as it was before an edit", () => {
    const text = chat().queuedMessages![0].text;
    expect(queuedMessageForSubmit(chat(), "a", "dispatch", text)?.id).toBe("a");
    for (const mode of ["dispatch", "steer"] as const) {
      expect(queuedMessageForSubmit(chat({ busy: mode === "steer" }), "a", mode, "older words")).toBeUndefined();
      expect(queuedMessageForSubmit(chat({ busy: mode === "steer", editingQueuedMessageId: "a" }), "a", mode, text)).toBeUndefined();
    }
  });

  it("lets Steer target any remaining row, including while busy or paused", () => {
    expect(queuedMessageForSubmit(chat({ busy: true }), "b", "steer")?.id).toBe(
      "b",
    );
    expect(
      queuedMessageForSubmit(chat({ queueStatus: "paused" }), "a", "steer")?.id,
    ).toBe("a");
    expect(queuedMessageForSubmit(chat(), "missing", "steer")).toBeUndefined();
  });
});

it("whether a queued message can be steered is asked of that message, not of the first one", () => {
  const plan = { id: "p", text: "plan", attachments: [], intent: "plan" as const };
  const work = { id: "w", text: "work", attachments: [], intent: "default" as const };
  const session = chat({ busy: true, turnReady: true, queuedMessages: [work, plan] });
  expect([canSteerQueued(session, work), canSteerQueued(session, plan)]).toEqual([true, false]);
});

it("the items of a run that did not start are in the message that is kept", () => {
  const message = { id: "m", text: "Check {item}", attachments: [] };
  expect(withSwarmItems(message, ["a", "b"]).text).toBe("Check {item}\n\nItems:\na\nb");
  expect(withSwarmItems(message, undefined)).toBe(message);
});
