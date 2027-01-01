import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DictationBar } from "@/features/sessions/DictationBar";

const audio = vi.hoisted(() => ({
  appState: null as ((state: string) => void) | null,
  transcribe: vi.fn(),
  deleted: vi.fn(),
  released: vi.fn(),
  stopped: vi.fn(),
  recorders: [] as object[],
  recorded: vi.fn(),
  /** Each audio call, in order, e.g. "mode:true", "active:false", "prepare". */
  calls: [] as string[],
  /** The next call of this step waits for `release`. */
  hold: null as null | { step: string; entered: () => void; until: Promise<void> },
  /** This step fails. */
  fail: "",
}));
/** Waits while the test holds this step of starting the audio. */
async function step(name: string) {
  audio.calls.push(name);
  if (name === audio.fail) throw new Error("synthetic: audio session unavailable");
  const hold = audio.hold;
  if (hold && name.startsWith(hold.step)) {
    audio.hold = null;
    hold.entered();
    await hold.until;
  }
}
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: {
    addEventListener: (_: string, listener: (state: string) => void) => {
      audio.appState = listener;
      return { remove: () => (audio.appState = null) };
    },
  },
  Linking: { openSettings: vi.fn() },
  Pressable: ({ children, onPress, accessibilityLabel, disabled }: {
    children?: ReactNode; onPress?: () => void; accessibilityLabel?: string; disabled?: boolean;
  }) => <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{children}</button>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-audio", () => {
  class AudioRecorder {
    uri = "file:///take.m4a";
    constructor() {
      audio.recorders.push(this);
    }
    addListener() {}
    prepareToRecordAsync = () => step("prepare");
    record() {
      audio.recorded();
    }
    stop = async () => void audio.stopped();
    release = () => audio.released();
    getStatus = () => ({ metering: -20, durationMillis: 1000 });
  }
  return {
    AudioModule: { AudioRecorder },
    RecordingPresets: { HIGH_QUALITY: {} },
    requestRecordingPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
    setAudioModeAsync: (mode: { allowsRecording?: boolean }) => step(`mode:${mode.allowsRecording}`),
    setIsAudioActiveAsync: (active: boolean) => step(`active:${active}`),
  };
});
vi.mock("expo-file-system", () => ({
  File: class {
    constructor(readonly uri: string) {}
    arrayBuffer = async () => new ArrayBuffer(8);
    delete = () => audio.deleted(this.uri);
  },
}));
vi.mock("expo-haptics", () => ({
  impactAsync: async () => {},
  notificationAsync: async () => {},
  ImpactFeedbackStyle: { Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("@/features/sessions/dictation", () => ({
  canDictate: () => true,
  formatElapsed: () => "0:01",
  meterLevel: () => 0.5,
  prepareDictation: async () => {},
  transcribe: audio.transcribe,
}));
vi.mock("@/features/sessions/PixelVoice", () => ({ PixelWaveform: () => null, RecordSprite: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({
  useColors: () => ({}),
  themedStyles: () => () => new Proxy({}, { get: () => ({}) }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("dictation after Finish", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let words: (value: string) => void;
  const onClose = vi.fn();
  const press = (label: string) =>
    act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());

  beforeEach(async () => {
    vi.clearAllMocks();
    audio.recorders = [];
    audio.transcribe.mockImplementation(() => new Promise<string>((resolve) => (words = resolve)));
    host = document.createElement("div");
    root = createRoot(host);
    await act(async () => root.render(<DictationBar onClose={onClose} />));
    await press("Finish dictation");
    expect(audio.transcribe).toHaveBeenCalledTimes(1);
  });
  afterEach(() => act(() => root.unmount()));

  it("gives the words once when the app goes to the background meanwhile", async () => {
    act(() => audio.appState?.("background"));
    await act(async () => words("remember this"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("remember this", "finished");
    expect(audio.deleted).toHaveBeenCalledWith("file:///take.m4a");
  });

  it("gives the words once when the screen closes meanwhile, then lets the recorder go", async () => {
    act(() => root.unmount());
    expect(audio.released).not.toHaveBeenCalled();
    await act(async () => words("remember this"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("remember this", "finished");
    expect(audio.deleted).toHaveBeenCalledWith("file:///take.m4a");
    expect(audio.released).toHaveBeenCalledTimes(1);
    root = createRoot(host);
  });

  it("drops the words when Cancel is tapped meanwhile", async () => {
    await press("Cancel dictation");
    await act(async () => words("remember this"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith(null, "cancelled");
    expect(audio.deleted).toHaveBeenCalledWith("file:///take.m4a");
  });
});

describe("dictation still recording", () => {
  it("stops and discards it when the app goes to the background", async () => {
    vi.clearAllMocks();
    const onClose = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<DictationBar onClose={onClose} />));
    act(() => audio.appState?.("background"));
    expect(onClose).toHaveBeenCalledWith(null, "cancelled");
    act(() => root.unmount());
    await act(async () => {});
    expect(audio.stopped).toHaveBeenCalled();
    expect(audio.deleted).toHaveBeenCalledWith("file:///take.m4a");
    expect(audio.released).toHaveBeenCalledTimes(1);
    expect(audio.transcribe).not.toHaveBeenCalled();
  });
});

describe("dictation closed while it is starting", () => {
  it.each([
    ["the audio mode is set", "mode:true"],
    ["the audio session is turned on", "active:true"],
    ["the recorder is prepared", "prepare"],
  ])("records nothing, lets every recorder go once and turns the audio off, when closed while %s", async (_, held) => {
    vi.clearAllMocks();
    audio.recorders = [];
    audio.calls = [];
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    audio.hold = { step: held, entered, until: new Promise<void>((resolve) => (release = resolve)) };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<DictationBar onClose={vi.fn()} />));
    await reached;
    act(() => root.unmount());
    await act(async () => release());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(audio.recorded).not.toHaveBeenCalled();
    expect(audio.released).toHaveBeenCalledTimes(audio.recorders.length);
    // Turned off after it was turned on, whatever step it got to.
    expect(audio.calls.slice(-2)).toEqual(["mode:false", "active:false"]);
  });
});

it("turns the audio off when it could set the audio mode but not turn the session on", async () => {
  vi.clearAllMocks();
  audio.recorders = [];
  audio.calls = [];
  audio.fail = "active:true";
  const onClose = vi.fn();
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<DictationBar onClose={onClose} />));
  expect(onClose).toHaveBeenCalledWith(null, "failed");
  act(() => root.unmount());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  audio.fail = "";
  expect(audio.recorders).toHaveLength(0);
  expect(audio.calls.slice(-2)).toEqual(["mode:false", "active:false"]);
});
