// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { meterLevels } from "./VoiceWaveform";
import { DictationControl } from "./DictationControl";
import type { VoiceApi, VoiceChannelEvent } from "../model/voiceApi";

afterEach(() => {
  cleanupMounted();
  vi.restoreAllMocks();
});

describe("Reduce Motion", () => {
  it("meterLevels is a fixed block of five bars with 0 to 5 lit", () => {
    expect(meterLevels(0)).toEqual([0, 0, 0, 0, 0]);
    expect(meterLevels(1).filter(Boolean)).toHaveLength(5);
    expect(meterLevels(0.4).filter(Boolean)).toHaveLength(2);
    expect(meterLevels(Number.NaN)).toHaveLength(5);
  });

  it("shows the five-bar meter, not the rolling row, and does not pulse the button", async () => {
    window.matchMedia = ((q: string) => ({
      matches: q.includes("reduce"),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    let emit: (e: VoiceChannelEvent) => void = () => {};
    const api = {
      status: async () => ({ available: true, permission: "granted", modelReady: true, inputDevice: true }),
      start: async (on: (e: VoiceChannelEvent) => void) => {
        emit = on;
      },
      finish: async () => ({ text: "", seconds: 0, cancelled: false }),
      cancel: async () => {},
    } as unknown as VoiceApi;
    function Host() {
      const ref = useRef<HTMLTextAreaElement>(null);
      return createElement("div", null, createElement("textarea", { ref }), createElement(DictationControl, { fieldRef: ref, api }));
    }
    const m = mount(createElement(Host));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await m.act(async () => {
      m.query("[data-voice-state]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await m.act(async () => {
      emit({ kind: "level", level: 1, elapsedMs: 1000 });
    });
    expect(m.query('[data-voice-waveform="meter"]')).not.toBeNull();
    expect(m.query('[data-voice-waveform="row"]')).toBeNull();
    const sprite = () => m.query("[data-voice-state] svg")!.innerHTML;
    const first = sprite();
    await new Promise((r) => setTimeout(r, 700));
    expect(sprite()).toBe(first);
  });
});
