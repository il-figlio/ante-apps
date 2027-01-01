import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-audio", () => ({ getRecordingPermissionsAsync: vi.fn() }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock("react", async (orig) => orig());

import { cleanDictation, insertDictation } from "@/features/sessions/dictation";
import {
  buttonState,
  initialDictation,
  isTerminal,
  reduceDictation,
  type DictationEvent,
  type DictationState,
} from "@/features/sessions/dictationMachine";
import { micAccessFrom } from "@/features/sessions/dictationPermission";

const run = (events: DictationEvent[], from: DictationState = initialDictation) =>
  events.reduce(reduceDictation, from);
const granted: DictationEvent = { type: "permission", granted: true, canAskAgain: true };

describe("state machine", () => {
  it("goes requesting, preparing, listening, processing, finished with the words", () => {
    let s = initialDictation;
    const seen = [s.phase];
    for (const e of [granted, { type: "recording" }, { type: "finish" }, { type: "transcribed", words: " hello there " }] as DictationEvent[]) {
      s = reduceDictation(s, e);
      seen.push(s.phase);
    }
    expect(seen).toEqual(["requesting", "preparing", "listening", "processing", "finished"]);
    expect(s.words).toBe("hello there");
  });

  it("treats no speech as finished with null, not an error", () => {
    const s = run([granted, { type: "recording" }, { type: "finish" }, { type: "transcribed", words: "  " }]);
    expect(s).toMatchObject({ phase: "finished", words: null });
  });

  it("ignores events out of order", () => {
    expect(run([{ type: "finish" }]).phase).toBe("requesting");
    expect(run([granted, { type: "finish" }]).phase).toBe("preparing");
    expect(run([{ type: "recording" }]).phase).toBe("requesting");
    expect(run([{ type: "transcribed", words: "x" }]).phase).toBe("requesting");
  });

  it("is terminal: nothing moves a finished, cancelled or failed take", () => {
    for (const end of [
      [granted, { type: "cancel" }],
      [{ type: "failed", reason: "x" }],
    ] as DictationEvent[][]) {
      const done = run(end);
      expect(isTerminal(done.phase)).toBe(true);
      expect(run([granted, { type: "recording" }, { type: "transcribed", words: "late" }], done)).toBe(done);
    }
  });

  it("cancels from any live phase on Cancel, and before Finish on backgrounding or leaving, with no words", () => {
    const live = [[], [granted], [granted, { type: "recording" }], [granted, { type: "recording" }, { type: "finish" }]] as DictationEvent[][];
    for (const path of live) expect(run([...path, { type: "cancel" }])).toMatchObject({ phase: "cancelled", words: null });
    for (const path of live.slice(0, 3))
      for (const type of ["background", "leave"] as const) {
        expect(run([...path, { type } as DictationEvent])).toMatchObject({ phase: "cancelled", words: null });
      }
  });

  it("still transcribes a finished take when the app goes to the background or the bar goes", () => {
    for (const type of ["background", "leave"] as const)
      expect(run([granted, { type: "recording" }, { type: "finish" }, { type }, { type: "transcribed", words: "remember this" }]))
        .toMatchObject({ phase: "finished", words: "remember this" });
  });

  it("an interruption while listening fails the take and keeps no words", () => {
    expect(run([granted, { type: "recording" }, { type: "interrupted", reason: "call" }])).toMatchObject({
      phase: "failed",
      reason: "call",
      words: null,
    });
  });

  it("falls back to the keyboard only before listening starts", () => {
    expect(run([{ type: "unavailable", reason: "old iOS" }]).phase).toBe("fallback");
    expect(run([granted, { type: "unavailable", reason: "assets" }]).phase).toBe("fallback");
    expect(run([granted, { type: "recording" }, { type: "unavailable", reason: "x" }]).phase).toBe("failed");
  });

  it("maps phases to record button states", () => {
    expect(buttonState("listening")).toBe("listening");
    expect(buttonState("processing")).toBe("processing");
    expect(buttonState("failed")).toBe("error");
    expect(buttonState("denied")).toBe("permission");
    expect(buttonState("cancelled")).toBe("idle");
  });
});

describe("permission states", () => {
  it("denied stays denied and reports whether iOS will ask again", () => {
    expect(run([{ type: "permission", granted: false, canAskAgain: true }])).toMatchObject({ phase: "denied", canAskAgain: true });
    expect(run([{ type: "permission", granted: false, canAskAgain: false }])).toMatchObject({ phase: "denied", canAskAgain: false });
    // Never reaches preparing or listening after a refusal.
    const denied = run([{ type: "permission", granted: false, canAskAgain: false }]);
    expect(run([granted, { type: "recording" }], denied).phase).toBe("denied");
  });

  it("reads expo-audio's status as granted, undetermined or denied", () => {
    expect(micAccessFrom({ granted: true, canAskAgain: true })).toBe("granted");
    expect(micAccessFrom({ granted: false, canAskAgain: true })).toBe("undetermined");
    expect(micAccessFrom({ granted: false, canAskAgain: false })).toBe("denied");
  });
});

describe("plain text and insertion", () => {
  it("strips control characters and newlines, and does not turn words into commands", () => {
    expect(cleanDictation("hi\nthere\u0000   send")).toBe("hi there send");
  });
  it("inserts at the cursor and returns text, never submitting", () => {
    expect(insertDictation("ab", "x", { start: 1, end: 1 })).toEqual({ text: "a x b", cursor: 4 });
  });
  // Unsure entry: words finished after the draft changed elsewhere replaced part of the newer text.
  it("puts late words after text written meanwhile, replacing none of it", () => {
    expect(insertDictation("Hello there", "x", { start: 0, end: 3 }, "   ")).toEqual({ text: "Hello there x", cursor: 13 });
    expect(insertDictation("   ", "x", { start: 0, end: 3 }, "   ")).toEqual({ text: "x", cursor: 1 });
  });
});

describe("never sends automatically (CLICKTHROUGH 3.6)", () => {
  const read = (f: string) => readFileSync(`${process.cwd()}/src/features/sessions/${f}`, "utf8");
  const voice = ["dictation.ts", "dictationMachine.ts", "dictationPermission.ts", "DictationBar.tsx", "PixelVoice.tsx"];

  it("the voice modules never mention a submit path", () => {
    for (const f of voice) expect(read(f), f).not.toMatch(/onSend|\bsend\(\s*\)|submit|conversation\.send|sendMessage/i);
  });

  it("the bar hands words back only through onClose, with no send prop", () => {
    expect(read("DictationBar.tsx")).toMatch(/onClose: \(words: string \| null/);
  });

  it("the composer's dictation end handler only edits the draft", () => {
    const src = read("Composer.tsx");
    const body = src.slice(src.indexOf("const endDictation"), src.indexOf("const attach"));
    expect(body).toContain("setText");
    expect(body).not.toMatch(/send\(|onSend/);
    // Send is only reachable from the Send button and the keyboard path that existed before.
    expect(src.match(/void send\(\)/g)?.length).toBe(1);
  });
});
