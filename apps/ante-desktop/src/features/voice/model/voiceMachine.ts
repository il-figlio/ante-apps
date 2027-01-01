// The dictation state machine (VOICE_SPEC 2.1), pure. Effects are data; nothing here sends a message.
// There is deliberately no "submit" effect: dictated text only ever goes into the field.

export type VoiceState = "unavailable" | "permission-needed" | "idle" | "preparing" | "listening" | "processing" | "error";

export type VoicePermission = "granted" | "denied" | "undetermined";

export type VoiceStatus = {
  available: boolean;
  permission: VoicePermission;
  modelReady: boolean;
  inputDevice: boolean;
  reason?: string | null;
};

export type VoiceModel = {
  state: VoiceState;
  /** Why the button is unavailable or failed, as a Rust error code. */
  reason: string | null;
  /** A quiet, non-error line, e.g. "No speech heard". */
  notice: string | null;
  /** Set when a cancel arrived while the engine was still starting. */
  abortPending: boolean;
};

export type VoiceEvent =
  | { type: "status"; status: VoiceStatus }
  | { type: "press" }
  /** The answer to `recheckPermission`: the helper's microphone state, asked for at the press. */
  | { type: "permissionRechecked"; status: VoiceStatus }
  | { type: "started" }
  | { type: "startFailed"; code: string }
  | { type: "cancel" }
  | { type: "result"; text: string; cancelled: boolean }
  | { type: "fail"; code: string }
  | { type: "clearError" };

/** What the hook must do. `insert` carries the text to put in the field; no effect submits anything. */
export type VoiceEffect =
  | { type: "start" }
  | { type: "finish" }
  | { type: "cancel" }
  | { type: "recheckPermission" }
  | { type: "insert"; text: string }
  | { type: "openMicrophoneSettings" };

export const initialVoice: VoiceModel = { state: "unavailable", reason: null, notice: null, abortPending: false };

export const NO_SPEECH = "No speech heard";

const BUSY: VoiceState[] = ["preparing", "listening", "processing"];
export const isBusy = (state: VoiceState) => BUSY.includes(state);

export type Step = { model: VoiceModel; effect?: VoiceEffect };

const to = (m: VoiceModel, state: VoiceState, extra: Partial<VoiceModel> = {}): VoiceModel => ({ ...m, state, notice: null, ...extra });

export function statusToModel(model: VoiceModel, status: VoiceStatus): VoiceModel {
  if (isBusy(model.state) || model.state === "error") return model;
  if (!status.available) return to(model, "unavailable", { reason: status.reason ?? "unavailable" });
  if (status.permission === "denied") return to(model, "permission-needed", { reason: "permission-denied" });
  return to(model, "idle", { reason: null });
}

export function voiceStep(model: VoiceModel, event: VoiceEvent): Step {
  switch (event.type) {
    case "status":
      return { model: statusToModel(model, event.status) };
    case "press":
      switch (model.state) {
        case "idle":
          return { model: to(model, "preparing", { reason: null, abortPending: false }), effect: { type: "start" } };
        case "permission-needed":
          // The owner may have turned the microphone on since the denial: ask before sending them to Settings.
          // This is pending work too: blur, hide, unmount or another press must be able to cancel it.
          return { model: to(model, "preparing", { abortPending: false }), effect: { type: "recheckPermission" } };
        case "preparing":
          return { model: { ...model, abortPending: true } };
        case "listening":
          return { model: to(model, "processing"), effect: { type: "finish" } };
        case "error":
          return { model: to(model, "idle", { reason: null }) };
        default:
          return { model };
      }
    case "permissionRechecked":
      if (model.state !== "preparing") return { model };
      if (model.abortPending) return { model: to(model, "idle", { reason: null, abortPending: false }) };
      if (!event.status.available) return { model: to(model, "unavailable", { reason: event.status.reason ?? "unavailable" }) };
      if (event.status.permission === "denied") return { model: to(model, "permission-needed", { reason: "permission-denied" }), effect: { type: "openMicrophoneSettings" } };
      return { model: to(model, "preparing", { reason: null, abortPending: false }), effect: { type: "start" } };
    case "started":
      if (model.state !== "preparing") return { model, effect: { type: "cancel" } };
      if (model.abortPending) return { model: to(model, "idle", { abortPending: false }), effect: { type: "cancel" } };
      return { model: to(model, "listening") };
    case "startFailed":
      if (model.state !== "preparing") return { model };
      return event.code === "permission-denied"
        ? { model: to(model, "permission-needed", { reason: "permission-denied", abortPending: false }) }
        : { model: to(model, "error", { reason: event.code, abortPending: false }) };
    case "cancel":
      if (model.state === "preparing") return { model: { ...model, abortPending: true }, effect: { type: "cancel" } };
      if (model.state === "listening" || model.state === "processing") return { model: to(model, "idle"), effect: { type: "cancel" } };
      return { model };
    case "result":
      // A result that arrives after a cancel (state is no longer processing) is discarded.
      if (model.state !== "processing") return { model };
      if (event.cancelled) return { model: to(model, "idle") };
      return event.text.trim()
        ? { model: to(model, "idle"), effect: { type: "insert", text: event.text } }
        : { model: to(model, "idle", { notice: NO_SPEECH }) };
    case "fail":
      if (!isBusy(model.state)) return { model };
      return { model: to(model, "error", { reason: event.code, abortPending: false }), effect: { type: "cancel" } };
    case "clearError":
      if (model.state === "error") return { model: to(model, "idle", { reason: null }) };
      return model.state === "idle" && model.notice ? { model: { ...model, notice: null } } : { model };
  }
}

/** Human text for an error or unavailable reason (Rust codes). */
export function voiceReasonText(reason: string | null): string {
  switch (reason) {
    case "permission-denied":
      return "Microphone access is off for Ante. Turn it on in System Settings > Privacy & Security > Microphone.";
    case "model-missing":
    case "model-invalid":
    case "model-load":
      return "The speech model is missing or failed its check. Reinstall Ante Desktop.";
    case "no-microphone":
      return "No microphone is available.";
    case "too-short":
      return NO_SPEECH;
    case "busy":
      return "Another dictation is already running.";
    case "capture-failed":
    case "microphone-start":
      return "The microphone stopped working.";
    case "dictionary-invalid":
      return "The private dictionary is invalid. Fix it in Settings > Voice.";
    case "os-unsupported":
      return "Dictation needs macOS 12 or later.";
    case "engine-not-built":
    case "not-built":
      return "Dictation is not available in this build.";
    case null:
      return "";
    default:
      return "Dictation failed.";
  }
}

/** Accessible name per VOICE_SPEC 2.2. */
export function voiceLabel(model: VoiceModel): string {
  switch (model.state) {
    case "unavailable":
      return `Dictation unavailable${model.reason ? `: ${voiceReasonText(model.reason)}` : ""}`;
    case "permission-needed":
      return "Dictate (microphone access needed)";
    case "idle":
      return "Dictate";
    case "preparing":
      return "Starting dictation";
    case "listening":
      return "Finish dictation";
    case "processing":
      return "Transcribing";
    case "error":
      return `Dictation failed: ${voiceReasonText(model.reason)}`;
  }
}

/** Recording button sprite state for @ante/identity's recordButtonRects. */
export function spriteState(state: VoiceState): "idle" | "listening" | "processing" | "error" | "permission" {
  switch (state) {
    case "permission-needed":
      return "permission";
    case "listening":
      return "listening";
    case "preparing":
    case "processing":
      return "processing";
    case "error":
      return "error";
    default:
      return "idle";
  }
}
