import { describe, expect, it, vi } from "vitest";

vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));

import {
  CONTINUE_FROM_SAVED_LABEL,
  CONTINUE_FROM_SAVED_NOTE,
  offersContinueFromSaved,
} from "@/features/sessions/sessionError";
import { FEATURES } from "@/features/connection/compat";

describe("Continue in a new session with the saved conversation", () => {
  it("is labelled exactly as on the desktop", () => {
    expect(CONTINUE_FROM_SAVED_LABEL).toBe("Continue in a new session with the saved conversation");
  });

  it("never implies the old session survived", () => {
    expect(CONTINUE_FROM_SAVED_NOTE).toMatch(/new session/);
    expect(CONTINUE_FROM_SAVED_NOTE).toMatch(/not resumed/);
  });

  it("is offered only when the desktop marked the error and supports the action", () => {
    expect(offersContinueFromSaved({ continueFromSaved: true }, ["continueFromSaved"])).toBe(true);
    // An older desktop would resume again and fail the same way.
    expect(offersContinueFromSaved({ continueFromSaved: true }, ["ack"])).toBe(false);
    expect(offersContinueFromSaved({ continueFromSaved: true }, undefined)).toBe(false);
    expect(offersContinueFromSaved({}, ["continueFromSaved"])).toBe(false);
    expect(offersContinueFromSaved(null, ["continueFromSaved"])).toBe(false);
  });

  it("the phone says it understands ordered frames and the action", () => {
    expect(FEATURES).toContain("watchSeq");
    expect(FEATURES).toContain("continueFromSaved");
  });
});
