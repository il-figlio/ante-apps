// @vitest-environment happy-dom
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { DictationControl } from "../ui/DictationControl";
import { voiceApi, type VoiceApi } from "../model/voiceApi";
import type { VoiceStatus } from "../model/voiceMachine";
import { saveVoiceSettings } from "../model/voiceSettings";

afterEach(() => {
  cleanupMounted();
  vi.restoreAllMocks();
});

it.each(["none", "blur", "hide", "unmount", "Escape", "second press"] as const)(
  "a delayed permission grant respects %s during the recheck",
  async (interruption) => {
    const granted: VoiceStatus = { available: true, permission: "granted", modelReady: true, inputDevice: true };
    let answer!: (status: VoiceStatus) => void;
    const pending = new Promise<VoiceStatus>((resolve) => { answer = resolve; });
    let opened = 0;
    let settingsOpened = 0;
    let statusCalls = 0;
    const api: VoiceApi = {
      ...voiceApi,
      status: () => ++statusCalls === 1 ? Promise.resolve({ ...granted, permission: "denied" }) : pending,
      start: async () => { opened += 1; },
      cancel: async () => {},
      setHistory: async () => {},
      openMicrophoneSettings: async () => { settingsOpened += 1; },
    };
    function Host() {
      const ref = useRef<HTMLTextAreaElement>(null);
      return <><textarea ref={ref} /><DictationControl fieldRef={ref} api={api} /></>;
    }
    const m = mount(<Host />);
    await m.act(async () => {});
    expect(m.query('[aria-label="Dictate (microphone access needed)"]')).not.toBeNull();
    await m.act(() => {
      m.query<HTMLTextAreaElement>("textarea")!.focus();
      m.query("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    expect(m.query('[aria-label="Starting dictation"]')).not.toBeNull();
    expect(opened).toBe(0);
    if (interruption === "unmount") m.unmount();
    else await m.act(() => {
      if (interruption === "blur") window.dispatchEvent(new Event("blur"));
      if (interruption === "hide") {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      }
      if (interruption === "Escape") m.query("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      if (interruption === "second press") m.query("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await m.act(async () => { answer(granted); });
    expect(opened).toBe(interruption === "none" ? 1 : 0);
    expect(settingsOpened).toBe(0);
    if (interruption !== "unmount") {
      expect(m.query(interruption === "none" ? '[aria-label="Finish dictation"]' : '[aria-label="Dictate"]')).not.toBeNull();
    }
  },
);

it("turning dictation off during a take cancels it and frees the composer", async () => {
  const granted: VoiceStatus = { available: true, permission: "granted", modelReady: true, inputDevice: true };
  let cancels = 0;
  let released = 0;
  const api: VoiceApi = {
    ...voiceApi,
    status: async () => granted,
    start: async () => {},
    cancel: async () => { cancels += 1; },
    release: async () => { released += 1; },
    setHistory: async () => {},
  };
  const active: boolean[] = [];
  function Host() {
    const ref = useRef<HTMLTextAreaElement>(null);
    return <><textarea ref={ref} /><DictationControl fieldRef={ref} api={api} onActiveChange={(a) => active.push(a)} /></>;
  }
  const m = mount(<Host />);
  await m.act(async () => {});
  await m.act(() => {
    m.query<HTMLTextAreaElement>("textarea")!.focus();
    m.query("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
  });
  await m.act(async () => {});
  expect(m.query('[aria-label="Finish dictation"]')).not.toBeNull();
  expect(active[active.length - 1]).toBe(true);
  try {
    await m.act(async () => { saveVoiceSettings({ enabled: false }); });
    expect(cancels).toBe(1);
    expect(released).toBe(1);
    expect(active[active.length - 1]).toBe(false);
    expect(m.query("button")).toBeNull();
  } finally {
    saveVoiceSettings({ enabled: true });
  }
});
