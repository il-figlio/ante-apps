import { anteConversationId } from "@/features/connection/anteIdentity";
import {
  act,
  forwardRef,
  useEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";

import { LinkError } from "@/features/connection/linkError";
import { AiConsentError } from "@/features/connection/aiConsent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeHost, openHost, resetHostLeasesForTests } from "@/features/connection/hostWrites";
import { Composer, type SendReport } from "@/features/sessions/Composer";
import { draftKey, dropDraftsForTests, settleKept, useDraft } from "@/features/sessions/drafts";
import { MODAL_SETTLE_MS } from "@/features/connection/modalSettle";
import { CHECK_BEFORE_SENDING, CommandIdentityError, createCommandIdentity } from "@/features/workspace/pendingCommands";

const runtime = vi.hoisted(() => ({
  os: "android",
  offline: false,
  /** The app lock or its cover is up. */
  blocked: false,
  values: [] as { get: () => unknown; set: (value: unknown) => void }[],
  photos: vi.fn(async () => []),
  files: vi.fn(async () => []),
  paste: vi.fn(async () => [] as object[]),
  merge: vi.fn((existing: object[], added: object[]) => [...existing, ...added]),
  queues: true,
  host: "a".repeat(64) as string | null,
  storage: new Map<string, string>(),
  clipboard: null as ((hasImage: boolean) => void) | null,
  dictate: false,
  endDictation: null as ((words: string | null, end?: string) => void) | null,
}));
vi.mock("react-native", () => {
  const View = ({
    children,
    style,
  }: {
    children?: ReactNode;
    style?: object;
  }) => <div style={style}>{children}</div>;
  return {
    Platform: {
      get OS() {
        return runtime.os;
      },
    },
    View,
    ScrollView: ({
      children,
      style,
      contentContainerStyle,
    }: {
      children?: ReactNode;
      style: object;
      contentContainerStyle: object;
    }) => (
      <div data-scroll style={style}>
        <div style={contentContainerStyle}>{children}</div>
      </div>
    ),
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Image: () => null,
    Alert: { alert: vi.fn() },
    AppState: { addEventListener: () => ({ remove() {} }) },
    StyleSheet: { absoluteFill: {} },
    Modal: ({
      visible,
      children,
    }: {
      visible: boolean;
      children?: ReactNode;
    }) => (visible ? <section>{children}</section> : null),
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
      disabled,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
      disabled?: boolean;
    }) => (
      <button
        aria-label={accessibilityLabel}
        onClick={onPress}
        disabled={disabled}
      >
        {children}
      </button>
    ),
    TextInput: forwardRef<
      HTMLTextAreaElement,
      {
        value: string;
        placeholder: string;
        editable: boolean;
        onChangeText: (text: string) => void;
        onFocus: () => void;
        onBlur: () => void;
      }
    >((props, ref) => (
      <textarea
        ref={ref}
        value={props.value}
        placeholder={props.placeholder}
        disabled={!props.editable}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        onInput={(event) => props.onChangeText(event.currentTarget.value)}
      />
    )),
  };
});
vi.mock("@/features/sessions/TypingPostureFocus", () => ({
  TypingPostureFocus: ({ enabled, onEnterTypingPosture }: {
    enabled: boolean; onEnterTypingPosture: () => void;
  }) => <button aria-label="Enter typing posture" disabled={!enabled} onClick={onEnterTypingPosture} />,
}));
vi.mock("react-native-reanimated", () => {
  const transition = { duration: () => ({}) };
  return {
    default: {
      View: ({
        children,
        style,
      }: {
        children?: ReactNode;
        style: object | object[];
      }) => {
        const styles = (Array.isArray(style) ? style : [style]).map((item) =>
          typeof item === "function" ? item() : item,
        );
        return <div style={Object.assign({}, ...styles)}>{children}</div>;
      },
    },
    Easing: { out: () => null, cubic: null },
    useReducedMotion: () => false,
    FadeIn: transition,
    FadeOut: transition,
    interpolate: (
      value: number,
      [a, b]: number[],
      [c, d]: number[],
      clamp?: string,
    ) => {
      const fraction = (value - a) / (b - a);
      return (
        c + (d - c) * (clamp ? Math.min(1, Math.max(0, fraction)) : fraction)
      );
    },
    useAnimatedStyle: (fn: () => object) => fn,
    useSharedValue: (initial: unknown) => {
      const ref = useRef<{
        get: () => unknown;
        set: (value: unknown) => void;
      } | null>(null);
      if (!ref.current) {
        let value = initial;
        ref.current = {
          get: () => value,
          set: (next) => {
            value = next;
          },
        };
        runtime.values.push(ref.current);
      }
      return ref.current;
    },
    withTiming: (value: unknown) => value,
  };
});
vi.mock("@expo/ui/swift-ui", () => ({
  Button: () => null,
  Host: () => null,
  HStack: () => null,
  Menu: () => null,
  Spacer: () => null,
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: vi.fn(),
  contentShape: vi.fn(),
  frame: vi.fn(),
  shapes: { circle: vi.fn() },
}));
vi.mock("expo-router", () => ({
  useNavigation: () => ({ addListener: () => () => {} }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 24 }),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => runtime.storage.get(key) ?? null,
    setItemSync: (key: string, value: string) => void runtime.storage.set(key, value),
    removeItemSync: (key: string) => runtime.storage.delete(key),
  },
}));
vi.mock("@/features/connection/ConnectionProvider", async () => {
  const { useMemo } = await import("react");
  return {
    useConnection: () => {
      const { host } = runtime;
      return { pairing: useMemo(() => (host ? { desktop: { fingerprint: host } } : null), [host]) };
    },
  };
});
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({ queuesFollowUps: runtime.queues }),
}));
vi.mock("@/features/connection/ConnectionNotice", () => ({
  useOffline: () => runtime.offline,
  PulsingDot: () => <i data-testid="pulsing-dot" />,
}));
vi.mock("@/features/files/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("@/features/connection/AppLock", () => ({ useAppBlocked: () => runtime.blocked }));
vi.mock("@/features/sessions/SessionScreen", () => ({
  COMPOSER_INPUT_ID: "composer",
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/features/sessions/DictationBar", () => ({
  DictationBar: ({ onClose }: { onClose: (words: string | null, end?: string) => void }) => {
    runtime.endDictation = onClose;
    return null;
  },
}));
vi.mock("@/features/sessions/dictationPermission", () => ({
  useMicAccess: () => ({ access: "granted", refresh: () => {} }),
}));
vi.mock("@/features/sessions/PixelVoice", () => ({ RecordSprite: () => null }));
vi.mock("@/features/sessions/dictation", () => ({
  canDictate: () => runtime.dictate,
  insertDictation: (text: string, words: string) => ({ text: text ? `${text} ${words}` : words, cursor: 0 }),
}));
vi.mock("@/features/sessions/attachments", () => ({
  MAX_ATTACHMENTS: 10,
  pickPhotos: runtime.photos,
  pickFiles: runtime.files,
  pasteImage: runtime.paste,
  watchClipboardImage: (onChange: (hasImage: boolean) => void) => {
    runtime.clipboard = onChange;
    return () => {
      runtime.clipboard = null;
    };
  },
  merge: runtime.merge,
  isImage: () => false,
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({ LiquidView: () => null }));
vi.mock("@/ui/theme", () => ({
  useColors: () => ({}),
  useScheme: () => "dark",
  themedStyles: (fn: (colors: object) => object) => () => fn({}),
}));

const HOST = "a".repeat(64);
/** What the composer hands over with each message, to hear its command ID. */
const sent = expect.objectContaining({ onId: expect.any(Function) });
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const model = vi.fn();
const send = vi.fn();
const stop = vi.fn(async () => {});
const render = (
  active = true,
  props: Partial<ComponentProps<typeof Composer>> = {},
) =>
  act(() =>
    root.render(
      <Composer
        active={active}
        context="Project"
        branch="main"
        model="GPT"
        onModelPress={model}
        onSend={send}
        busy
        onStop={stop}
        {...props}
      />,
    ),
  );
const button = (label: string) =>
  container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const type = (text: string) => {
  const input = container.querySelector("textarea")!;
  act(() => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
};
const modelTouches = () =>
  button("Model: GPT").parentElement!.style.pointerEvents;
beforeEach(() => {
  runtime.blocked = false;
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  runtime.os = "android";
  runtime.offline = false;
  runtime.queues = true;
  runtime.host = HOST;
  runtime.storage.clear();
  runtime.dictate = false;
  runtime.endDictation = null;
  dropDraftsForTests();
  resetHostLeasesForTests();
  runtime.values = [];
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("excludes the hidden model from Android touches, then permits only its control after expansion", async () => {
  render();
  expect(modelTouches()).toBe("none");
  const input = container.querySelector("textarea")!;
  act(() => input.focus());
  expect(document.activeElement).toBe(input);
  render();
  expect(modelTouches()).toBe("box-none");
  act(() => input.blur());
  render();
  expect(modelTouches()).toBe("none");
  act(() => input.focus());
  act(() => {
    input.value = "Hello";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.value).toBe("Hello");
  expect(model).not.toHaveBeenCalled();
  act(() => input.blur());
  render();
  expect(modelTouches()).toBe("box-none");
  act(() => button("Model: GPT").click());
  expect(model).toHaveBeenCalledOnce();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("Hello", [], sent);
  expect(modelTouches()).toBe("none");
});

it("ignores iOS autocorrection from the submitted field without losing the next draft", async () => {
  runtime.os = "ios";
  let finish!: () => void;
  send.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
  render();
  const field = type("Followup");
  act(() => field.focus());
  field.addEventListener("blur", () => {
    field.value = "Follow-up";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => button("Send").click());
  expect(send).toHaveBeenCalledWith("Followup", [], sent);
  expect(container.querySelector("textarea")!.value).toBe("");
  act(() => container.querySelector("textarea")!.focus());
  const next = type("Next draft");
  await act(async () => finish());
  expect(next.value).toBe("Next draft");
});

/** Reply to an Ante's message, as its chat's long-press does. */
const quote = (draft: string, text: string) => {
  const holder = createRoot(document.createElement("div"));
  function Quote() {
    const [, store] = useDraft(draft);
    useEffect(() => store.update(() => ({ quote: text })), [store]);
    return null;
  }
  act(() => holder.render(<Quote />));
  act(() => holder.unmount());
};

it("keeps the quote and request ID on retry but gives a changed reply a new ID", async () => {
  let serial = 0;
  const ledger = createCommandIdentity({ read: () => null, write: () => {} }, "host", () => String(++serial));
  const ids: string[] = [];
  const onSend = vi.fn(async (text: string, _files: unknown, report: SendReport) => {
    ids.push(ledger.begin(text, { method: "conversation.send", targetId: anteConversationId("chat") }));
    report.onId(ids.at(-1)!);
    if (ids.length < 3) throw new Error("Lost reply");
  });
  render(true, { compact: true, draftKey: anteConversationId("chat"), onSend });
  quote(anteConversationId("chat"), "Original\n  question");
  type("Yes");
  await act(async () => button("Send").click());
  // Kept apart, it goes again exactly as it was.
  await act(async () => button("Send again").click());
  // Put back, and replying to something else, it is another message.
  act(() => button("Put in message").click());
  expect(field().value).toBe("Yes");
  quote(anteConversationId("chat"), "Another question");
  await act(async () => button("Send").click());
  expect(onSend.mock.calls.map(([text]) => text)).toEqual([
    "> Original question\n\nYes", "> Original question\n\nYes", "> Another question\n\nYes",
  ]);
  expect(ids).toEqual(["1", "1", "2"]);
  // Only the quote that was sent goes, once it is confirmed.
  expect(button("Cancel reply")).toBeNull();
  expect(button("Send again")).toBeNull();
});

it("keeps a quote with its draft when the conversation is left and opened again", async () => {
  render(true, { compact: true, draftKey: anteConversationId("chat") });
  quote(anteConversationId("chat"), "Original question");
  type("Yes");
  act(() => root.unmount());
  root = createRoot(container);
  render(true, { compact: true, draftKey: anteConversationId("other") });
  expect(button("Cancel reply")).toBeNull();
  act(() => root.unmount());
  root = createRoot(container);
  render(true, { compact: true, draftKey: anteConversationId("chat") });
  expect(button("Cancel reply")).toBeTruthy();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("> Original question\n\nYes", [], sent);
});

it("brings a send the app was closed on back with its quote, as the same message", async () => {
  send.mockImplementationOnce((_text: string, _files: unknown, report: SendReport) => {
    report.onId("id-1");
    return new Promise(() => {});
  });
  render(true, { compact: true, draftKey: anteConversationId("chat") });
  quote(anteConversationId("chat"), "Original question");
  type("Yes");
  await act(async () => button("Send").click());
  relaunch(anteConversationId("chat"));
  expect(container.textContent).toContain("Delivery not confirmed");
  expect(container.textContent).toContain("It may have arrived. Check the conversation before you send it again.");
  expect(field().value).toBe("");
  await act(async () => button("Send again").click());
  expect(send.mock.calls.map(([text]) => text)).toEqual(["> Original question\n\nYes", "> Original question\n\nYes"]);
});

it("distinguishes a locally held draft from an earlier unconfirmed send", async () => {
  send.mockRejectedValueOnce(new CommandIdentityError(CHECK_BEFORE_SENDING, "held"));
  render();
  type("A different message");
  await act(async () => button("Send").click());
  expect(field().value).toBe("");
  expect(container.textContent).toContain("A different message");
  expect(container.textContent).toContain("An earlier message may have arrived.");
  expect(Alert.alert).toHaveBeenCalledWith("Message not sent", expect.stringContaining("Check what happened"));
});

it("says what to do when the conversation is served over Tailscale only", async () => {
  send.mockRejectedValueOnce(new LinkError("requires Tailscale", "desktop", "refused"));
  render();
  type("Hi");
  await act(async () => button("Send").click());
  expect(Alert.alert).toHaveBeenCalledWith("Message not sent", expect.stringContaining("Turn on Tailscale"));
});

it("keeps the draft and offers the setting when sharing with AI providers wasn’t agreed to", async () => {
  send.mockRejectedValueOnce(new AiConsentError());
  render();
  type("Private");
  await act(async () => button("Send").click());
  expect(container.querySelector("textarea")!.value).toBe("Private");
  expect(Alert.alert).toHaveBeenCalledExactlyOnceWith("Message not sent", expect.stringContaining("AI data sharing"), [
    expect.objectContaining({ text: "Not now" }), expect.objectContaining({ text: "Review" }),
  ]);
});

it("keeps the exact text editable and sends once when the user retries after agreeing", async () => {
  send.mockRejectedValueOnce(new AiConsentError()).mockResolvedValueOnce(undefined);
  render();
  type("  Check the heading  ");
  await act(async () => button("Send").click());
  expect(container.querySelector("textarea")!.value).toBe("  Check the heading  ");
  expect(button("Send again")).toBeNull();
  expect(send).toHaveBeenCalledOnce();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledTimes(2);
  expect(container.querySelector("textarea")!.value).toBe("");
  expect(button("Send again")).toBeNull();
});

it("does not overwrite a newer draft when a first request needs consent", async () => {
  let decline!: (reason: unknown) => void;
  send.mockReturnValueOnce(new Promise<void>((_, reject) => { decline = reject; }));
  render();
  type("First message");
  act(() => button("Send").click());
  type("Next message");
  await act(async () => decline(new AiConsentError()));
  expect(container.querySelector("textarea")!.value).toBe("Next message");
  expect(container.textContent).toContain("First message");
  expect(button("Send again")).toBeTruthy();
  expect(Alert.alert).toHaveBeenCalledOnce();
});

it("preserves uncertainty when a prior attempt may have arrived before withdrawal", async () => {
  send.mockImplementationOnce(async (_text: string, _files: unknown, report: SendReport) => {
    report.onId("draft-uncertain");
    throw new Error("No confirmation");
  }).mockRejectedValueOnce(new AiConsentError());
  render();
  type("Pending edit");
  await act(async () => button("Send").click());
  await act(async () => button("Send again").click());
  expect(container.querySelector("textarea")!.value).toBe("");
  expect(container.textContent).toContain("Pending edit");
  expect(button("Send again")).toBeTruthy();
  expect(Alert.alert).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("may have arrived"));
});

it("restores an unconfirmed draft without claiming it failed", async () => {
  send.mockImplementationOnce(async (_text: string, _files: unknown, report: SendReport) => {
    report.onId("id-1");
    throw new Error("Invalid Host response");
  });
  render();
  type("Retry");
  await act(async () => button("Send").click());
  expect(field().value).toBe("");
  expect(container.textContent).toContain("Delivery not confirmed");
  expect(container.textContent).toContain("It may have arrived.");
  expect(container.textContent).not.toContain("Not sent");
  // Said where the message is, not in an alert that can come up over another screen.
  expect(Alert.alert).not.toHaveBeenCalled();
});

it("blocks model hits throughout a morph and dictation, and preserves the stop action", () => {
  render();
  // Shared values: focused, morph progress, dictation progress.
  for (const progress of [0, 0.2, 0.8, 0.999]) {
    runtime.values[1].set(progress);
    render();
    expect(modelTouches()).toBe("none");
  }
  runtime.values[1].set(1);
  runtime.values[2].set(0.2);
  render();
  expect(modelTouches()).toBe("none");
  runtime.values[2].set(0);
  render();
  act(() => button("Stop").click());
  expect(stop).toHaveBeenCalledOnce();
});

it("keeps the iOS hit-testing styles unchanged", () => {
  runtime.os = "ios";
  render();
  expect(modelTouches()).toBe("");
});

it("opens a content-sized attachment menu with safe-area padding and retains both actions", async () => {
  render();
  await act(async () => button("Add photos or files").click());
  const scroll = container.querySelector<HTMLElement>("[data-scroll]")!;
  expect(scroll.style.flexGrow).toBe("0");
  expect(scroll.parentElement!.style.maxHeight).toBe("80%");
  expect((scroll.firstElementChild as HTMLElement).style.paddingBottom).toBe(
    "40px",
  );
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((item) => item.textContent === "Photo Library")!
      .click(),
  );
  expect(runtime.photos).toHaveBeenCalledWith(10);
  expect(container.querySelector("section")).toBeNull();
  await act(async () => button("Add photos or files").click());
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((item) => item.textContent === "Files")!
      .click(),
  );
  expect(runtime.files).toHaveBeenCalledWith(10);
});

// The native observer handles posture transitions; the composer focuses its
// existing input, preserving its draft and leaving inactive routes alone.
it("focuses the existing draft on typing posture only for the active route", () => {
  render();
  const input = container.querySelector("textarea")!;
  act(() => {
    input.value = "Unsent draft";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => button("Enter typing posture").click());
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("Unsent draft");
  act(() => input.blur());
  render(false);
  act(() => button("Enter typing posture").click());
  expect(document.activeElement).not.toBe(input);
  expect(input.value).toBe("Unsent draft");
});

it("keeps the field open while the desktop is away and holds the message until it is back", async () => {
  runtime.offline = true;
  render();
  const input = container.querySelector("textarea")!;
  expect(input.disabled).toBe(false);
  expect(input.placeholder).toBe("Reconnecting to desktop…");
  expect(container.querySelector('[data-testid="pulsing-dot"]')).toBeNull();

  type("Written on the train");
  expect(input.value).toBe("Written on the train");
  expect(button("Send").disabled).toBe(true);
  expect(container.querySelector('[data-testid="pulsing-dot"]')).not.toBeNull();
  act(() => button("Send").click());
  expect(send).not.toHaveBeenCalled();
  expect(input.value).toBe("Written on the train");

  runtime.offline = false;
  render();
  expect(button("Send").disabled).toBe(false);
  expect(container.querySelector('[data-testid="pulsing-dot"]')).toBeNull();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("Written on the train", [], sent);
});

it("can't stop a turn while the desktop is away, but dictation still works", () => {
  runtime.offline = true;
  render();
  expect(button("Stop").disabled).toBe(true);
  act(() => button("Stop").click());
  expect(stop).not.toHaveBeenCalled();

  render(true, { busy: false });
  expect(button("Dictate").disabled).toBe(false);
});

it("leaves a session's error for when the desktop is back, so it can't lock the field", () => {
  runtime.offline = true;
  const notice = { text: "Turn failed", dismiss: vi.fn() };
  render(true, { notice });
  expect(container.querySelector("textarea")!.disabled).toBe(false);
  expect(container.textContent).not.toContain("Turn failed");

  runtime.offline = false;
  render(true, { notice });
  expect(container.querySelector("textarea")!.disabled).toBe(true);
  expect(container.textContent).toContain("Turn failed");
});

it("offers to paste a copied image and holds it as a picked photo", async () => {
  const pasted = { id: "p", name: "Pasted image.png", mimeType: "image/png", size: 3, uri: "file:///p.png", data: "AAA" };
  runtime.paste.mockResolvedValueOnce([pasted]);
  render();
  const menuItems = () => [...container.querySelectorAll("button")].map((item) => item.textContent);
  await act(async () => button("Add photos or files").click());
  expect(menuItems()).not.toContain("Paste Image");
  await act(async () => button("Add photos or files").click());

  act(() => runtime.clipboard!(true));
  await act(async () => button("Add photos or files").click());
  expect(menuItems()).toContain("Paste Image");
  await act(async () =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === "Paste Image")!.click(),
  );
  expect(runtime.paste).toHaveBeenCalledWith(10);
  expect(runtime.merge).toHaveBeenCalledWith([], [pasted]);
  // The same strip as a picked photo, removable the same way, and sent with the message.
  expect(button("Remove Pasted image.png")).toBeTruthy();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("", [pasted], sent);

  act(() => runtime.clipboard!(false));
  await act(async () => button("Add photos or files").click());
  expect(menuItems()).not.toContain("Paste Image");
});

const field = () => container.querySelector("textarea")!;
const A = { id: "a", name: "A.png", mimeType: "image/png", size: 1, uri: "a", data: "A" };
const B = { ...A, id: "b", name: "B.png" };
const paste = async () => {
  act(() => runtime.clipboard!(true));
  await act(async () => button("Add photos or files").click());
  await act(async () =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === "Paste Image")!.click(),
  );
};
function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const leave = () => act(() => root.unmount());
const open = (draft: string) => {
  root = createRoot(container);
  render(true, { draftKey: draft });
};
/** The app closed and opened again: only what was saved is left. */
const relaunch = (draft: string) => {
  leave();
  dropDraftsForTests();
  open(draft);
};
const saved = (draft: string, host = HOST) => runtime.storage.get(draftKey(host, draft));

// Finding 5: a failed send was joined to the next draft and lost that draft's quote.
it.each([false, true])("keeps a failed reply apart from the next one, each with its own quote (after a relaunch: %s)", async (relaunched) => {
  let serial = 0;
  const ledger = createCommandIdentity({ read: () => null, write: () => {} }, "host", () => `id-${++serial}`);
  const sending = held<void>();
  const ids: string[] = [];
  const onSend = vi.fn((text: string, _files: unknown, report: SendReport) => {
    const id = ledger.begin(text, { method: "conversation.send", targetId: anteConversationId("chat") });
    ids.push(id);
    report.onId(id);
    return ids.length === 1 ? sending.promise : Promise.resolve();
  });
  render(true, { compact: true, draftKey: anteConversationId("chat"), onSend });
  quote(anteConversationId("chat"), "A");
  type("Yes");
  await act(async () => button("Send").click());
  quote(anteConversationId("chat"), "B");
  type("No");
  await act(async () => sending.reject(new Error("Lost reply")));
  if (relaunched) {
    leave();
    dropDraftsForTests();
    root = createRoot(container);
    render(true, { compact: true, draftKey: anteConversationId("chat"), onSend });
  }
  // The new draft is as it was written, with its own quote.
  expect(field().value).toBe("No");
  expect(button("Cancel reply")).toBeTruthy();
  expect(container.textContent).toContain("“A” Yes");
  // Sent again, the first is the same message under the same ID.
  await act(async () => button("Send again").click());
  await act(async () => button("Send").click());
  expect(onSend.mock.calls.map(([text]) => text)).toEqual(["> A\n\nYes", "> A\n\nYes", "> B\n\nNo"]);
  expect(ids).toEqual(["id-1", "id-1", "id-2"]);
});

it("puts a kept message back after what is in the field, keeping a second quote as text", async () => {
  send.mockRejectedValueOnce(new Error("Lost reply"));
  render(true, { compact: true, draftKey: anteConversationId("chat") });
  quote(anteConversationId("chat"), "A");
  type("Yes");
  await act(async () => button("Send").click());
  quote(anteConversationId("chat"), "B");
  type("No");
  act(() => button("Put in message").click());
  expect(field().value).toBe("> A\n\nYes\n\nNo");
  expect(button("Send again")).toBeNull();
  expect(button("Cancel reply")).toBeTruthy();
});

it("adds a slow pick to what is held now, not to what was held when it began", async () => {
  render();
  runtime.paste.mockResolvedValueOnce([A]);
  await paste();
  const pick = held<object[]>();
  runtime.paste.mockReturnValueOnce(pick.promise);
  await paste();
  act(() => button("Remove A.png").click());
  await act(async () => pick.resolve([B]));
  expect(button("Remove A.png")).toBeNull();
  expect(button("Remove B.png")).toBeTruthy();
});

it("holds Send, and says why, while a pick is being prepared", async () => {
  render();
  type("With a photo");
  const pick = held<object[]>();
  runtime.paste.mockReturnValueOnce(pick.promise);
  await paste();
  expect(container.textContent).toContain("Preparing attachment…");
  expect(button("Send").disabled).toBe(true);
  act(() => button("Send").click());
  expect(send).not.toHaveBeenCalled();
  await act(async () => pick.resolve([A]));
  expect(container.textContent).not.toContain("Preparing attachment…");
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("With a photo", [A], sent);
});

it("lets go of Send when a pick fails", async () => {
  render();
  type("Text");
  runtime.paste.mockRejectedValueOnce(new Error("No image"));
  await paste();
  expect(button("Send").disabled).toBe(false);
});

it("keeps a draft across navigation and a relaunch, for its own conversation only", async () => {
  render(true, { draftKey: "c1" });
  type("half-written");
  runtime.paste.mockResolvedValueOnce([A]);
  await paste();
  leave();
  open("c2");
  expect(field().value).toBe("");
  leave();
  open("c1");
  expect(field().value).toBe("half-written");
  // Attachments outlive the screen, not the app: only text is saved.
  expect(button("Remove A.png")).toBeTruthy();
  relaunch("c1");
  expect(field().value).toBe("half-written");
  expect(button("Remove A.png")).toBeNull();
  expect(Alert.alert).toHaveBeenCalledWith(
    "Attachments not kept",
    "1 attachment in your draft was not kept after Ante was closed. Add it again.",
  );
});

it("says how many attachments a draft of files only had when the app was closed", async () => {
  runtime.paste.mockResolvedValueOnce([A]).mockResolvedValueOnce([B]);
  render(true, { draftKey: "c1" });
  await paste();
  await paste();
  leave();
  // Only how many: never their names or contents.
  expect(JSON.parse(saved("c1")!)).toEqual({ text: "", files: 2 });
  dropDraftsForTests();
  open("c1");
  expect(Alert.alert).toHaveBeenCalledWith(
    "Attachments not kept",
    "2 attachments in your draft were not kept after Ante was closed. Add them again.",
  );
  // Told once: the next launch has nothing to say.
  relaunch("c1");
  expect(Alert.alert).toHaveBeenCalledTimes(1);
  expect(saved("c1")).toBeUndefined();
});

it("saves typing without waiting for the screen to be left", () => {
  vi.useFakeTimers();
  try {
    render(true, { draftKey: "c1" });
    type("half");
    act(() => void vi.advanceTimersByTime(300));
    expect(JSON.parse(saved("c1")!).text).toBe("half");
  } finally {
    vi.useRealTimers();
  }
});

it("never shows one host's draft on another, and Forget keeps a late save out", async () => {
  render(true, { draftKey: "c1" });
  type("for the first host");
  leave();
  runtime.host = "b".repeat(64);
  open("c1");
  expect(field().value).toBe("");
  leave();
  runtime.host = HOST;
  open("c1");
  type("typed as it was forgotten");
  await act(() => closeHost(HOST));
  runtime.storage.clear();
  leave();
  expect(saved("c1")).toBeUndefined();
  openHost(HOST);
  open("c1");
  expect(field().value).toBe("");
});

it("keeps the message until its send is confirmed, then clears it", async () => {
  const sending = held<void>();
  send.mockReturnValueOnce(sending.promise);
  render(true, { draftKey: "c1" });
  type("Deploy");
  await act(async () => button("Send").click());
  expect(field().value).toBe("");
  expect(JSON.parse(saved("c1")!).sending.text).toBe("Deploy");
  await act(async () => sending.resolve());
  expect(saved("c1")).toBeUndefined();
});

/** The message goes out under `id-1` and waits for the desktop's answer. */
const goesOut = (answer: Promise<void>) => (_text: string, _files: unknown, report: SendReport) => {
  report.onId("id-1");
  return answer;
};

it("brings back a send that failed after its screen was left, apart from what was written since", async () => {
  const sending = held<void>();
  send.mockImplementationOnce(goesOut(sending.promise));
  render(true, { draftKey: "c1" });
  type("Deploy");
  await act(async () => button("Send").click());
  leave();
  open("c1");
  expect(field().value).toBe("");
  // Still on its way: a second message waits for it.
  type("And test");
  expect(button("Send")).toBeNull();
  leave();
  await act(async () => sending.reject(new Error("Lost reply")));
  relaunch("c1");
  expect(field().value).toBe("And test");
  expect(container.textContent).toContain("Deploy");
  expect(container.textContent).toContain("Delivery not confirmed");
  expect(Alert.alert).not.toHaveBeenCalled();
  // Said again for as long as it is there.
  relaunch("c1");
  expect(container.textContent).toContain("Delivery not confirmed");
});

// Finding 11: the warning was used up by a screen still mounted behind another.
it("says a lost reply may have arrived even when it failed behind another screen", async () => {
  const sending = held<void>();
  send.mockImplementationOnce(goesOut(sending.promise));
  render(true, { draftKey: "c1" });
  type("Deploy");
  await act(async () => button("Send").click());
  render(false, { draftKey: "c1" });
  await act(async () => sending.reject(new Error("Lost reply")));
  render(true, { draftKey: "c1" });
  expect(field().value).toBe("");
  expect(container.textContent).toContain("It may have arrived.");
});

it("tells of attachments lost with the app only on the screen showing the draft", () => {
  runtime.storage.set(draftKey(HOST, "c1"), JSON.stringify({ text: "Note", files: 2 }));
  render(false, { draftKey: "c1" });
  expect(Alert.alert).not.toHaveBeenCalled();
  render(true, { draftKey: "c1" });
  expect(Alert.alert).toHaveBeenCalledWith(
    "Attachments not kept",
    "2 attachments in your draft were not kept after Ante was closed. Add them again.",
  );
});

it("brings back a send the app was closed on, saying it may have arrived once it had gone out", async () => {
  send.mockImplementationOnce((_text: string, _files: unknown, report: SendReport) => {
    report.onId("id-1");
    return new Promise(() => {});
  });
  render(true, { draftKey: "c1" });
  type("Deploy");
  await act(async () => button("Send").click());
  // Saved with its ID as it goes out; never its attachments.
  expect(JSON.parse(saved("c1")!).sending).toEqual({ text: "Deploy", files: 0, id: "id-1", sent: true });
  relaunch("c1");
  expect(field().value).toBe("");
  expect(container.textContent).toContain("Deploy");
  expect(container.textContent).toContain("It may have arrived.");
});

// Finding 11: closed while the message still waited for a change, it was said to have maybe arrived.
it("says a message the app was closed on before it went out was not sent", async () => {
  send.mockReturnValueOnce(new Promise(() => {}));
  render(true, { draftKey: "c1" });
  type("Deploy");
  await act(async () => button("Send").click());
  relaunch("c1");
  expect(container.textContent).toContain("Message not sent");
  expect(container.textContent).not.toContain("may have arrived");
  expect(button("Send again")).toBeTruthy();
});

it("reads a message kept by an earlier build, sending or already put back in the text", () => {
  runtime.storage.set(draftKey(HOST, "c1"), JSON.stringify({ text: "Typed later", sending: { text: "Deploy", files: 0, quote: "Q" } }));
  runtime.storage.set(draftKey(HOST, "c2"), JSON.stringify({ text: "Deploy\n\nmore", interrupted: { files: 1 } }));
  open("c1");
  expect(field().value).toBe("Typed later");
  expect(container.textContent).toContain("“Q” Deploy");
  expect(container.textContent).toContain("It may have arrived.");
  // Finding 4: with no ID, it can't go again as the same message, and says so.
  expect(button("Send again")).toBeNull();
  expect(container.textContent).toContain("Ante doesn't know its ID");
  leave();
  open("c2");
  expect(field().value).toBe("");
  expect(container.textContent).toContain("Deploy\n\nmore");
  // Joined with the draft by that build: it can only go back into the field.
  expect(button("Send again")).toBeNull();
  act(() => button("Put in message").click());
  expect(field().value).toBe("Deploy\n\nmore");
});

// Finding 6: a message the desktop had stayed in the field, and sent again it was a new command.
it("never joins a kept message to the field, and drops it once the desktop is known to have it", async () => {
  send.mockImplementationOnce(async (_text: string, _files: unknown, report: SendReport) => {
    report.onId("id-1");
    throw new Error("Lost reply");
  });
  render(true, { draftKey: "c1" });
  type("Deploy");
  await act(async () => button("Send").click());
  type("Next");
  await act(async () => button("Send").click());
  expect(send).toHaveBeenLastCalledWith("Next", [], sent);
  act(() => settleKept(HOST, "c1", "id-1", "arrived"));
  expect(container.textContent).not.toContain("Deploy");
  relaunch("c1");
  expect(container.textContent).not.toContain("Deploy");
});

it("offers Stop, not Send, during a turn on a host that can't queue", async () => {
  runtime.queues = false;
  render();
  expect(field().placeholder).toBe("Write now, send when this turn ends…");
  type("Follow-up");
  expect(button("Send")).toBeNull();
  expect(button("Stop").disabled).toBe(false);
  render(true, { onStop: undefined });
  expect(button("Send").disabled).toBe(true);
  render(true, { busy: false });
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("Follow-up", [], sent);
});

it("puts words finished after the screen closed into its own draft, once, and saves them", () => {
  runtime.dictate = true;
  render(true, { draftKey: "session", busy: false });
  act(() => button("Dictate").click());
  type("Note:");
  const end = runtime.endDictation!;
  act(() => root.unmount());
  act(() => end("remember this", "finished"));
  expect(JSON.parse(runtime.storage.get(draftKey(HOST, "session"))!)).toEqual({ text: "Note: remember this" });
  // A relaunch reads it back.
  dropDraftsForTests();
  root = createRoot(container);
  render(true, { draftKey: "session" });
  expect(container.querySelector("textarea")!.value).toBe("Note: remember this");
});

// Finding 9: a kept message went out mid-turn on a host that refuses it, though Send waited.
it("holds Send again on a kept message until the turn ends on a host that can't queue", async () => {
  send.mockImplementationOnce(async (_text: string, _files: unknown, report: SendReport) => {
    report.onId("id-1");
    throw new Error("Lost reply");
  });
  render(true, { busy: false });
  type("Deploy");
  await act(async () => button("Send").click());
  runtime.queues = false;
  render(true, { busy: true });
  expect(button("Send again").disabled).toBe(true);
  await act(async () => button("Send again").click());
  expect(send).toHaveBeenCalledTimes(1);
  render(true, { busy: false });
  await act(async () => button("Send again").click());
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith("Deploy", [], expect.objectContaining({ earlierId: "id-1" }));
});

// Several kept messages pushed the question card and the field off a small screen.
it("shows the two newest kept messages, and the rest behind a line that opens them in a list", async () => {
  send.mockRejectedValue(new LinkError("Refused", "desktop", "refused"));
  render(true, { busy: false });
  for (const text of ["First", "Second", "Third", "Fourth"]) {
    type(text);
    await act(async () => button("Send").click());
  }
  const shown = () => [...container.querySelectorAll("span")].map((span) => span.textContent).filter((text) => /^(First|Second|Third|Fourth)$/.test(text ?? ""));
  expect(shown()).toEqual(["Fourth", "Third"]);
  expect(container.querySelector("section")).toBeNull();
  // The list presents only once the app lock has been gone a moment (modalSettle.ts).
  await act(() => new Promise((done) => setTimeout(done, MODAL_SETTLE_MS)));
  await act(async () => button("2 more not sent").click());
  expect(container.querySelector("section")!.textContent).toContain("Second");
  expect(container.querySelector("section")!.textContent).toContain("First");
  expect(container.querySelector("section [data-scroll]")).not.toBeNull();
  // Put back from the list, it leaves it.
  await act(async () => container.querySelector<HTMLButtonElement>('section [aria-label="Put in message"]')!.click());
  expect(field().value).toBe("Second");
  expect(button("1 more not sent")).toBeTruthy();
});

// Precheck 3, finding 10: two kept messages and a question card pushed the question's controls off a small screen.
it("keeps every kept message behind one line while a question shows above the field", async () => {
  send.mockRejectedValue(new LinkError("Refused", "desktop", "refused"));
  render(true, { busy: false });
  for (const text of ["First", "Second"]) {
    type(text);
    await act(async () => button("Send").click());
  }
  render(true, { busy: false, questionShown: true });
  expect(container.textContent).not.toContain("First");
  expect(container.textContent).not.toContain("Second");
  // The list presents only once the app lock has been gone a moment (modalSettle.ts).
  await act(() => new Promise((done) => setTimeout(done, MODAL_SETTLE_MS)));
  await act(async () => button("2 messages not sent").click());
  expect(container.querySelector("section")!.textContent).toContain("First");
  expect(container.querySelector("section")!.textContent).toContain("Second");
  // Once the question goes, the two show again.
  render(true, { busy: false });
  expect(container.querySelector("section")).toBeNull();
  expect(container.textContent).toContain("First");
});

// Precheck 3, unsure: the list of kept messages could stay over the app's lock.
it("never shows the list of kept messages over the app's lock", async () => {
  send.mockRejectedValue(new LinkError("Refused", "desktop", "refused"));
  render(true, { busy: false });
  for (const text of ["First", "Second", "Third"]) {
    type(text);
    await act(async () => button("Send").click());
  }
  // The list presents only once the app lock has been gone a moment (modalSettle.ts).
  await act(() => new Promise((done) => setTimeout(done, MODAL_SETTLE_MS)));
  await act(async () => button("1 more not sent").click());
  expect(container.querySelector("section")).not.toBeNull();
  runtime.blocked = true;
  render(true, { busy: false });
  expect(container.querySelector("section")).toBeNull();
});
