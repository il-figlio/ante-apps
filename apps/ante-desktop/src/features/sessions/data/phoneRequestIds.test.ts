import { describe, expect, it } from "vitest";
import { newSession } from "../model/session";
import { appendUser } from "../../../integrations/harness/core/apply";
import {
  isPersistableId,
  isPersistableRequestId,
  MAX_REQUEST_ID_LENGTH,
  sanitizeQueuedMessages,
  sanitizeSessionForPersist,
} from "./sessionStore";

// Synthetic: the shape the host gateway builds (`{device uuid}:{phone request id}`)
// and the phone's makeCommandId() output.
const DEVICE = "0b6f3f0e-1d52-4c1e-9a77-3f2a8c1d5e90";
const PHONE_ID = "m1x2y3-abc123def-ghi456jkl";
const COMMAND_ID = `${DEVICE}:${PHONE_ID}`;

describe("phone command IDs survive persistence", () => {
  it("keeps appRequestId on a saved user block", () => {
    const session = appendUser(newSession("codex", "/repo"), "Hi", [], {
      appRequestId: COMMAND_ID,
    });
    expect(sanitizeSessionForPersist(session).blocks[0]).toMatchObject({
      appRequestId: COMMAND_ID,
    });
  });
  it("keeps a queued message whose ID is a command ID", () => {
    const kept = sanitizeQueuedMessages([
      { id: COMMAND_ID, text: "later", attachments: [], origin: "phone" },
    ]);
    expect(kept).toHaveLength(1);
    expect(kept[0].id).toBe(COMMAND_ID);
  });
  it("controls: valid-format IDs survive", () => {
    const session = appendUser(newSession("codex", "/repo"), "Hi", [], {
      appRequestId: "plain-request_1",
    });
    expect(sanitizeSessionForPersist(session).blocks[0]).toMatchObject({
      appRequestId: "plain-request_1",
    });
    expect(
      sanitizeQueuedMessages([{ id: "plain-request_1", text: "x", attachments: [] }]),
    ).toHaveLength(1);
  });
  it("path-component IDs stay strict", () => {
    expect(isPersistableId(COMMAND_ID)).toBe(false);
    expect(isPersistableId("../x")).toBe(false);
  });
});

describe("request ID validator bounds and old saved state", () => {
  it("is bounded and rejects path-like or odd characters", () => {
    expect(isPersistableRequestId(COMMAND_ID)).toBe(true);
    expect(isPersistableRequestId("a".repeat(MAX_REQUEST_ID_LENGTH))).toBe(true);
    expect(isPersistableRequestId("a".repeat(MAX_REQUEST_ID_LENGTH + 1))).toBe(false);
    for (const bad of ["", "../x", "a/b", "a b", "a\nb", "a.b", 5, null])
      expect(isPersistableRequestId(bad)).toBe(false);
  });
  it("drops an over-long or hostile ID instead of failing the save", () => {
    const session = appendUser(newSession("codex", "/repo"), "Hi", [], {
      appRequestId: "../escape",
    });
    const block = sanitizeSessionForPersist(session).blocks[0];
    expect(block).toMatchObject({ text: "Hi" });
    expect(block).not.toHaveProperty("appRequestId");
    expect(
      sanitizeQueuedMessages([{ id: "x".repeat(600), text: "t", attachments: [] }]),
    ).toEqual([]);
  });
  it("loads old files whose blocks and queues were stripped", () => {
    const session = newSession("codex", "/repo");
    session.blocks = [{ id: "u1", role: "user", text: "old turn" }];
    const saved = sanitizeSessionForPersist(session);
    expect(saved.blocks[0]).toMatchObject({ text: "old turn" });
    expect(sanitizeQueuedMessages(undefined)).toEqual([]);
    expect(sanitizeQueuedMessages([])).toEqual([]);
    // A duplicate ID in one queue is still collapsed.
    expect(
      sanitizeQueuedMessages([
        { id: COMMAND_ID, text: "a", attachments: [] },
        { id: COMMAND_ID, text: "b", attachments: [] },
      ]),
    ).toHaveLength(1);
  });
});
