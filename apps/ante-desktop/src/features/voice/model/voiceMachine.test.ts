import { describe, expect, it } from "vitest";
import {
  NO_SPEECH,
  initialVoice,
  isBusy,
  spriteState,
  voiceLabel,
  voiceReasonText,
  voiceStep,
  type VoiceEvent,
  type VoiceModel,
  type VoiceStatus,
} from "./voiceMachine";

const ready: VoiceStatus = { available: true, permission: "granted", modelReady: true, inputDevice: true };
const run = (events: VoiceEvent[], from: VoiceModel = initialVoice) => {
  let model = from;
  const effects: string[] = [];
  for (const e of events) {
    const step = voiceStep(model, e);
    model = step.model;
    if (step.effect) effects.push(step.effect.type);
  }
  return { model, effects };
};
const idle = () => run([{ type: "status", status: ready }]).model;
const listening = () => run([{ type: "press" }, { type: "started" }], idle()).model;

describe("dictation state machine", () => {
  it("starts unavailable and becomes idle once the engine reports ready", () => {
    expect(initialVoice.state).toBe("unavailable");
    expect(idle().state).toBe("idle");
  });
  it("is unavailable, with the reason, when the engine or model is missing", () => {
    const m = run([{ type: "status", status: { ...ready, available: false, reason: "model-missing" } }]).model;
    expect(m).toMatchObject({ state: "unavailable", reason: "model-missing" });
    expect(run([{ type: "press" }], m).effects).toEqual([]);
  });
  it("a denied microphone is permission-needed, and a press asks the helper again before it opens System Settings", () => {
    const m = run([{ type: "status", status: { ...ready, permission: "denied" } }]).model;
    expect(m.state).toBe("permission-needed");
    const r = run([{ type: "press" }], m);
    expect(r.effects).toEqual(["recheckPermission"]);
    expect(r.model.state).toBe("preparing");
    // Still denied: Settings opens, and nothing records.
    const still = run([{ type: "permissionRechecked", status: { ...ready, permission: "denied" } }], r.model);
    expect(still.effects).toEqual(["openMicrophoneSettings"]);
    expect(still.model.state).toBe("permission-needed");
  });
  it("a microphone turned on after a denial starts the take on the next press, without a restart", () => {
    const denied = run([{ type: "status", status: { ...ready, permission: "denied" } }]).model;
    const r = run([{ type: "press" }, { type: "permissionRechecked", status: { ...ready, permission: "granted" } }, { type: "started" }], denied);
    expect(r.effects).toEqual(["recheckPermission", "start"]);
    expect(r.model.state).toBe("listening");
    // An undetermined answer (a restarted helper) also goes straight to the system prompt through start.
    expect(run([{ type: "press" }, { type: "permissionRechecked", status: { ...ready, permission: "undetermined" } }], denied).effects).toEqual(["recheckPermission", "start"]);
  });
  it("a recheck that arrives when the state moved on, or the engine went away, does not start anything", () => {
    expect(run([{ type: "permissionRechecked", status: { ...ready, permission: "granted" } }], idle()).effects).toEqual([]);
    const denied = run([{ type: "status", status: { ...ready, permission: "denied" } }]).model;
    const pending = run([{ type: "press" }], denied).model;
    const gone = run([{ type: "permissionRechecked", status: { ...ready, available: false, reason: "model-missing" } }], pending);
    expect(gone.model).toMatchObject({ state: "unavailable", reason: "model-missing" });
    expect(gone.effects).toEqual([]);
  });
  it("a permission recheck is busy so blur, hide and unmount can cancel it before a late answer", () => {
    const denied = run([{ type: "status", status: { ...ready, permission: "denied" } }]).model;
    const pending = run([{ type: "press" }], denied).model;
    expect(isBusy(pending.state)).toBe(true);
    for (const permission of ["granted", "undetermined", "denied"] as const) {
      const r = run([{ type: "cancel" }, { type: "permissionRechecked", status: { ...ready, permission } }], pending);
      expect(r.model.state).toBe("idle");
      expect(r.effects).toEqual(["cancel"]);
    }
    const secondPress = run([{ type: "press" }, { type: "permissionRechecked", status: ready }], pending);
    expect(secondPress.model.state).toBe("idle");
    expect(secondPress.effects).toEqual([]);
  });
  it("idle -> preparing -> listening -> processing -> idle with the text inserted", () => {
    const r = run(
      [{ type: "press" }, { type: "started" }, { type: "press" }, { type: "result", text: "hello world", cancelled: false }],
      idle(),
    );
    expect(r.effects).toEqual(["start", "finish", "insert"]);
    expect(r.model.state).toBe("idle");
  });
  it("an empty result is a quiet notice, not an error", () => {
    const r = run([{ type: "press" }, { type: "started" }, { type: "press" }, { type: "result", text: "  ", cancelled: false }], idle());
    expect(r.model).toMatchObject({ state: "idle", notice: NO_SPEECH });
    expect(r.effects).not.toContain("insert");
    expect(run([{ type: "clearError" }], r.model).model.notice).toBeNull();
  });
  it("the first press prompts: a denial on start becomes permission-needed", () => {
    const m = run([{ type: "press" }, { type: "startFailed", code: "permission-denied" }], idle()).model;
    expect(m).toMatchObject({ state: "permission-needed", reason: "permission-denied" });
  });
  it("other start failures are errors that clear to idle", () => {
    const m = run([{ type: "press" }, { type: "startFailed", code: "no-microphone" }], idle()).model;
    expect(m).toMatchObject({ state: "error", reason: "no-microphone" });
    expect(run([{ type: "clearError" }], m).model.state).toBe("idle");
    expect(run([{ type: "press" }], m).model.state).toBe("idle");
  });
  it("cancel while listening discards and stops the microphone", () => {
    const r = run([{ type: "cancel" }], listening());
    expect(r.model.state).toBe("idle");
    expect(r.effects).toEqual(["cancel"]);
  });
  it("cancel while processing drops a result that arrives later", () => {
    const processing = run([{ type: "press" }], listening()).model;
    const cancelled = run([{ type: "cancel" }], processing);
    expect(cancelled.model.state).toBe("idle");
    const late = run([{ type: "result", text: "too late", cancelled: false }], cancelled.model);
    expect(late.effects).toEqual([]);
    expect(late.model.state).toBe("idle");
  });
  it("a cancel while preparing means the take is dropped as soon as it starts", () => {
    const r = run([{ type: "press" }, { type: "cancel" }, { type: "started" }], idle());
    expect(r.model.state).toBe("idle");
    expect(r.effects).toEqual(["start", "cancel", "cancel"]);
  });
  it("a failure while busy stops the microphone and shows the error", () => {
    const r = run([{ type: "fail", code: "capture-failed" }], listening());
    expect(r.model).toMatchObject({ state: "error", reason: "capture-failed" });
    expect(r.effects).toEqual(["cancel"]);
    expect(run([{ type: "fail", code: "x" }], idle()).model.state).toBe("idle");
  });
  it("a cancelled result inserts nothing", () => {
    const processing = run([{ type: "press" }], listening()).model;
    const r = run([{ type: "result", text: "words", cancelled: true }], processing);
    expect(r.effects).toEqual([]);
    expect(r.model.state).toBe("idle");
  });
  it("a status update never interrupts a take", () => {
    const m = listening();
    expect(voiceStep(m, { type: "status", status: { ...ready, available: false } }).model).toBe(m);
  });
  it("has no effect that sends, including permission rechecks", () => {
    const allowed = new Set(["start", "finish", "cancel", "insert", "openMicrophoneSettings", "recheckPermission"]);
    const events: VoiceEvent[] = [
      { type: "status", status: ready },
      { type: "status", status: { ...ready, permission: "denied" } },
      { type: "permissionRechecked", status: ready },
      { type: "press" },
      { type: "started" },
      { type: "startFailed", code: "x" },
      { type: "cancel" },
      { type: "result", text: "hi", cancelled: false },
      { type: "fail", code: "x" },
      { type: "clearError" },
    ];
    const seen = new Set<string>();
    const walk = (model: VoiceModel, depth: number) => {
      if (depth === 0) return;
      for (const e of events) {
        const step = voiceStep(model, e);
        if (step.effect) seen.add(step.effect.type);
        walk(step.model, depth - 1);
      }
    };
    walk(initialVoice, 5);
    for (const s of seen) expect(allowed.has(s), s).toBe(true);
    expect(seen.has("insert") && seen.has("finish") && seen.has("recheckPermission")).toBe(true);
  });
});

describe("labels and sprites", () => {
  it("uses the accessible names of the spec", () => {
    const m = (state: VoiceModel["state"], reason: string | null = null): VoiceModel => ({ ...initialVoice, state, reason });
    expect(voiceLabel(m("idle"))).toBe("Dictate");
    expect(voiceLabel(m("permission-needed"))).toBe("Dictate (microphone access needed)");
    expect(voiceLabel(m("preparing"))).toBe("Starting dictation");
    expect(voiceLabel(m("listening"))).toBe("Finish dictation");
    expect(voiceLabel(m("processing"))).toBe("Transcribing");
    expect(voiceLabel(m("error", "no-microphone"))).toContain("Dictation failed");
    expect(voiceLabel(m("unavailable", "model-missing"))).toContain("Dictation unavailable");
  });
  it("maps states to sprites and explains denial", () => {
    expect(spriteState("permission-needed")).toBe("permission");
    expect(spriteState("preparing")).toBe("processing");
    expect(spriteState("unavailable")).toBe("idle");
    expect(voiceReasonText("permission-denied")).toContain("System Settings > Privacy & Security > Microphone");
  });
});
