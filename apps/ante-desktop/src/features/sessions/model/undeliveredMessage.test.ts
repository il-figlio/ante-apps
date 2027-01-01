import { describe, expect, it } from "vitest";
import { appendSteerUser, appendUser } from "../../../integrations/harness/core/apply";
import { sanitizeQueuedMessages } from "../data/sessionStore";
import { canDispatchQueuedHead, dequeueQueuedMessage, editedQueuedMessage, queuedMessageForSubmit } from "./messageQueue";
import { newSession, type QueuedMessage } from "./session";
import {
  followUpDelivery,
  holdRejectedMessage,
  requeueUndeliveredSteer,
  withoutUndeliveredSteer,
} from "./undeliveredMessage";

const message: QueuedMessage = {
  id: "m",
  text: "two",
  attachments: [],
  origin: "phone",
};

describe("followUpDelivery", () => {
  it("queues a typed follow-up when the harness cannot take one mid-turn", () => {
    expect(
      followUpDelivery({ wanted: "steer", steerable: false, alreadyQueued: false }),
    ).toBe("queue");
  });
  it("steers when it can, and honours Queue", () => {
    expect(
      followUpDelivery({ wanted: "steer", steerable: true, alreadyQueued: true }),
    ).toBe("steer");
    expect(
      followUpDelivery({ wanted: "queue", steerable: true, alreadyQueued: false }),
    ).toBe("queue");
  });
  it("never queues a row that is already in the queue", () => {
    expect(
      followUpDelivery({ wanted: "steer", steerable: false, alreadyQueued: true }),
    ).toBe("refuse");
    expect(
      followUpDelivery({ wanted: "queue", steerable: true, alreadyQueued: true }),
    ).toBe("stay-queued");
  });
});

describe("requeueUndeliveredSteer", () => {
  const running = appendUser(newSession("codex", "/r"), "one");
  const steered = appendSteerUser(running, "two");
  const blockId = steered.blocks.at(-1)!.id;

  it("moves the message to the queue once and leaves the turn running", () => {
    const next = requeueUndeliveredSteer(steered, blockId, message, false);
    expect(next.busy).toBe(true);
    expect(next.blocks).toEqual(running.blocks);
    expect(next.queuedMessages).toEqual([message]);
    expect(next.queueStatus).toBe("active");
    expect(requeueUndeliveredSteer(next, blockId, message, false)).toBe(next);
  });
  it("sends it as its own turn when the running one has just ended", () => {
    const next = requeueUndeliveredSteer(
      { ...steered, busy: false },
      blockId,
      message,
      false,
    );
    expect(canDispatchQueuedHead(next)).toBe(true);
  });
  it("waits for the user after a Stop, and never lifts an existing pause", () => {
    expect(
      requeueUndeliveredSteer({ ...steered, busy: false }, blockId, message, true),
    ).toMatchObject({ queueStatus: "paused", queuePauseReason: "interrupted" });
    expect(
      requeueUndeliveredSteer(
        { ...steered, queueStatus: "paused", queuePauseReason: "error" },
        blockId,
        message,
        false,
      ),
    ).toMatchObject({ queueStatus: "paused", queuePauseReason: "error" });
  });
});

it("after a Stop and a new turn, only the old message waits for the user, also after a restart", () => {
  const steered = appendSteerUser(appendUser(newSession("codex", "/r"), "one"), "two");
  const blockId = steered.blocks.at(-1)!.id;
  // The new turn has its own follow-up.
  const next = requeueUndeliveredSteer({ ...steered, queuedMessages: [{ ...message, id: "own" }] }, blockId, message, true);
  const saved = { ...next, busy: false, queuedMessages: sanitizeQueuedMessages(JSON.parse(JSON.stringify(sanitizeQueuedMessages(next.queuedMessages))), true) };
  for (const idle of [{ ...next, busy: false }, saved]) {
    expect(queuedMessageForSubmit(idle, "own", "dispatch")?.id).toBe("own");
    const own = dequeueQueuedMessage(idle, "own");
    expect(own.queuedMessages?.map((entry) => entry.id)).toEqual(["m"]);
    expect(canDispatchQueuedHead(own)).toBe(false);
    expect(queuedMessageForSubmit(own, "m", "dispatch")).toBeUndefined();
    // Until the user sends it.
    expect(queuedMessageForSubmit(own, "m", "steer")?.text).toBe(message.text);
    expect(canDispatchQueuedHead({ ...own, queuedMessages: [editedQueuedMessage(own.queuedMessages![0], "new")] })).toBe(true);
  }
});

it("a queued row that could not be steered goes back to the front", () => {
  const steered = appendSteerUser(appendUser(newSession("codex", "/tmp/project"), "one"), "two");
  const blockId = steered.blocks[steered.blocks.length - 1].id;
  const later = { ...message, id: "later" };
  const waiting = { ...steered, queuedMessages: [later] };
  const order = (wasQueued: boolean) =>
    requeueUndeliveredSteer(waiting, blockId, message, false, wasQueued).queuedMessages?.map((m) => m.id);
  expect(order(true)).toEqual(["m", "later"]);
  expect(order(false)).toEqual(["later", "m"]);
});

it("withoutUndeliveredSteer removes only the guidance the worker never got", () => {
  const working = appendUser(newSession("codex", "/tmp/project"), "one");
  const steered = appendSteerUser(working, "two");
  const failed = steered.blocks[steered.blocks.length - 1].id;
  const next = withoutUndeliveredSteer(steered, failed);
  expect(next.blocks).toEqual(working.blocks);
  expect(next.busy).toBe(steered.busy);
  expect(withoutUndeliveredSteer(next, failed)).toBe(next);
});

it("holdRejectedMessage keeps the text, files, origin and reason without sending", () => {
  const next = holdRejectedMessage(
    newSession("ante", "/gone"),
    message,
    "The project folder could not be opened.",
  );
  expect(next.queuedMessages).toEqual([
    { ...message, error: "The project folder could not be opened." },
  ]);
  expect(canDispatchQueuedHead(next)).toBe(false);
});

it("does not say that the user pressed Stop, when the turn may have ended by itself", () => {
  const steered = appendSteerUser(appendUser(newSession("codex", "/r"), "one"), "two");
  const next = requeueUndeliveredSteer(steered, steered.blocks.at(-1)!.id, message, true);
  expect(JSON.stringify(next.queuedMessages)).toContain("Another turn began before this was sent");
  expect(JSON.stringify(next)).not.toContain("pressed Stop");
});
