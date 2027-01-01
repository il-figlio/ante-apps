import { describe, expect, it } from "vitest";
import { GIT_STILL_RUNNING, pollGitAction } from "@/features/connection/gitPoll";

describe("git action polling (RC-F1)", () => {
  it("waits between asks and returns the first finished answer", async () => {
    let t = 0;
    const slept: number[] = [];
    const answers = [{ pending: true }, { pending: true }, { pending: false, message: "done" }];
    const result = await pollGitAction(async () => answers.shift()!, { delayMs: 50, limitMs: 1000, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
    expect(result).toEqual({ pending: false, message: "done" });
    expect(slept).toEqual([50, 50]);
  });
  it("stops after the limit with a truthful error, never spinning", async () => {
    let t = 0;
    let asks = 0;
    await expect(pollGitAction(async () => (asks++, { pending: true }), { delayMs: 100, limitMs: 1000, now: () => t, sleep: async (ms) => { t += ms; } })).rejects.toThrow(GIT_STILL_RUNNING);
    expect(asks).toBe(11); // at t = 0, 100, ..., 1000
  });
});
