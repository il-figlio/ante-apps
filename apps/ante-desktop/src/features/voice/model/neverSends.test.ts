// @vitest-environment happy-dom
// "Dictation never sends" (VOICE_SPEC 2.5, D10): a gate invariant. Dictated words land in the composer and the
// owner sends them. This file must run with zero skip, todo or only (scripts/release-gate.mjs).
import { act, createElement, useRef, useState } from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import { SUBMIT_PATHS } from "../../../app/submitPaths.registry";
import { DictationControl } from "../ui/DictationControl";
import { saveVoiceSettings } from "./voiceSettings";
import type { VoiceApi, VoiceChannelEvent, VoiceResult } from "./voiceApi";

afterEach(() => {
  cleanupMounted();
  saveVoiceSettings({ enabled: true, shortcut: "Alt+Space", history: false });
});

const ROOT = process.cwd();

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

/** The submit callees of src/app/submitPaths.lint.test.ts. */
const SUBMIT_CALLEES = [
  "submitSession",
  "submitAfterProjectSyncRef",
  "onSubmit",
  "launchQuickSession",
  "launchAutomation",
  "sendHarnessTurn",
  "steerHarnessTurn",
  "rewindHarnessLastTurn",
  "appendSteerUser",
  "enqueueAnteMessage",
  "enqueueAnteSessionCompletion",
  "resumeAnteUsageLimit",
  "respondHarnessQuestion",
  "respondHarnessApproval",
  "orchestrator.handle",
  "compactHarnessContext",
  "conversation.send",
  "requestSubmit",
  "form.submit",
];

describe("the voice modules cannot send", () => {
  const files = sources("src/features/voice");
  it("exist", () => expect(files.length).toBeGreaterThan(8));
  it("reference no callee from the submit-path lint, and synthesise no key events", () => {
    for (const file of files) {
      const code = readFileSync(join(ROOT, file), "utf8");
      for (const callee of SUBMIT_CALLEES) expect(code.includes(`${callee}(`) || code.includes(`${callee}.current(`), `${file}: ${callee}`).toBe(false);
      expect(/new KeyboardEvent\(|dispatchEvent\(\s*new KeyboardEvent/.test(code), `${file}: synthesises key events`).toBe(false);
    }
  });
  it("add no row to SUBMIT_PATHS", () => {
    expect(SUBMIT_PATHS.filter((p) => p.file.includes("features/voice"))).toEqual([]);
  });
  it("the three composers hand the control a field and an active flag, never a submit function", () => {
    for (const file of [
      "src/features/sessions/ui/Composer.tsx",
      "src/features/antes/ui/AnteComposer.tsx",
      "src/features/quick-composer/ui/QuickComposer.tsx",
    ]) {
      const code = readFileSync(join(ROOT, file), "utf8");
      const use = /<DictationControl[\s\S]*?\/>/.exec(code)?.[0] ?? "";
      expect(use, file).not.toBe("");
      expect(use, file).toContain("fieldRef=");
      expect(use, file).toContain("onActiveChange={setDictating}");
      expect(/onSubmit|onSend|submit\(|send\(/.test(use), `${file}: ${use}`).toBe(false);
      // Send is refused while a take is running.
      expect(/dictating/.test(code), file).toBe(true);
    }
  });
  it("Composer, AnteComposer and QuickComposer refuse to submit while dictating", () => {
    expect(readFileSync(join(ROOT, "src/features/sessions/ui/Composer.tsx"), "utf8")).toMatch(/submitLockRef\.current \|\| dictatingRef\.current\) return/);
    expect(readFileSync(join(ROOT, "src/features/antes/ui/AnteComposer.tsx"), "utf8")).toMatch(/pendingReadsRef\.current > 0 \|\| dictatingRef\.current/);
    expect(readFileSync(join(ROOT, "src/features/quick-composer/ui/QuickComposer.tsx"), "utf8")).toMatch(/busy \|\|\s*dictating \|\|/);
  });
});

function fakeApi(text: string, available = true) {
  let emit: (e: VoiceChannelEvent) => void = () => {};
  const calls: string[] = [];
  const api: VoiceApi = {
    status: async () => ({ available, permission: "granted", modelReady: true, inputDevice: true, reason: available ? null : "not-built" }),
    start: async (on) => {
      calls.push("start");
      emit = on;
    },
    finish: async (): Promise<VoiceResult> => {
      calls.push("finish");
      return { text, seconds: 2, cancelled: false };
    },
    cancel: async () => {
      calls.push("cancel");
    },
    openMicrophoneSettings: async () => {},
    dictionaryGet: async () => ({ terms: [] }),
    dictionaryPut: async () => {},
    historyAppend: async (t) => {
      calls.push(`history:${t}`);
    },
    historyGet: async () => "",
    historyClear: async () => {},
  };
  return { api, calls, level: (level: number) => emit({ kind: "level", level, elapsedMs: 1000 }) };
}

function Host({ api, submit, onActive }: { api: VoiceApi; submit: () => void; onActive?: (a: boolean) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [active, setActive] = useState(false);
  return createElement(
    "form",
    {
      onSubmit: (e: { preventDefault: () => void }) => {
        e.preventDefault();
        if (!active) submit();
      },
    },
    createElement("textarea", {
      ref,
      "aria-label": "field",
      defaultValue: "fix",
      onKeyDown: (e: { key: string; preventDefault: () => void }) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (!active) submit();
        }
      },
    }),
    createElement(DictationControl, {
      fieldRef: ref,
      api,
      onActiveChange: (a: boolean) => {
        setActive(a);
        onActive?.(a);
      },
    }),
    createElement("button", { type: "submit", disabled: active }, "Send"),
  );
}

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};
const key = (target: Element, type: "keydown" | "keyup", init: KeyboardEventInit) => {
  const e = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
};

describe("dictation never sends, in a composer", () => {
  it("click, speak, finish: the words are in the field, focus is there, and nothing was sent", async () => {
    const f = fakeApi("the login bug");
    const submit = vi.fn();
    const m = mount(createElement(Host, { api: f.api, submit }));
    await settle();
    const field = m.query<HTMLTextAreaElement>("textarea")!;
    field.focus();
    field.setSelectionRange(3, 3);
    const mic = m.query<HTMLButtonElement>('[data-voice-state="idle"]')!;
    expect(mic.getAttribute("aria-label")).toBe("Dictate");
    await m.act(async () => {
      mic.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await settle();
    expect(m.query('[data-voice-state="listening"]')!.getAttribute("aria-label")).toBe("Finish dictation");
    expect(m.query<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    await m.act(async () => {
      f.level(0.6);
    });
    expect(m.query('[data-voice-waveform="row"]')).not.toBeNull();
    await m.act(async () => {
      m.query<HTMLButtonElement>('[data-voice-state="listening"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await settle();
    expect(field.value).toBe("fix the login bug");
    expect(f.calls).toEqual(["start", "finish"]);
    expect(submit).not.toHaveBeenCalled();
    expect(m.query<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
  });

  it("Enter while listening finishes dictation and does not send; Esc cancels and inserts nothing", async () => {
    const f = fakeApi("hello");
    const submit = vi.fn();
    const m = mount(createElement(Host, { api: f.api, submit }));
    await settle();
    const field = m.query<HTMLTextAreaElement>("textarea")!;
    field.focus();
    await m.act(async () => {
      m.query('[data-voice-state="idle"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await settle();
    const enter = key(field, "keydown", { key: "Enter", code: "Enter" });
    expect(enter.defaultPrevented).toBe(true);
    await settle();
    expect(field.value).toBe("fix hello");
    expect(submit).not.toHaveBeenCalled();

    // second take: Esc cancels
    await m.act(async () => {
      m.query('[data-voice-state="idle"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await settle();
    key(field, "keydown", { key: "Escape", code: "Escape" });
    await settle();
    expect(field.value).toBe("fix hello");
    expect(f.calls.filter((c) => c === "cancel").length).toBeGreaterThan(0);
    expect(f.calls.filter((c) => c === "finish")).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("push-to-talk release never sends, even when the field was empty before", async () => {
    const f = fakeApi("dictated");
    const submit = vi.fn();
    let now = 0;
    const m = mount(createElement(Host, { api: f.api, submit }));
    await settle();
    const field = m.query<HTMLTextAreaElement>("textarea")!;
    field.value = "";
    field.focus();
    const realNow = performance.now.bind(performance);
    performance.now = () => now;
    try {
      key(field, "keydown", { code: "Space", altKey: true });
      await settle();
      now = 900;
      key(field, "keyup", { code: "Space", altKey: true });
      await settle();
    } finally {
      performance.now = realNow;
    }
    expect(f.calls).toEqual(["start", "finish"]);
    expect(field.value).toBe("dictated");
    expect(submit).not.toHaveBeenCalled();
  });

  it("an empty result inserts nothing and shows a quiet line, not an alert", async () => {
    const f = fakeApi("");
    const submit = vi.fn();
    const m = mount(createElement(Host, { api: f.api, submit }));
    await settle();
    const field = m.query<HTMLTextAreaElement>("textarea")!;
    field.focus();
    for (let i = 0; i < 2; i++) {
      await m.act(async () => {
        m.query("[data-voice-state]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
      });
      await settle();
    }
    expect(field.value).toBe("fix");
    expect(m.text()).toContain("No speech heard");
    expect(m.query('[role="alert"]')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it("saves history only when the owner turned it on", async () => {
    for (const history of [false, true]) {
      saveVoiceSettings({ history });
      const f = fakeApi("kept");
      const m = mount(createElement(Host, { api: f.api, submit: vi.fn() }));
      await settle();
      m.query<HTMLTextAreaElement>("textarea")!.focus();
      for (let i = 0; i < 2; i++) {
        await m.act(async () => {
          m.query("[data-voice-state]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
        });
        await settle();
      }
      expect(f.calls.some((c) => c.startsWith("history:"))).toBe(history);
      m.unmount();
    }
  });

  it("renders no button when the feature is compiled out or turned off", async () => {
    const out = mount(createElement(Host, { api: fakeApi("x", false).api, submit: vi.fn() }));
    await settle();
    expect(out.query("[data-dictation]")).toBeNull();
    out.unmount();
    saveVoiceSettings({ enabled: false });
    const off = mount(createElement(Host, { api: fakeApi("x").api, submit: vi.fn() }));
    await settle();
    expect(off.query("[data-dictation]")).toBeNull();
  });

  it("losing the window mid-take cancels it and inserts nothing", async () => {
    const f = fakeApi("never inserted");
    const m = mount(createElement(Host, { api: f.api, submit: vi.fn() }));
    await settle();
    const field = m.query<HTMLTextAreaElement>("textarea")!;
    field.focus();
    await m.act(async () => {
      m.query('[data-voice-state="idle"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await settle();
    await m.act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await settle();
    expect(f.calls).toContain("cancel");
    expect(f.calls).not.toContain("finish");
    expect(field.value).toBe("fix");
  });
});
