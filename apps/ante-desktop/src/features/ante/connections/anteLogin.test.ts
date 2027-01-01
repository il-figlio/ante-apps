import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAnteAuth, type AnteChildIo } from "./anteLogin";

function fakeIo() {
  let onLine!: (l: string) => void;
  let onExit!: (c: number | null) => void;
  const io = {
    spawn: vi.fn(async () => {}),
    watch: vi.fn((_id, line, exit) => {
      onLine = line;
      onExit = exit;
    }),
    unwatch: vi.fn(),
    write: vi.fn(async () => {}),
    kill: vi.fn(async () => {}),
  } satisfies AnteChildIo;
  return { io, line: (l: string) => onLine(l), exit: (c: number | null) => onExit(c) };
}

describe("runAnteAuth", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("succeeds on exit 0", async () => {
    const f = fakeIo();
    const run = runAnteAuth({ io: f.io, command: "/bin/ante", args: ["auth", "login", "openai"], cwd: "/" });
    await vi.advanceTimersByTimeAsync(0);
    expect(run.state().phase).toBe("running");
    expect(f.io.spawn).toHaveBeenCalledWith(expect.any(String), "/bin/ante", ["auth", "login", "openai"], "/");
    f.line("Opening browser");
    f.exit(0);
    expect((await run.done).phase).toBe("succeeded");
    expect(f.io.unwatch).toHaveBeenCalled();
  });

  it("fails on nonzero exit", async () => {
    const f = fakeIo();
    const run = runAnteAuth({ io: f.io, command: "a", args: [], cwd: "/" });
    f.exit(2);
    const s = await run.done;
    expect(s.phase).toBe("failed");
    expect(s.error).toMatch(/code 2/);
  });

  it("switches to paste, writes the trimmed value, then resumes", async () => {
    const f = fakeIo();
    const run = runAnteAuth({ io: f.io, command: "a", args: [], cwd: "/" });
    await vi.advanceTimersByTimeAsync(0);
    f.line("Paste the code from your browser:");
    expect(run.state().phase).toBe("paste");
    await run.submitPaste("  abc123 \n");
    expect(f.io.write).toHaveBeenCalledWith(expect.any(String), "abc123\n");
    expect(run.state().phase).toBe("running");
    f.exit(0);
    expect((await run.done).phase).toBe("succeeded");
  });

  it("keeps only a 2KB output tail", async () => {
    const f = fakeIo();
    const run = runAnteAuth({ io: f.io, command: "a", args: [], cwd: "/" });
    for (let i = 0; i < 100; i++) f.line("x".repeat(100));
    expect(run.state().tail.length).toBe(2048);
    f.exit(0);
    await run.done;
  });

  it("cancel kills the child", async () => {
    const f = fakeIo();
    const run = runAnteAuth({ io: f.io, command: "a", args: [], cwd: "/" });
    await run.cancel();
    expect(f.io.kill).toHaveBeenCalled();
    expect((await run.done).phase).toBe("cancelled");
  });

  it("times out after 300s", async () => {
    const f = fakeIo();
    const run = runAnteAuth({ io: f.io, command: "a", args: [], cwd: "/" });
    await vi.advanceTimersByTimeAsync(300_000);
    const s = await run.done;
    expect(s.phase).toBe("failed");
    expect(f.io.kill).toHaveBeenCalled();
  });

  it("fails when spawn rejects", async () => {
    const f = fakeIo();
    f.io.spawn.mockRejectedValueOnce(new Error("no binary"));
    const run = runAnteAuth({ io: f.io, command: "a", args: [], cwd: "/" });
    expect((await run.done).error).toBe("no binary");
  });

  it("writes the stdin line once after spawn and never into the shown output", async () => {
    const f = fakeIo();
    const run = runAnteAuth({ io: f.io, command: "a", args: ["auth", "add", "openrouter"], cwd: "/", stdin: "sk-or-secret" });
    expect(f.io.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.io.write).toHaveBeenCalledTimes(1);
    expect(f.io.write).toHaveBeenCalledWith(expect.any(String), "sk-or-secret\n");
    f.line("Stored secret:openrouter.");
    f.exit(0);
    const done = await run.done;
    expect(done.phase).toBe("succeeded");
    expect(done.tail).not.toContain("sk-or-secret");
  });

  it("fails the run when the key cannot be written", async () => {
    const f = fakeIo();
    f.io.write.mockRejectedValueOnce(new Error("Harness process is not running"));
    const run = runAnteAuth({ io: f.io, command: "a", args: [], cwd: "/", stdin: "k" });
    expect((await run.done).error).toBe("Harness process is not running");
  });
});
