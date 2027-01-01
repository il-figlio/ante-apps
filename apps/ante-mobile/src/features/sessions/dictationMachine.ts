/**
 * The phone's dictation state machine: pure, no I/O. The bar feeds it events
 * and acts on the terminal phase it reaches. Its only output is the words
 * heard; nothing here knows about sending (CLICKTHROUGH 3.6).
 */

export type DictationPhase =
  | "requesting" // asking for the microphone
  | "preparing" // speech assets, audio session, recorder
  | "listening"
  | "processing" // transcribing
  | "finished" // words (or none) delivered
  | "cancelled"
  | "denied" // microphone refused
  | "failed"
  | "fallback"; // native engine unavailable: use the keyboard's dictation key

export type DictationState = {
  phase: DictationPhase;
  /** Words heard, set only on `finished`; null when nothing was said. */
  words: string | null;
  reason?: string;
  /** On `denied`: whether iOS will still show its prompt. */
  canAskAgain?: boolean;
};

export type DictationEvent =
  | { type: "permission"; granted: boolean; canAskAgain: boolean }
  | { type: "ready" }
  | { type: "recording" }
  | { type: "finish" } // the check, or the time limit
  | { type: "cancel" } // the person's Cancel
  | { type: "background" } // the app left the foreground
  | { type: "leave" } // the bar went: its screen closed
  | { type: "interrupted"; reason: string } // media services reset, recorder error
  | { type: "transcribed"; words: string }
  | { type: "failed"; reason: string }
  | { type: "unavailable"; reason: string };

export const initialDictation: DictationState = { phase: "requesting", words: null };

const TERMINAL: readonly DictationPhase[] = [
  "finished",
  "cancelled",
  "denied",
  "failed",
  "fallback",
];
export const isTerminal = (phase: DictationPhase) => TERMINAL.includes(phase);

const to = (phase: DictationPhase, extra: Partial<DictationState> = {}): DictationState => ({
  phase,
  words: null,
  ...extra,
});

export function reduceDictation(state: DictationState, event: DictationEvent): DictationState {
  if (isTerminal(state.phase)) return state;
  switch (event.type) {
    case "permission":
      if (state.phase !== "requesting") return state;
      return event.granted
        ? to("preparing")
        : to("denied", { canAskAgain: event.canAskAgain });
    case "ready":
      return state;
    case "recording":
      return state.phase === "preparing" ? to("listening") : state;
    case "finish":
      return state.phase === "listening" ? to("processing") : state;
    case "transcribed": {
      if (state.phase !== "processing") return state;
      const words = event.words.trim();
      return to("finished", { words: words || null });
    }
    case "cancel":
      return to("cancelled");
    case "background":
    case "leave":
      // A finished take is transcribed whatever happens to the screen; only Cancel drops it.
      return state.phase === "processing" ? state : to("cancelled");
    case "interrupted":
      // An interruption mid-recording ends it; there is no audio to keep.
      return to("failed", { reason: event.reason });
    case "failed":
      return to("failed", { reason: event.reason });
    case "unavailable":
      // Only before listening: after that the engine demonstrably works.
      return state.phase === "requesting" || state.phase === "preparing"
        ? to("fallback", { reason: event.reason })
        : to("failed", { reason: event.reason });
  }
}

/** The record button's sprite state for a phase (`preparing` shares processing's dots). */
export function buttonState(
  phase: DictationPhase,
): "idle" | "listening" | "processing" | "error" | "permission" {
  switch (phase) {
    case "listening":
      return "listening";
    case "requesting":
    case "preparing":
    case "processing":
      return "processing";
    case "failed":
      return "error";
    case "denied":
      return "permission";
    default:
      return "idle";
  }
}
