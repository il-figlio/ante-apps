import { describe, expect, it } from "vitest";

import {
  HOST_COPY,
  createWatchStream,
  executionLine,
  hostTransition,
} from "@/features/connection/hostIdentity";

describe("hostTransition", () => {
  it("tells a restart from a reconnect", () => {
    expect(hostTransition("a", "b", false)).toBe("restarted");
    expect(hostTransition("a", "b", true)).toBe("restarted");
    expect(hostTransition("a", "a", true)).toBe("reconnected");
    expect(hostTransition("a", "a", false)).toBeNull();
    // An older desktop sends no boot ID: only contact loss is known.
    expect(hostTransition(undefined, undefined, true)).toBe("reconnected");
  });

  it("never says a restart kept the work going", () => {
    expect(HOST_COPY.restarted).toMatch(/may have stopped/);
    expect(HOST_COPY.reconnected).not.toMatch(/restart/i);
    // The same boot ID says nothing about the window or the runtime: never claim the turn went on.
    expect(HOST_COPY.reconnected).toMatch(/^Reconnected/);
    expect(Object.values(HOST_COPY).join(" ")).not.toMatch(/desktop|Mac/i);
    expect(HOST_COPY.reconnected).not.toMatch(/not interrupted|nothing .*interrupted|continued/i);
    expect(HOST_COPY.reconnected).toMatch(/status/);
  });
});

describe("executionLine", () => {
  it("does not imply a desktop window is missing on a headless Box", () => {
    for (const name of ["Ante Box", "Ante-box"]) {
      expect(executionLine({ host: { name, owner: "hidden" } })).toBe("On Ante Box");
    }
  });
  it("names the host, account and model", () => {
    expect(
      executionLine({ host: { name: "Studio", owner: "window" }, accountLabel: "Work", modelName: "Opus 4.1" }),
    ).toBe("On Studio · Work · Opus 4.1");
  });
  it("says when no window is open and falls back to the paired name", () => {
    expect(executionLine({ host: { owner: "hidden" }, pairedName: "Laptop" })).toBe(
      "On Laptop (no window open)",
    );
    expect(executionLine({})).toBe("");
  });
});

describe("createWatchStream", () => {
  const frame = (seq: number, bootId = "boot-1") => ({ host: { bootId, seq } });

  it("accepts frames in order and unstamped frames from an older desktop", () => {
    const stream = createWatchStream();
    expect(stream.accept([frame(1), frame(2)])).toBe(true);
    expect(stream.accept([{}])).toBe(true);
    expect(stream.accept([frame(3)])).toBe(true);
    expect(stream.seq).toBe(3);
  });

  it("asks for a new snapshot on a gap", () => {
    const stream = createWatchStream();
    expect(stream.accept([frame(1)])).toBe(true);
    expect(stream.accept([frame(3)])).toBe(false);
  });

  it("asks for a new snapshot when the desktop process changed", () => {
    const stream = createWatchStream();
    expect(stream.accept([frame(1)])).toBe(true);
    expect(stream.accept([frame(2, "boot-2")])).toBe(false);
  });

  it("a stream that does not start at the snapshot is not whole", () => {
    expect(createWatchStream().accept([frame(2)])).toBe(false);
  });
});
