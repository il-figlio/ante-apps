// Dictation for one composer field: the state machine of VOICE_SPEC 2.1 over the Tauri commands.
// It inserts text into the field and returns focus to it. It never sends: it is given a field, never a submit.
import { useVoiceBuilt } from "../model/voiceBuilt";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { usePrefersReducedMotion } from "../../../shared/hooks/usePrefersReducedMotion";
import { insertDictation } from "../model/insert";
import { Gesture, matchesShortcut } from "../model/shortcut";
import { subscribeVoiceSettings, voiceSettingsSnapshot } from "../model/voiceSettings";
import { errorCode, voiceApi, type VoiceApi } from "../model/voiceApi";
import { initialVoice, isBusy, voiceStep, type VoiceEffect, type VoiceEvent, type VoiceModel } from "../model/voiceMachine";

export const MAX_LEVELS = 96;
/** Reduce Motion updates the five-bar meter at most twice a second. */
export const REDUCED_METER_MS = 500;
export const ERROR_MS = 2000;

export type Dictation = {
  model: VoiceModel;
  /** False when voice is compiled out or turned off in Settings: render nothing. */
  visible: boolean;
  levels: number[];
  /** The latest level, throttled for Reduce Motion. */
  meter: number;
  elapsedMs: number;
  reducedMotion: boolean;
  shortcut: string;
  /** Click, tap or keyboard activation: toggle. */
  toggle: () => void;
  /** Pointer or key went down / up: a hold longer than 300 ms is push-to-talk. */
  gestureDown: () => void;
  gestureUp: () => void;
  cancel: () => void;
};

type Options = {
  /** The field the words go into. */
  fieldRef: RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  api?: VoiceApi;
  /** Lets the host block its Send control while a take is running. */
  onActiveChange?: (active: boolean) => void;
  now?: () => number;
};

export function useDictation({ fieldRef, api = voiceApi, onActiveChange, now = () => performance.now() }: Options): Dictation {
  const built = useVoiceBuilt();
  const settings = useSyncExternalStore(subscribeVoiceSettings, voiceSettingsSnapshot, voiceSettingsSnapshot);
  const reducedMotion = usePrefersReducedMotion();
  const [model, setModel] = useState<VoiceModel>(initialVoice);
  const modelRef = useRef(model);
  const [levels, setLevels] = useState<number[]>([]);
  const [meter, setMeter] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const gesture = useRef(new Gesture());
  const lastMeter = useRef(0);
  const lastSeconds = useRef(0);
  const reducedRef = useRef(reducedMotion);
  reducedRef.current = reducedMotion;
  const historyRef = useRef(settings.history);
  historyRef.current = settings.history;
  // Rust holds the history switch and refuses appends while it is off; mirror the owner's choice. Only the
  // main window may set it, so another window's attempt is refused and ignored.
  useEffect(() => {
    void api.setHistory?.(settings.history).catch(() => {});
  }, [api, settings.history]);
  const [, bump] = useReducer((n: number) => n + 1, 0);

  const effects = useRef<(effect: VoiceEffect) => void>(() => {});

  const dispatch = useCallback((event: VoiceEvent) => {
    const step = voiceStep(modelRef.current, event);
    modelRef.current = step.model;
    setModel(step.model);
    if (step.effect) effects.current(step.effect);
    bump();
  }, []);

  effects.current = (effect) => {
    switch (effect.type) {
      case "start":
        setLevels([]);
        setMeter(0);
        setElapsedMs(0);
        lastMeter.current = 0;
        api
          .start((event) => {
            if (event.kind === "level") {
              setElapsedMs(event.elapsedMs);
              setLevels((prev) => [...prev, event.level].slice(-MAX_LEVELS));
              const t = now();
              if (!reducedRef.current || t - lastMeter.current >= REDUCED_METER_MS) {
                lastMeter.current = t;
                setMeter(event.level);
              }
            } else if (event.kind === "limit") dispatch({ type: "press" });
            else dispatch({ type: "fail", code: event.code });
          })
          .then(() => dispatch({ type: "started" }))
          .catch((e) => dispatch({ type: "startFailed", code: errorCode(e) }));
        break;
      case "finish":
        api
          .finish()
          .then((r) => {
            lastSeconds.current = r.seconds;
            dispatch({ type: "result", text: r.text, cancelled: r.cancelled });
          })
          .catch((e) => dispatch({ type: "fail", code: errorCode(e) }));
        break;
      case "cancel":
        void api.cancel().catch(() => {});
        break;
      case "insert": {
        // Words go in at the caret (or over the selection) and focus returns to the field. Nothing is sent.
        const field = fieldRef.current;
        const inserted = field ? insertDictation(field, effect.text) : "";
        if (inserted && historyRef.current) void api.historyAppend(inserted.trim(), lastSeconds.current).catch(() => {});
        break;
      }
      case "recheckPermission":
        api
          .status()
          .then((status) => dispatch({ type: "permissionRechecked", status }))
          .catch(() => dispatch({ type: "permissionRechecked", status: { available: true, permission: "denied", modelReady: true, inputDevice: true, reason: null } }));
        break;
      case "openMicrophoneSettings":
        void api.openMicrophoneSettings().catch(() => {});
        break;
    }
  };

  // Status on mount and whenever settings change.
  useEffect(() => {
    if (!settings.enabled) {
      // Turning dictation off mid-take ends the take: the composer must not be left "listening" with no button.
      if (isBusy(modelRef.current.state)) dispatch({ type: "cancel" });
      void api.release?.().catch(() => {});
      dispatch({ type: "status", status: { available: false, permission: "undetermined", modelReady: false, inputDevice: false, reason: "disabled" } });
      return;
    }
    let live = true;
    api
      .status()
      .then((status) => live && dispatch({ type: "status", status }))
      .catch(() => live && dispatch({ type: "status", status: { available: false, permission: "undetermined", modelReady: false, inputDevice: false, reason: "not-built" } }));
    return () => {
      live = false;
    };
  }, [api, dispatch, settings.enabled]);

  // The error clears itself after 2 seconds.
  useEffect(() => {
    if (model.state !== "error") return;
    const t = setTimeout(() => dispatch({ type: "clearError" }), ERROR_MS);
    return () => clearTimeout(t);
  }, [model.state, dispatch]);

  // So does the quiet "No speech heard" line.
  useEffect(() => {
    if (!model.notice) return;
    const t = setTimeout(() => dispatch({ type: "clearError" }), ERROR_MS);
    return () => clearTimeout(t);
  }, [model.notice, dispatch]);

  const active = isBusy(model.state);
  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  // Leaving the window, hiding it, or unmounting the composer cancels the take and inserts nothing.
  useEffect(() => {
    const cancelIfBusy = () => {
      if (isBusy(modelRef.current.state)) dispatch({ type: "cancel" });
    };
    const onVisibility = () => document.visibilityState === "hidden" && cancelIfBusy();
    window.addEventListener("blur", cancelIfBusy);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", cancelIfBusy);
      document.removeEventListener("visibilitychange", onVisibility);
      cancelIfBusy();
    };
  }, [dispatch]);

  const toggle = useCallback(() => dispatch({ type: "press" }), [dispatch]);
  const cancel = useCallback(() => dispatch({ type: "cancel" }), [dispatch]);
  const gestureDown = useCallback(() => {
    if (gesture.current.down(now(), modelRef.current.state === "listening")) dispatch({ type: "press" });
  }, [dispatch, now]);
  const gestureUp = useCallback(() => {
    if (gesture.current.up(now()) === "finish") dispatch({ type: "press" });
  }, [dispatch, now]);

  // Keys, in the focused composer only: the shortcut, Escape to cancel, Enter to finish (never to send).
  useEffect(() => {
    if (!settings.enabled) return;
    const focused = () => !!fieldRef.current && document.activeElement === fieldRef.current;
    const onDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const state = modelRef.current.state;
      if (isBusy(state) && (focused() || state !== "preparing")) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          dispatch({ type: "cancel" });
          return;
        }
        if (e.key === "Enter" && !e.shiftKey && focused()) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (state === "listening") dispatch({ type: "press" });
          return;
        }
      }
      if (!focused() || state === "unavailable" || !matchesShortcut(e, settings.shortcut)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      gestureDown();
    };
    const onUp = (e: KeyboardEvent) => {
      if (!gesture.current.isDown) return;
      const s = settings.shortcut;
      const releasedKey = matchesShortcut(e, s) || s.endsWith(`+${e.code}`) || /^(Alt|Control|Shift|Meta)/.test(e.code);
      if (!releasedKey) return;
      e.preventDefault();
      gestureUp();
    };
    document.addEventListener("keydown", onDown, true);
    document.addEventListener("keyup", onUp, true);
    return () => {
      document.removeEventListener("keydown", onDown, true);
      document.removeEventListener("keyup", onUp, true);
    };
  }, [dispatch, fieldRef, gestureDown, gestureUp, settings.enabled, settings.shortcut]);

  // Not even for the moment before the first answer in a build without dictation.
  const visible = settings.enabled && !(model.state === "unavailable" && model.reason === null && !built) && !(model.state === "unavailable" && (model.reason === "not-built" || model.reason === "disabled" || model.reason === "engine-not-built" || model.reason === "os-unsupported"));
  return useMemo(
    () => ({ model, visible, levels, meter, elapsedMs, reducedMotion, shortcut: settings.shortcut, toggle, gestureDown, gestureUp, cancel }),
    [model, visible, levels, meter, elapsedMs, reducedMotion, settings.shortcut, toggle, gestureDown, gestureUp, cancel],
  );
}
