import { describe, expect, it } from "vitest";
import { afterSubmit, AfterSubmitError, failureReply } from "./afterSubmit";

describe("afterSubmit", () => {
  it("marks a failure after the submit so the host answers outcome unknown", async () => {
    const failed = await afterSubmit(() => Promise.reject(new Error("disk full"))).catch((e) => e);
    expect(failed).toBeInstanceOf(AfterSubmitError);
    expect(failureReply(failed)).toEqual({ ok: false, error: "disk full", afterSubmit: true });
  });
  it("leaves a failure before the submit unmarked", () => {
    expect(failureReply(new Error("Project is no longer available"))).toEqual({
      ok: false,
      error: "Project is no longer available",
    });
  });
  it("passes a result through", async () => {
    await expect(afterSubmit(async () => 3)).resolves.toBe(3);
  });
});
