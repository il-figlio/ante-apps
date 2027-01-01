import {
  AudioModule,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  setIsAudioActiveAsync,
  type AudioRecorder,
  type RecordingOptions,
} from "expo-audio";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState, Linking, Pressable, Text, View } from "react-native";

import { Icon } from "@/ui/Icon";
import { themedStyles, useColors } from "@/ui/theme";

import { canDictate, formatElapsed, meterLevel, prepareDictation, transcribe } from "./dictation";
import {
  buttonState,
  initialDictation,
  isTerminal,
  reduceDictation,
  type DictationEvent,
  type DictationState,
} from "./dictationMachine";
import { PixelWaveform, RecordSprite } from "./PixelVoice";

const BUTTON = 36;
/** Long enough for a thought; the recording is transcribed when it ends. */
const LIMIT_SECONDS = 5 * 60;

const OPTIONS: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  isMeteringEnabled: true,
};

/** How the bar ended, beside the words (null unless they were heard). */
export type DictationEnd = "finished" | "cancelled" | "denied" | "failed" | "fallback";

/**
 * The composer's bottom row while dictating: cancel, the live pixel waveform
 * and its time, and the record button (a stop square while listening). Mounted
 * only while dictating. `onClose` gets the words heard, or null; it never
 * sends anything: the words only go into the field. When the native engine
 * can't run, `end` is "fallback" and the composer hands over to the
 * keyboard's dictation key. Unmounting stops and discards a recording still
 * going; a take already finished is still transcribed and its words given to
 * `onClose`, unless Cancel was tapped.
 */
export function DictationBar({
  onClose,
}: {
  onClose: (words: string | null, end: DictationEnd) => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  const machine = useRef<DictationState>(initialDictation);
  const [state, setState] = useState<DictationState>(initialDictation);
  const recorder = useRef<AudioRecorder | null>(null);
  const [seconds, setSeconds] = useState(0);
  const level = useRef(0);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  // A finished take outlives the bar: its words still reach the draft, and it
  // cleans up the recording itself.
  const finishing = useRef(false);
  const gone = useRef(false);

  const send = useCallback((event: DictationEvent) => {
    const next = reduceDictation(machine.current, event);
    if (next === machine.current) return;
    machine.current = next;
    setState(next);
    if (!isTerminal(next.phase)) return;
    switch (next.phase) {
      case "denied":
        Alert.alert(
          "Microphone access",
          "Ante needs the microphone to take dictation.",
          next.canAskAgain
            ? [{ text: "OK" }]
            : [
                { text: "Cancel", style: "cancel" },
                { text: "Open Settings", onPress: () => void Linking.openSettings() },
              ],
        );
        break;
      case "failed":
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        Alert.alert("Dictation failed", next.reason ?? "Something went wrong.");
        break;
      case "finished":
        if (next.words) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        else Alert.alert("No speech heard", "Try again a little closer to the microphone.");
        break;
    }
    close.current(next.words, next.phase as DictationEnd);
  }, []);
  const phase = state.phase;

  const finish = useCallback(async () => {
    const current = recorder.current;
    if (machine.current.phase !== "listening" || !current) return;
    finishing.current = true;
    send({ type: "finish" });
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    let uri: string | null = null;
    try {
      await current.stop().catch(() => {});
      // Lets other apps' audio, paused for the recording, play on.
      await endAudioSession();
      uri = current.uri;
      if (!uri) throw new Error("Nothing was recorded.");
      const words = await transcribe(await new File(uri).arrayBuffer());
      send({ type: "transcribed", words });
    } catch (reason) {
      send({ type: "failed", reason: reason instanceof Error ? reason.message : String(reason) });
    } finally {
      // No audio retention: the take goes as soon as it is transcribed.
      try {
        if (uri) new File(uri).delete();
      } catch {}
      finishing.current = false;
      if (gone.current) current.release();
    }
  }, [send]);

  // Asks for the microphone, readies the language's speech assets and starts.
  useEffect(() => {
    let created: AudioRecorder | null = null;
    // From the first audio call on, the session may be on and has to be turned off again.
    let audioOn = false;
    let released = false;
    const alive = () => !isTerminal(machine.current.phase);
    // Stops and discards the recording, lets the recorder go and turns the audio off, once,
    // however far starting got.
    const release = () => {
      if (released) return;
      released = true;
      const leftover = created;
      if (leftover)
        void leftover
          .stop()
          .catch(() => {})
          .then(() => {
            try {
              if (leftover.uri) new File(leftover.uri).delete();
            } catch {}
            leftover.release();
          });
      if (audioOn) void endAudioSession();
    };
    const start = async () => {
      if (!canDictate()) {
        send({ type: "unavailable", reason: "On-device dictation isn't available." });
        return;
      }
      const permission = await requestRecordingPermissionsAsync();
      if (!alive()) return;
      send({ type: "permission", granted: permission.granted, canAskAgain: permission.canAskAgain });
      if (!alive()) return;
      try {
        await prepareDictation();
      } catch (reason) {
        // The speech assets couldn't be had: the keyboard's key still works.
        send({ type: "unavailable", reason: reason instanceof Error ? reason.message : String(reason) });
        return;
      }
      if (!alive()) return;
      audioOn = true;
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        interruptionMode: "doNotMix",
      });
      if (!alive()) return release();
      await setIsAudioActiveAsync(true);
      if (!alive()) return release();
      // Made here rather than with useAudioRecorder, so it is only made when
      // dictation starts, and is stopped before it is released on unmount.
      // eslint-disable-next-line import/namespace -- a native class the rule can't see
      created = new AudioModule.AudioRecorder(OPTIONS);
      recorder.current = created;
      created.addListener("recordingStatusUpdate", (status) => {
        if (status.hasError || status.mediaServicesDidReset) {
          // A call, Siri or another app took the microphone.
          send({ type: "interrupted", reason: status.error ?? "The microphone was taken away." });
        } else if (status.isFinished) {
          // At the time limit: what was said so far goes in.
          void finish();
        }
      });
      await created.prepareToRecordAsync();
      if (!alive()) return release();
      created.record({ forDuration: LIMIT_SECONDS });
      send({ type: "recording" });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    };
    const starting = start().catch((reason) =>
      send({ type: "failed", reason: reason instanceof Error ? reason.message : String(reason) }),
    );

    return () => {
      // Unmounting while still recording is a cancel; a finished take carries on.
      gone.current = true;
      send({ type: "leave" });
      if (finishing.current) return;
      // Once a step still running has finished, so what it turned on is turned off too.
      void starting.then(release);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The meter, from expo-audio, feeds the waveform; the clock reads the same status.
  const readLevel = useCallback(() => level.current, []);
  useEffect(() => {
    if (phase !== "listening") return;
    const timer = setInterval(() => {
      const status = recorder.current?.getStatus();
      if (!status) return;
      level.current = meterLevel(status.metering);
      setSeconds(Math.floor(status.durationMillis / 1000));
    }, 80);
    return () => clearInterval(timer);
  }, [phase]);

  // Leaving the app ends the recording rather than holding the microphone.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "background") send({ type: "background" });
    });
    return () => subscription.remove();
  }, [send]);

  const listening = phase === "listening";
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Cancel dictation"
        hitSlop={4}
        onPress={() => send({ type: "cancel" })}
        style={({ pressed }) => [styles.cancel, pressed && styles.pressed]}
      >
        <Icon name="close" size={20} color={colors.content} />
      </Pressable>

      <View style={styles.middle}>
        {listening || phase === "processing" ? (
          <>
            <PixelWaveform getLevel={readLevel} color={colors.accent} dimmed={phase === "processing"} />
            <Text style={styles.time}>{formatElapsed(seconds * 1000)}</Text>
          </>
        ) : (
          <Text style={styles.status} numberOfLines={1}>
            Starting…
          </Text>
        )}
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={listening ? "Finish dictation" : phase === "processing" ? "Transcribing" : "Starting dictation"}
        hitSlop={4}
        disabled={!listening}
        onPress={() => void finish()}
        style={({ pressed }) => [styles.done, pressed && styles.pressed]}
      >
        <RecordSprite state={buttonState(phase)} size={BUTTON} />
      </Pressable>
    </View>
  );
}

/** Releases the audio session; Expo leaves it active once recording stops. */
async function endAudioSession() {
  await setAudioModeAsync({ allowsRecording: false }).catch(() => {});
  await setIsAudioActiveAsync(false).catch(() => {});
}

const useStyles = themedStyles((colors) => ({
  row: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  cancel: { width: BUTTON, height: BUTTON, alignItems: "center", justifyContent: "center" },
  middle: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10, height: BUTTON },
  time: { color: colors.muted, fontSize: 15, fontVariant: ["tabular-nums"] },
  status: { flex: 1, textAlign: "center", color: colors.muted, fontSize: 15 },
  done: { width: BUTTON, height: BUTTON, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
}));
