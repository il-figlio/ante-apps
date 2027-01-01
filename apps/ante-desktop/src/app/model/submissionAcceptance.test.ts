import { expect, it, vi } from "vitest";
import { submitAfterProjectSync } from "./submissionAcceptance";

it("waits for a moved project's state to be rebased before submitting", async () => {
  let resolveMove!: () => void;
  const applyLocationChange = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveMove = resolve;
      }),
  );
  const submit = vi.fn(() => true);
  const accepted = submitAfterProjectSync({
    cwd: "/old-path",
    sync: Promise.resolve({ path: "/new-path", identity: "repo", moved: true }),
    applyLocationChange,
    submit,
    onError: vi.fn(),
  });
  await Promise.resolve();
  expect(applyLocationChange).toHaveBeenCalledWith("/old-path", "/new-path");
  expect(submit).not.toHaveBeenCalled();
  resolveMove();
  await expect(accepted).resolves.toBe(true);
  expect(submit).toHaveBeenCalledOnce();
});

it("propagates an asynchronous deferred rejection instead of treating its promise as acceptance", async () => {
  const accepted = submitAfterProjectSync({
    cwd: "/repo",
    sync: Promise.resolve({ path: "/repo", identity: "repo", moved: false }),
    applyLocationChange: vi.fn(),
    submit: async () => false,
    onError: vi.fn(),
  });
  await expect(accepted).resolves.toBe(false);
});

it("rejects acceptance if applying a moved project fails", async () => {
  const error = new Error("failed to rebase project state");
  const submit = vi.fn(() => true);
  const onError = vi.fn();
  const accepted = submitAfterProjectSync({
    cwd: "/old-path",
    sync: Promise.resolve({ path: "/new-path", identity: "repo", moved: true }),
    applyLocationChange: vi.fn().mockRejectedValue(error),
    submit,
    onError,
  });
  await expect(accepted).resolves.toBe(false);
  expect(submit).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(error);
});

it("forwards the caught error's message as the rejection reason", async () => {
  const onRejected = vi.fn();
  const accepted = submitAfterProjectSync({
    cwd: "/repo",
    sync: Promise.resolve({ path: "/repo", identity: "repo", moved: false }),
    applyLocationChange: vi.fn(),
    submit: async () => {
      throw new Error("The worktree is being removed");
    },
    onError: vi.fn(),
    onRejected,
  });
  await expect(accepted).resolves.toBe(false);
  expect(onRejected).toHaveBeenCalledExactlyOnceWith("The worktree is being removed");
});

it("reports a missing project folder as the reason and still rethrows it", async () => {
  const onRejected = vi.fn();
  const accepted = submitAfterProjectSync({
    cwd: "/gone",
    sync: Promise.resolve(null),
    applyLocationChange: vi.fn(),
    submit: vi.fn(() => true),
    onError: vi.fn(),
    onRejected,
  });
  await expect(accepted).rejects.toThrow();
  expect(onRejected).toHaveBeenCalledOnce();
  expect(String(onRejected.mock.calls[0][0])).toContain("/gone");
});

it("does not report a reason when the second pass rejects on its own", async () => {
  const onRejected = vi.fn();
  const accepted = submitAfterProjectSync({
    cwd: "/repo",
    sync: Promise.resolve({ path: "/repo", identity: "repo", moved: false }),
    applyLocationChange: vi.fn(),
    submit: () => false,
    onError: vi.fn(),
    onRejected,
  });
  await expect(accepted).resolves.toBe(false);
  expect(onRejected).not.toHaveBeenCalled();
});
