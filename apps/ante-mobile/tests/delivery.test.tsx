/**
 * The real WorkspaceProvider, command ledger, drafts and Composer over a fake desktop: what is sent,
 * sent again, found or lost, as the person and the desktop do it.
 */
import { anteConversationId } from "@/features/connection/anteIdentity";
import { act, forwardRef, useRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Composer, type SendReport } from "@/features/sessions/Composer";
import { dropDraftsForTests, settleKept, useDraft, type Draft } from "@/features/sessions/drafts";
import { useConversation, useWorkspace, WorkspaceProvider } from "@/features/workspace/WorkspaceProvider";
import type { Attachment } from "@/features/sessions/attachments";

import { LinkError } from "@/features/connection/linkError";
import { queueChange } from "@/features/models/choiceChanges";
import { draftKey } from "@/features/sessions/drafts";
import { commandIdentityKey, createCommandIdentity, inputDigest, reconcilePending } from "@/features/workspace/pendingCommands";
import { openHost } from "@/features/connection/hostWrites";
import { heldReply, holdReply, replyKey } from "@/features/sessions/replyLocks";
import { AnteChoices, AnteChoose } from "@/features/sessions/AnteCards";

const shared = vi.hoisted(() => ({
  pairing: { desktop: { fingerprint: "desktop", deviceId: "phone" } },
  aiConsent: "agreed" as "agreed" | "declined" | null,
  connected: false,
  offline: false,
  queues: true,
  storage: new Map<string, string>(),
  command: (async () => ({})) as (method: string, params: Record<string, unknown>, id?: string) => Promise<unknown>,
  serial: 0,
  alerts: [] as [string, string][],
}));
const link = shared;

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "android" },
    View,
    ScrollView: ({ children }: { children?: ReactNode }) => <div data-scroll>{children}</div>,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Image: () => null,
    Alert: { alert: (title: string, message: string) => void link.alerts.push([title, message]) },
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    StyleSheet: { absoluteFill: {}, hairlineWidth: 1 },
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) => (visible ? <section>{children}</section> : null),
    Pressable: ({ children, onPress, accessibilityLabel, disabled }: {
      children?: ReactNode; onPress?: () => void; accessibilityLabel?: string; disabled?: boolean;
    }) => <button aria-label={accessibilityLabel} onClick={onPress} disabled={disabled}>{children}</button>,
    useWindowDimensions: () => ({ width: 375, height: 667 }),
    TextInput: forwardRef<HTMLTextAreaElement, { value: string; editable: boolean; onChangeText: (text: string) => void }>(
      (props, ref) => (
        <textarea ref={ref} value={props.value} disabled={!props.editable}
          onInput={(event) => props.onChangeText(event.currentTarget.value)} />
      ),
    ),
  };
});
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  },
  Easing: { out: () => null, cubic: null },
  useReducedMotion: () => true,
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  interpolate: () => 0,
  useAnimatedStyle: (fn: () => object) => fn,
  useSharedValue: (initial: unknown) => {
    const ref = useRef<{ get: () => unknown; set: (value: unknown) => void } | null>(null);
    if (!ref.current) {
      let value = initial;
      ref.current = { get: () => value, set: (next) => void (value = next) };
    }
    return ref.current;
  },
  withTiming: (value: unknown) => value,
}));
vi.mock("@expo/ui/swift-ui", () => ({ Button: () => null, Host: () => null, HStack: () => null, Menu: () => null, Spacer: () => null }));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({ accessibilityLabel: vi.fn(), contentShape: vi.fn(), frame: vi.fn(), shapes: { circle: vi.fn() } }));
vi.mock("expo-router", () => ({ useNavigation: () => ({ addListener: () => () => {} }), router: { push: () => {} } }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItem: async (key: string) => link.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void link.storage.set(key, value),
    removeItem: async (key: string) => void link.storage.delete(key),
    getItemSync: (key: string) => link.storage.get(key) ?? null,
    setItemSync: (key: string, value: string) => void link.storage.set(key, value),
    removeItemSync: (key: string) => void link.storage.delete(key),
  },
}));
vi.mock("@/features/connection/ConnectionProvider", async () => {
  const { useMemo } = await import("react");
  return {
    useConnection: () => {
      const command = useMemo(() => (method: string, params?: object, id?: string) =>
        link.command(method, (params ?? {}) as Record<string, unknown>, id), []);
      return {
        pairing: link.pairing,
        aiConsent: link.aiConsent,
        connected: link.connected,
        catalog: { projects: [{ id: "project", name: "Project", path: "/project" }], antes: [], sessions: [],
          host: { owner: "hidden" }, compat: { features: ["shownMode"] } },
        selection: { projectIds: ["project"], anteIds: [] },
        command,
        refresh: async () => {},
      };
    },
  };
});
vi.mock("@/features/connection/nativeLink", () => ({
  hasNativeTranscript: true,
  makeCommandId: () => `id-${++link.serial}`,
  openWatch: async () => 1,
  nextUpdates: () => new Promise(() => {}),
  closeWatch: async () => {},
}));
vi.mock("@/features/connection/AppLock", () => ({ useAppBlocked: () => false }));
vi.mock("@/features/connection/ConnectionNotice", () => ({
  useOffline: () => link.offline,
  PulsingDot: () => null,
}));
vi.mock("@/features/settings/defaultModel", () => ({ useDefaultModel: () => null, useDefaultRuntimeMode: () => null }));
vi.mock("@/features/sessions/TypingPostureFocus", () => ({ TypingPostureFocus: () => null }));
vi.mock("@/features/files/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("@/features/sessions/SessionScreen", () => ({ COMPOSER_INPUT_ID: "composer" }));
vi.mock("@/features/sessions/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/features/sessions/DictationBar", () => ({ DictationBar: () => null }));
vi.mock("@/features/sessions/dictationPermission", () => ({ useMicAccess: () => ({ access: "granted", refresh: () => {} }) }));
vi.mock("@/features/sessions/PixelVoice", () => ({ RecordSprite: () => null }));
vi.mock("@/features/sessions/dictation", () => ({ canDictate: () => false, insertDictation: (text: string) => ({ text, cursor: 0 }) }));
vi.mock("@/features/sessions/attachments", () => ({
  MAX_ATTACHMENTS: 10,
  pickPhotos: async () => [],
  pickFiles: async () => [],
  pasteImage: async () => [],
  watchClipboardImage: () => () => {},
  merge: (existing: object[], added: object[]) => [...existing, ...added],
  isImage: () => false,
  toWire: (attachments: { name: string }[]) => attachments.map(({ name }) => ({ name })),
}));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({ LiquidView: () => null }));
vi.mock("@/ui/theme", () => ({ useColors: () => ({}), useScheme: () => "dark", withAlpha: () => "", themedStyles: (fn: (colors: object) => object) => () => fn({}) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;


/** One phone: a conversation's composer, or a new session's in a project. */
function createPhone(conversation = "c1") {
  const container = document.createElement("div");
  document.body.append(container);
  let root = createRoot(container);
  let workspace = null as unknown as ReturnType<typeof useWorkspace>;
  const state = {
    busy: false, choice: {} as Parameters<ReturnType<typeof useWorkspace>["startSession"]>[2],
    /** Suggested-reply cards in the transcript, by card ID, as an Ante's chat shows them. */
    cards: [] as { card: string; options: string[] }[],
    /** Hears the command ID each card's reply goes out under. */
    replyId: (() => {}) as (id: string, card: string) => void,
  };
  const isStart = conversation.startsWith("project:");
  let draft = null as unknown as Draft;
  let question: ReturnType<typeof useConversation>["question"] = null;
  function Probe() {
    workspace = useWorkspace();
    [draft] = useDraft(conversation);
    question = useConversation(isStart ? null : conversation).question;
    const onSend = (text: string, files: Attachment[], sent: SendReport) => isStart
      ? workspace.startSession(conversation.slice("project:".length), text, state.choice, files, sent).then(() => undefined)
      : workspace.sendMessage(conversation, text, files, { shownMode: "supervised", ...sent });
    // As an Ante's chat wires its suggested replies (app/ante/[anteId].tsx).
    const choose = {
      conversationId: conversation,
      send: (text: string, card: string, onId: (id: string) => void) =>
        workspace.sendMessage(conversation, text, [], { shownMode: "supervised", card, onId: (id) => {
          state.replyId(id, card);
          onId(id);
        } }),
    };
    return (
      <>
        <AnteChoose value={choose}>
          {state.cards.map(({ card, options }) => <AnteChoices key={card} card={card} options={options} />)}
        </AnteChoose>
        <Composer context="Project" branch="main" model="GPT" draftKey={conversation}
          startsWith={isStart ? JSON.stringify(state.choice) : undefined} busy={state.busy} onSend={onSend} />
      </>
    );
  }
  const render = () => act(() => root.render(<WorkspaceProvider><Probe /></WorkspaceProvider>));
  render();
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const buttons = (label: string) => [...container.querySelectorAll<HTMLButtonElement>(`[aria-label="${label}"]`)];
  return {
    container,
    get workspace() { return workspace; },
    /** The draft as the composer has it now: its field, what is being sent and what is kept. */
    get draft() { return draft; },
    /** The question showing, if any. */
    get question() { return question; },
    state,
    render,
    button,
    buttons,
    text: () => container.textContent ?? "",
    field: () => container.querySelector("textarea")!,
    type(text: string) {
      const input = container.querySelector("textarea")!;
      act(() => {
        // Past React's own record of the value, so the same text typed twice is still heard.
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    async press(label: string, index = 0) {
      const target = buttons(label)[index];
      if (!target) throw new Error(`No ${label} button`);
      await act(async () => target.click());
    },
    /** The app closed and opened again: only what was saved is left. `between` runs while it is closed. */
    relaunch(between?: () => void) {
      act(() => root.unmount());
      between?.();
      dropDraftsForTests();
      root = createRoot(container);
      render();
    },
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Lets every queued promise callback run. */
const settle = () => act(async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
});

const ran = (requestId: string) => ({
  requestId, ledger: "completed", inFlight: false, stage: "completed",
  evidence: { found: true, where: "turn", sessionId: null, busy: false, latestTurnIsThis: true, stage: "completed" }, verdict: "ran",
});
const notRun = (requestId: string) => ({ requestId, ledger: "none", inFlight: false, evidence: null, verdict: "notRun" });

function resetLink() {
  link.aiConsent = "agreed";
  link.pairing = { desktop: { fingerprint: "desktop", deviceId: "phone" } };
  link.connected = false;
  link.offline = false;
  link.queues = true;
  link.storage.clear();
  link.serial = 0;
  link.alerts = [];
  link.command = async () => ({});
  dropDraftsForTests();
}

let phone: ReturnType<typeof createPhone>;
/** Every send and start the desktop was asked to run: [method, command ID, text]. */
let asked: [string, string, unknown][];
const lost = () => new Error("Lost reply");

beforeEach(() => {
  resetLink();
  openHost("desktop");
  asked = [];
});
afterEach(() => phone?.unmount());

/** The desktop answers sends with `answer`, and every status check with `status` (or fails it). */
function desktop(answer: (id: string, call: number) => Promise<unknown>, status?: (id: string) => object) {
  link.command = async (method, params, id) => {
    if (method === "command.status") {
      if (!status) throw lost();
      return status(params.requestId as string);
    }
    if (method === "conversation.send" || method === "session.start") {
      asked.push([method, id!, params.text]);
      return answer(id!, asked.length);
    }
    return {};
  };
}

// Finding 1: the retry's success left the first card, whose "Send again" then went under a new ID.
it("drops every copy of a message once a send of it is confirmed, also after a relaunch", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return {};
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  expect(phone.text()).toContain("It may have arrived");
  // Typed again rather than sent from its card: the same message, under the same ID.
  phone.type("Deploy");
  await phone.press("Send");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-1"]);
  expect(phone.button("Send again")).toBeNull();
  expect(phone.text()).not.toContain("may have arrived");
  phone.relaunch();
  expect(phone.button("Send again")).toBeNull();
  expect(phone.text()).not.toContain("Deploy");
});

// Final review 14, F4: it went out, and after a restart its card said "not sent" and offered it under a new ID.
it.each(["c1", "project:project"])("sends nothing when the draft can't keep the message's ID, and the next try goes out once: %s", async (conversation) => {
  desktop(async () => ({ sessionId: "s1" }), notRun);
  const set = link.storage.set.bind(link.storage);
  const full = vi.spyOn(link.storage, "set").mockImplementation((key, value) => {
    if (String(value).includes('"sent":true')) throw new Error("disk is full");
    return set(key, value);
  });
  phone = createPhone(conversation);
  phone.type("Deploy");
  await phone.press("Send");
  full.mockRestore();
  expect(asked).toEqual([]);
  phone.relaunch();
  expect(phone.text()).toContain("Deploy");
  expect(phone.text()).not.toContain("may have arrived");
  await phone.press("Send again");
  expect(asked).toHaveLength(1);
  phone.relaunch();
  expect(phone.text()).not.toContain("Deploy");
});

// Search after final review 14, B3: a refused start went again with whatever was picked by then.
it.each([false, true])("offers a new session's unsent message again only with the settings it was written for (after a relaunch: %s)", async (relaunched) => {
  desktop(async (_id, call) => {
    if (call === 1) throw new LinkError("Refused", "desktop", "refused");
    return { sessionId: "s1" };
  }, notRun);
  phone = createPhone("project:project");
  phone.state.choice = { runtimeMode: "supervised", workspaceMode: "worktree" } as typeof phone.state.choice;
  phone.render();
  phone.type("Deploy");
  await phone.press("Send");
  expect(phone.text()).toContain("Message not sent");
  expect(phone.button("Send again")).toBeTruthy();
  // The screen was left: the picks are gone.
  phone.state.choice = {};
  if (relaunched) phone.relaunch();
  else phone.render();
  expect(phone.button("Send again")).toBeNull();
  expect(phone.text()).toContain("no longer the ones you wrote it with");
  expect(phone.button("Put in message")).toBeTruthy();
  phone.state.choice = { runtimeMode: "supervised", workspaceMode: "worktree" } as typeof phone.state.choice;
  phone.render();
  await phone.press("Send again");
  expect(asked).toHaveLength(2);
  expect(phone.text()).not.toContain("Deploy");
});

// Final review 15, F8.
it("leaves an unsent message alone when the same words start a session with other settings", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw new LinkError("Refused", "desktop", "refused");
    return { sessionId: "s1" };
  }, notRun);
  phone = createPhone("project:project");
  phone.state.choice = { runtimeMode: "supervised" };
  phone.render();
  phone.type("Deploy");
  await phone.press("Send");
  phone.state.choice = {};
  phone.render();
  phone.type("Deploy");
  await phone.press("Send");
  expect(asked).toHaveLength(2);
  expect(phone.draft.kept).toHaveLength(1);
  expect(phone.text()).toContain("no longer the ones you wrote it with");
});

it("offers a damaged draft to be put in the message, never to be sent", () => {
  desktop(async () => ({}));
  link.storage.set(draftKey("desktop", "c1"), "{\"text\":\"Half a reco");
  phone = createPhone();
  expect(phone.text()).toContain("Damaged draft");
  expect(phone.button("Send again")).toBeNull();
  expect(phone.button("Put in message")).toBeTruthy();
});

// Final review 16, F6.
it("keeps the settings an unconfirmed start was written with, also after a try with others", async () => {
  desktop(async () => {
    throw lost();
  });
  phone = createPhone("project:project");
  phone.state.choice = { runtimeMode: "supervised" };
  phone.render();
  phone.type("Deploy");
  await phone.press("Send");
  const first = phone.draft.kept[0].startsWith;
  expect(phone.draft.kept).toMatchObject([{ id: "id-1", outcome: "unconfirmed" }]);
  phone.state.choice = {};
  phone.render();
  await phone.press("Send again");
  // It is not the same command any more, so nothing went out.
  expect(asked).toHaveLength(1);
  act(() => settleKept("desktop", "project:project", "id-1", "notRun"));
  expect(phone.draft.kept).toMatchObject([{ id: null, outcome: "notSent", startsWith: first }]);
  expect(phone.button("Send again")).toBeNull();
  expect(phone.text()).toContain("no longer the ones you wrote it with");
});

it("still sends an unconfirmed message again under its first ID while the phone's storage fails", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return {};
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  const full = vi.spyOn(link.storage, "set").mockImplementation(() => { throw new Error("disk is full"); });
  await phone.press("Send again");
  full.mockRestore();
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-1"]);
  expect(phone.button("Send again")).toBeNull();
});

it("keeps one card, not two, for a message typed again while its first try is unconfirmed", async () => {
  desktop(async () => {
    throw lost();
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  phone.type("Deploy");
  await phone.press("Send");
  expect(phone.buttons("Put in message")).toHaveLength(1);
  expect(new Set(asked.map(([, id]) => id))).toEqual(new Set(["id-1"]));
});

it("drops the card once a status check right after a lost reply finds the message", async () => {
  desktop(async () => {
    throw lost();
  }, ran);
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  expect(phone.button("Send again")).toBeNull();
  expect(phone.text()).not.toContain("Deploy");
});

// Finding 2: a retried start was rebuilt from the screen's current choices, under a new ID.
it("never starts a session again under a new ID after the choices changed", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return { sessionId: "s2" };
  });
  phone = createPhone("project:project");
  phone.state.choice = { worktreePath: "/project/a", model: "m1" };
  phone.render();
  phone.type("Build it");
  await phone.press("Send");
  // Back on the screen, on the project's checkout.
  phone.state.choice = {};
  phone.relaunch();
  await phone.press("Send again");
  expect(asked).toEqual([["session.start", "id-1", "Build it"]]);
  // It can only go back into the field now, and says why.
  expect(phone.button("Send again")).toBeNull();
  expect(phone.button("Put in message")).not.toBeNull();
  expect(phone.text()).toContain("It may have arrived");
});

it("sends a start again under its own ID while the choices are the same", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return { sessionId: "s1" };
  });
  phone = createPhone("project:project");
  phone.state.choice = { worktreePath: "/project/a" };
  phone.render();
  phone.type("Build it");
  await phone.press("Send");
  await phone.press("Send again");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-1"]);
  expect(phone.button("Send again")).toBeNull();
  expect(phone.text()).not.toContain("Build it");
});

// Finding 3: a retry behind a slow change came back as a card after reconciliation said it ran.
it("does not bring a message back that reconciliation found, when its retry is refused later", async () => {
  desktop(async () => {
    throw lost();
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  const change = held<void>();
  act(() => queueChange("desktop", "c1", "model", () => change.promise, {
    newId: () => "change-1", onRefused: () => {}, onFailed: () => {},
  }));
  await phone.press("Send again");
  link.command = async (method, params) => {
    if (method === "command.status") return ran(params.requestId as string);
    throw new Error(`unexpected ${method}`);
  };
  await act(async () => phone.workspace.reconcileNow());
  await act(async () => change.reject(new LinkError("Refused", "desktop", "refused")));
  await settle();
  expect(phone.text()).not.toContain("Deploy");
  phone.relaunch();
  expect(phone.text()).not.toContain("Deploy");
  expect(asked).toHaveLength(1);
});

it("turns a card into not sent when reconciliation finds it never ran, so it can go under a new ID", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return {};
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  link.command = async (method, params, id) => {
    if (method === "command.status") return notRun(params.requestId as string);
    asked.push([method, id!, params.text]);
    return {};
  };
  await act(async () => phone.workspace.reconcileNow());
  // Finding 12: the card follows what the desktop said.
  expect(phone.text()).toContain("Message not sent");
  expect(phone.text()).not.toContain("may have arrived");
  await phone.press("Send again");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-2"]);
  expect(phone.text()).not.toContain("Deploy");
});

// Found by the seeded run below: a check answered after its ID went out again said nothing of that try.
it("does not take a check's never-ran for a try sent again under the same ID while it was asked", async () => {
  desktop(async () => {
    throw lost();
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  const status = held<object>();
  const retry = held<object>();
  let checks = 0;
  link.command = (method, params, id) => {
    // The first check is answered late; the one after the retry is lost.
    if (method === "command.status") return ++checks === 1 ? status.promise : Promise.reject(lost());
    asked.push([method, id!, params.text]);
    return retry.promise;
  };
  let reconciled!: Promise<void>;
  act(() => { reconciled = phone.workspace.reconcileNow(); });
  await settle();
  await phone.press("Send again");
  // Asked before the retry went out: it had not run then.
  await act(async () => {
    status.resolve(notRun("id-1"));
    await reconciled;
  });
  // The retry may have run; its reply is lost, and so is the check after it.
  await act(async () => retry.reject(lost()));
  await settle();
  expect(phone.text()).not.toContain("Message not sent");
  expect(phone.text()).toContain("It may have arrived");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-1"]);
});

// Precheck 3, finding 3: the old check's never-ran came after the retry had finished, and was taken for it.
it("does not take a check's never-ran for a try that went out and finished after it was asked", async () => {
  desktop(async () => {
    throw lost();
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  const status = held<object>();
  const retry = held<object>();
  let checks = 0;
  link.command = (method, params, id) => {
    if (method === "command.status") return ++checks === 1 ? status.promise : Promise.reject(lost());
    asked.push([method, id!, params.text]);
    return retry.promise;
  };
  let reconciled!: Promise<void>;
  act(() => { reconciled = phone.workspace.reconcileNow(); });
  await settle();
  await phone.press("Send again");
  // The retry may have run; its reply is lost, and so is the check after it. Only then the old answer.
  await act(async () => retry.reject(lost()));
  await settle();
  await act(async () => {
    status.resolve(notRun("id-1"));
    await reconciled;
  });
  expect(phone.text()).not.toContain("Message not sent");
  expect(phone.text()).toContain("It may have arrived");
  link.command = async (method, params, id) => {
    if (method === "command.status") throw lost();
    asked.push([method, id!, params.text]);
    return {};
  };
  await phone.press("Send again");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-1", "id-1"]);
});

// Precheck 3, finding 9: a reply that came after the screen stopped waiting for it settled nothing.
it("drops a message whose reply comes after the phone stopped waiting for it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const reply = held<object>();
    desktop(() => reply.promise);
    phone = createPhone();
    phone.type("Deploy");
    await phone.press("Send");
    await act(async () => void vi.advanceTimersByTime(60_000));
    await settle();
    expect(phone.text()).toContain("It may have arrived");
    await act(async () => reply.resolve({}));
    await settle();
    expect(phone.text()).not.toContain("Deploy");
    expect(JSON.parse(link.storage.get(commandIdentityKey("desktop"))!).pending).toEqual({});
    phone.relaunch();
    expect(phone.text()).not.toContain("Deploy");
  } finally {
    vi.useRealTimers();
  }
});

// Precheck 4, finding 5: a refusal that came as late was dropped.
it("says a message was not sent when the desktop refuses it after the phone stopped waiting", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const reply = held<object>();
    desktop((_id, call) => (call === 1 ? reply.promise : Promise.resolve({})));
    phone = createPhone();
    phone.type("Deploy");
    await phone.press("Send");
    await act(async () => void vi.advanceTimersByTime(60_000));
    await settle();
    expect(phone.text()).toContain("It may have arrived");
    await act(async () => reply.reject(new LinkError("Invalid input", "desktop", "invalid")));
    await settle();
    expect(phone.text()).toContain("Message not sent");
    await phone.press("Send again");
    expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-2"]);
  } finally {
    vi.useRealTimers();
  }
});

it("settles a late reply only for the pairing it was sent under", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const reply = held<object>();
    desktop(() => reply.promise);
    phone = createPhone();
    phone.type("Deploy");
    await phone.press("Send");
    await act(async () => void vi.advanceTimersByTime(60_000));
    await settle();
    // Paired again with the same desktop: a new pairing, whose kept message the old reply must not touch.
    openHost("desktop");
    link.pairing = { desktop: { fingerprint: "desktop", deviceId: "phone" } };
    phone.render();
    await act(async () => reply.resolve({}));
    await settle();
    expect(phone.text()).toContain("It may have arrived");
  } finally {
    vi.useRealTimers();
  }
});

// Precheck 3, finding 4: the same reply on another card went under the first card's ID, and was not run.
it("sends the same suggested reply on two cards as two messages, and a card's retry under its own ID", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return {};
  });
  phone = createPhone(anteConversationId("ante"));
  phone.state.cards = [{ card: "first", options: ["Yes"] }, { card: "second", options: ["Yes"] }];
  phone.render();
  await phone.press("Yes", 0);
  await settle();
  await phone.press("Yes", 1);
  await settle();
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-2"]);
  // The app closed: the first card takes a tap again, and goes under its own ID. A typed "Yes" is new.
  phone.relaunch(() => openHost("desktop"));
  await phone.press("Yes", 0);
  await settle();
  phone.type("Yes");
  await phone.press("Send");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-2", "id-1", "id-3"]);
});

it("sends a card's reply again under a new ID once a check finds its first never ran", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return {};
  }, notRun);
  phone = createPhone(anteConversationId("ante"));
  phone.state.cards = [{ card: "first", options: ["Yes"] }];
  phone.render();
  await phone.press("Yes");
  await settle();
  // The check right after the lost reply found it never ran: the card takes a tap again.
  await phone.press("Yes");
  await settle();
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-2"]);
  expect(JSON.parse(link.storage.get(commandIdentityKey("desktop"))!).pending).toEqual({});
});

// Precheck 3, finding 2: a check that found the send only on its way took it as arrived, and dropped it.
it("keeps a message a check finds only on its way, until the desktop says what became of it", async () => {
  const onItsWay = (requestId: string) => ({ requestId, ledger: "dispatched", inFlight: true, evidence: null, verdict: "inProgress" });
  let status: (id: string) => object = onItsWay;
  desktop(async () => {
    throw lost();
  }, (id) => status(id));
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  expect(phone.text()).toContain("It may have arrived");
  await act(async () => phone.workspace.reconcileNow());
  expect(phone.text()).toContain("It may have arrived");
  phone.relaunch();
  expect(phone.text()).toContain("It may have arrived");
  // The window refused it before it ran.
  status = notRun;
  await act(async () => phone.workspace.reconcileNow());
  expect(phone.text()).toContain("Message not sent");
  link.command = async (method, params, id) => {
    asked.push([method, id!, params.text]);
    return {};
  };
  await phone.press("Send again");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-2"]);
  expect(phone.text()).not.toContain("Deploy");
});

// Precheck 4, finding 2: the next message with the same words took the first one's ID, and was never sent.
it("sends the same words again as a new message once a check, or reconciling, finds the first one running", async () => {
  const running = (requestId: string) => ({ requestId, ledger: "dispatched", inFlight: false, stage: "running",
    evidence: { found: true, where: "turn", sessionId: "c1", busy: true, latestTurnIsThis: true, stage: "running" }, verdict: "inProgress" });
  desktop(async (_id, call) => {
    if (call < 3) throw lost();
    return {};
  }, running);
  phone = createPhone();
  phone.type("Continue");
  await phone.press("Send");
  // This one's check fails too; only reconciling finds it.
  const answer = link.command;
  link.command = async (method, params, id) => {
    if (method === "command.status") throw lost();
    return answer(method, params, id);
  };
  phone.type("Continue");
  await phone.press("Send");
  expect(phone.text()).toContain("It may have arrived");
  link.command = answer;
  await act(async () => phone.workspace.reconcileNow());
  expect(phone.text()).not.toContain("Continue");
  phone.type("Continue");
  await phone.press("Send");
  expect(asked.map(([, id]) => id)).toEqual(["id-1", "id-2", "id-3"]);
});

it("drops a message a check finds on the desktop, at any stage", async () => {
  const running = (requestId: string) => ({ requestId, ledger: "dispatched", inFlight: false, stage: "running",
    evidence: { found: true, where: "turn", sessionId: "c1", busy: true, latestTurnIsThis: true, stage: "running" }, verdict: "inProgress" });
  desktop(async () => {
    throw lost();
  }, running);
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  expect(phone.text()).not.toContain("Deploy");
  phone.relaunch();
  expect(phone.text()).not.toContain("Deploy");
});

// Precheck 3, finding 1: typed again behind a slow change, it lost its first ID and ran twice.
it("sends a message typed again as its card would, under its first ID, also while a change goes first", async () => {
  desktop(async () => {
    throw lost();
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  const change = held<void>();
  act(() => queueChange("desktop", "c1", "model", () => change.promise, {
    newId: () => "change-1", onRefused: () => {}, onFailed: () => {},
  }));
  phone.type("Deploy");
  await phone.press("Send");
  // On its way, it may have arrived: closed now, it comes back as such.
  expect(phone.draft.sending).toMatchObject({ id: "id-1", sent: true });
  link.command = async (method, params, id) => {
    if (method === "command.status") return ran(params.requestId as string);
    asked.push([method, id!, params.text]);
    return {};
  };
  await act(async () => phone.workspace.reconcileNow());
  await act(async () => change.resolve());
  await settle();
  expect(asked.map(([, id]) => id)).toEqual(["id-1"]);
  expect(phone.text()).not.toContain("Deploy");
  phone.relaunch();
  expect(phone.text()).not.toContain("Deploy");
});

it("keeps a message typed again on its card when it can't go under its first ID, and sends nothing", async () => {
  desktop(async (_id, call) => {
    if (call === 1) throw lost();
    return { sessionId: "s1" };
  });
  phone = createPhone("project:project");
  phone.state.choice = { worktreePath: "/project/a" };
  phone.render();
  phone.type("Build it");
  await phone.press("Send");
  phone.state.choice = { worktreePath: "/project/b" };
  phone.render();
  phone.type("Build it");
  await phone.press("Send");
  expect(asked.map(([, id]) => id)).toEqual(["id-1"]);
  expect(phone.text()).toContain("Ante can't send it again under its first ID");
  expect(phone.buttons("Put in message")).toHaveLength(1);
});

it("sends a message typed again as a new one beside a card that can't go again as it was", async () => {
  link.storage.set(draftKey("desktop", "c1"), JSON.stringify({ text: "", kept: [{ text: "Deploy", files: 0, outcome: "unconfirmed" }] }));
  desktop(async () => ({}));
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  expect(asked.map(([, id]) => id)).toEqual(["id-1"]);
  // The earlier one, with no ID, may have arrived: it stays.
  expect(phone.text()).toContain("It may have arrived");
});

// Finding 12: the alert said "not sent" while the card said it may have arrived.
it("says the first try may have arrived when only a retry was refused", async () => {
  desktop(async () => {
    throw lost();
  });
  phone = createPhone();
  phone.type("Deploy");
  await phone.press("Send");
  act(() => queueChange("desktop", "c1", "model", () => Promise.reject(new LinkError("Refused", "desktop", "refused")), {
    newId: () => "change-1", onRefused: () => {}, onFailed: () => {},
  }));
  await phone.press("Send again");
  await settle();
  expect(phone.text()).toContain("It may have arrived");
  expect(link.alerts).toHaveLength(1);
  const [title, message] = link.alerts[0]!;
  expect(title).not.toBe("Message not sent");
  expect(message).toContain("may have arrived");
});

// Finding 4: an earlier build's send had no ID, yet its card offered an exact retry.
it("offers no exact retry for an earlier build's send that has no ID", async () => {
  const signature = JSON.stringify(["conversation.send", { conversationId: "c1", text: "Deploy" }]);
  link.storage.set(commandIdentityKey("desktop"), JSON.stringify({
    v: 2, host: "desktop", unknown: {},
    pending: { [inputDigest(signature)]: { id: "old", deviceId: "phone", method: "conversation.send", targetId: "c1", at: 1 } },
  }));
  link.storage.set(draftKey("desktop", "c1"), JSON.stringify({ text: "", sending: { text: "Deploy", files: 0 } }));
  desktop(async () => ({}), ran);
  phone = createPhone();
  await act(async () => phone.workspace.reconcileNow());
  expect(phone.button("Send again")).toBeNull();
  expect(phone.button("Put in message")).not.toBeNull();
  expect(asked).toEqual([]);
});

// Finding 3: the first batch's records were retired before their cards were told.
it("tells each answer's proof before its record is retired, batch by batch", async () => {
  let serial = 0;
  const ledger = createCommandIdentity({ read: () => null, write: () => {} }, "host", () => `r${++serial}`);
  for (let index = 0; index < 3; index++) ledger.begin(`m${index}`, { method: "conversation.send", targetId: "c1" });
  const second = held<object>();
  const proofs: [string, string, boolean][] = [];
  const done = reconcilePending(ledger, ({ requestId }) => requestId === "r3" ? second.promise as Promise<never> : Promise.resolve(ran(requestId) as never),
    2, undefined, undefined, (entry, proof) => proofs.push([entry.id, proof, ledger.pendingEntries().some(([, pending]) => pending.id === entry.id)]));
  await settle();
  expect(proofs).toEqual([["r1", "arrived", true], ["r2", "arrived", true]]);
  second.resolve(notRun("r3"));
  await done;
  expect(proofs.at(-1)).toEqual(["r3", "notRun", true]);
});

// Finding 6: a suggested reply found never to have run kept its card locked.
it("frees a suggested reply's card once reconciliation finds its reply never ran", async () => {
  desktop(async () => {
    throw lost();
  }, notRun);
  phone = createPhone(anteConversationId("ante"));
  const key = replyKey("desktop", anteConversationId("ante"), "card");
  holdReply(key, "Yes");
  await act(async () => {
    await phone.workspace.sendMessage(anteConversationId("ante"), "Yes", [], { onId: (id) => (heldReply(key)!.commandId = id) }).catch(() => undefined);
  });
  expect(heldReply(key)).toBeUndefined();
});

/**
 * A seeded run of what a person and a flaky desktop do, through the real provider, ledger, drafts and
 * composer: sends, the same text typed again, model picks, questions cleared and asked again, answers,
 * suggested replies with the same text on two cards, "Send again", "Put in message", reconnects,
 * reconciles answered out of order across batches (also after a later try finished, or with the send
 * only on its way and then refused), replies that come after the phone stopped waiting, and relaunches.
 * Every step it checks that no text ran twice unless the person sent it again knowing the first
 * arrived, that no text is lost, that nothing still says it may have arrived once the desktop said what
 * became of it, that a card's reply runs once and under its own IDs, and that no question is hidden
 * that was not answered. In the end, with the desktop answering, everything goes.
 * DELIVERY_SEEDS sets how many seeds run (40 by default).
 */
type Request = {
  method: string;
  id: string;
  params: Record<string, unknown>;
  delivered: boolean;
  answer: { ok: true; value: unknown } | { ok: false; error: unknown } | null;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  /** A status check: how many tries had gone out under the ID it asks about when it was asked. */
  triesAtAsk?: number;
  /** The phone may have stopped waiting for it. */
  late?: boolean;
};
const TOKEN = /w\d+x/g;
const SEEDS = Number(process.env.DELIVERY_SEEDS ?? 40);

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("a seeded run of sends, retries, picks and answers against a desktop that misbehaves", () => {
  // Only the phone's own waits: the time it gives a reply, and the save of a draft.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => void vi.useRealTimers());
  it.each(Array.from({ length: SEEDS }, (_, index) => 2000 + index))("seed %i", async (seed) => {
    const random = mulberry32(seed);
    const choose = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
    let wellBehaved = false;
    let network: Request[] = [];
    // The desktop: what each command ID did, and every text it ran, in order.
    const sends = new Map<string, { text: string; ran: boolean }>();
    // Sends whose reply was lost on the way that the desktop's gateway still holds, until a window takes or refuses them.
    const gateway = new Map<string, string>();
    const decide = (id: string) => {
      const text = gateway.get(id)!;
      gateway.delete(id);
      const runs = wellBehaved || random() < 0.5;
      log(`a window ${runs ? "runs" : "refuses"} ${id}`);
      sends.set(id, { text, ran: runs });
      if (runs) executions.push(text);
    };
    const others = new Map<string, { ok: boolean }>();
    const executions: string[] = [];
    // The question the desktop shows, and which answer it took; an answer's success, by its ID.
    let showing: { requestId: number; prompt: string; answeredBy: string | null } | null = null;
    let cleared: { requestId: number; prompt: string } | null = null;
    let phoneSeesQuestion = false;
    const answers = new Map<string, true>();
    // How many tries went out under each send's ID.
    const tries = new Map<string, number>();
    // What the phone was told of each ID: it ran, or it never ran.
    const told = new Set<string>();
    // Every text the person wrote, and how often they sent it again knowing it had arrived.
    const written = new Set<string>();
    const knowingly = new Map<string, number>();
    // Texts put back into the field, and what the person knew of them then.
    const putBack = new Map<string, "arrived" | "notSent" | "unknown">();
    // Suggested-reply cards, two at a time with the same text, and the card each command ID went for.
    const replyCard = new Map<string, string>();
    const failures: string[] = [];
    let serial = 0;
    let question = 0;
    const trace: string[] = [];
    // Printed for a failing seed with DELIVERY_TRACE=1.
    const log = (line: string) => void trace.push(line);

    const ranTimes = (token: string) => executions.filter((text) => text.match(TOKEN)?.includes(token)).length;
    const repliesRan = (card: string) => [...replyCard].filter(([id, of]) => of === card && sends.get(id)?.ran).length;
    const handle = (request: Request) => {
      request.delivered = true;
      log(`desktop gets ${request.method} ${request.id} ${JSON.stringify(request.params.text ?? request.params.requestId ?? "")}`);
      const refusal = () => choose([new LinkError("Refused", "desktop", "refused"), new LinkError("Desktop is busy; try again", "desktop", "unavailable")]);
      if (request.method === "conversation.send") {
        const known = sends.get(request.id);
        if (gateway.has(request.id)) {
          request.answer = { ok: false, error: new LinkError("This message is still being handled", "desktop", "unavailable") };
          return;
        }
        if (known?.ran) {
          request.answer = { ok: true, value: {} };
          return;
        }
        // Not run under this ID yet: as the desktop's ledger allows, a later try under it may run.
        const runs = wellBehaved || random() < 0.7;
        sends.set(request.id, { text: request.params.text as string, ran: runs });
        if (runs) executions.push(request.params.text as string);
        request.answer = runs ? { ok: true, value: {} } : { ok: false, error: refusal() };
      } else if (request.method === "command.status") {
        const id = request.params.requestId as string;
        const evidence = { ...ran(id).evidence, sessionId: "c1" };
        request.answer = { ok: true, value: sends.get(id)?.ran
          // Found: finished, or still running.
          ? random() < 0.7 ? { ...ran(id), evidence } : { ...ran(id), verdict: "inProgress", stage: "running", evidence: { ...evidence, stage: "running" } }
          // A try under it is with the gateway, on its way to a window that may still refuse it.
          : gateway.has(id) || network.some((entry) => entry.method === "conversation.send" && entry.id === id && !entry.delivered)
            ? { requestId: id, ledger: "dispatched", inFlight: true, evidence: null, verdict: "inProgress" }
            : notRun(id) };
      } else if (request.method === "session.answerQuestion") {
        // A command ID the desktop has seen answers as it did; another answers the question shown, once.
        if (answers.has(request.id)) request.answer = { ok: true, value: {} };
        else if (showing && showing.requestId === request.params.requestId && !showing.answeredBy) {
          showing.answeredBy = request.id;
          answers.set(request.id, true);
          request.answer = { ok: true, value: {} };
        } else request.answer = { ok: false, error: new LinkError("This question was already answered", "desktop", "refused") };
      } else {
        const known = others.get(request.id);
        const ok = known?.ok ?? (wellBehaved || random() < 0.75);
        others.set(request.id, { ok });
        request.answer = ok ? { ok: true, value: {} } : { ok: false, error: refusal() };
      }
    };
    const settleRequest = (request: Request, lost: boolean) => {
      network = network.filter((entry) => entry !== request);
      log(`phone hears ${request.method} ${request.id}: ${lost || !request.answer ? "lost" : request.answer.ok ? JSON.stringify(request.answer.value).slice(0, 60) : String(request.answer.error)}`);
      if (lost || !request.answer) {
        if (!wellBehaved && request.method === "conversation.send" && !request.delivered && !sends.has(request.id) && random() < 0.4)
          gateway.set(request.id, request.params.text as string);
        request.reject(new LinkError("connection lost: timed out", "link", null));
        return;
      }
      if (request.answer.ok) {
        if (request.method === "conversation.send") told.add(request.id);
        if (request.method === "command.status") {
          const about = request.params.requestId as string;
          const { verdict, evidence } = request.answer.value as { verdict: string; evidence: { found?: boolean } | null };
          // Unless that ID is on its way again; and a never-ran only if no try went out under it since it was asked.
          const onItsWay = network.some((entry) => entry.method === "conversation.send" && entry.id === about);
          if (!request.late && !onItsWay && (evidence?.found || (verdict === "notRun" && (tries.get(about) ?? 0) === request.triesAtAsk))) told.add(about);
        }
        request.resolve(request.answer.value);
      } else request.reject(request.answer.error);
    };
    link.command = (method, params, id) => {
      if (!["conversation.send", "command.status", "session.configure", "session.answerQuestion"].includes(method)) return Promise.resolve({});
      if (method === "conversation.send") {
        tries.set(id!, (tries.get(id!) ?? 0) + 1);
        // What the phone was told was of the tries before this one.
        told.delete(id!);
      }
      return new Promise((resolve, reject) => {
        network.push({ method, id: id ?? `status-${++serial}`, params, delivered: false, answer: null, resolve, reject,
          ...(method === "command.status" ? { triesAtAsk: tries.get(params.requestId as string) ?? 0 } : {}) });
      });
    };

    phone = createPhone();
    phone.state.replyId = (id, card) => {
      const was = replyCard.get(id);
      if (was && was !== card) failures.push(`${id} went for card ${was} and for card ${card}`);
      replyCard.set(id, card);
    };
    const field = () => phone.field().value;
    const check = (when: string) => {
      for (const token of written) {
        const times = ranTimes(token);
        if (times > 1 + (knowingly.get(token) ?? 0)) failures.push(`${when}: ${token} ran ${times} times`);
        const { draft } = phone;
        const kept = [...draft.kept.map((message) => message.text), draft.sending?.text ?? "", field()].join(" ");
        if (!times && !kept.match(TOKEN)?.includes(token)) failures.push(`${when}: ${token} was lost`);
      }
      for (const message of phone.draft.kept) {
        if (message.outcome === "unconfirmed" && message.id && told.has(message.id))
          failures.push(`${when}: ${message.text} still may have arrived, though the desktop said what became of ${message.id}`);
        // Sent again from its card, it would run once more than the person knows of.
        if (message.outcome === "notSent" && (message.text.match(TOKEN) ?? []).some((token) => ranTimes(token) > (knowingly.get(token) ?? 0)))
          failures.push(`${when}: ${message.text} says it was not sent, but it ran`);
      }
      const sending = phone.draft.sending;
      if (sending?.id && told.has(sending.id) && !network.some((request) => request.id === sending.id))
        failures.push(`${when}: ${sending.text} is still being sent under ${sending.id}, which the desktop told of`);
      for (const { card } of phone.state.cards)
        if (repliesRan(card) > 1) failures.push(`${when}: the reply on card ${card} ran ${repliesRan(card)} times`);
      if (showing && !showing.answeredBy && phoneSeesQuestion && !phone.question)
        failures.push(`${when}: question ${showing.requestId} is hidden, though the desktop took no answer to it`);
    };
    // What the person knows of a text they put back: the conversation has it, or the card said it wasn't sent.
    const knows = (token: string) => (ranTimes(token) ? "arrived" : putBack.get(token) ?? "fresh");
    const send = async () => {
      const tokens = field().match(TOKEN) ?? [];
      if (!tokens.length || tokens.some((token) => knows(token) === "unknown")) return;
      if (!phone.button("Send")) return;
      for (const token of tokens) if (knows(token) === "arrived") knowingly.set(token, (knowingly.get(token) ?? 0) + 1);
      for (const token of tokens) putBack.delete(token);
      log(`person sends ${JSON.stringify(field())} knowing ${JSON.stringify(tokens.map(knows))}`);
      await phone.press("Send");
    };
    // Sent again as the card says: what may have arrived under its ID, what was not sent under a new one.
    const sendAgain = async (message: Draft["kept"][number], button: HTMLButtonElement) => {
      log(`person sends again ${JSON.stringify(message.text)} (${message.outcome} ${message.id})`);
      await act(async () => button.click());
    };
    // A suggested reply, tapped on its card: the cards with the same text are told apart by their order.
    const tapReply = async (card: string) => {
      const { cards } = phone.state;
      const option = cards.find((entry) => entry.card === card)!.options[0]!;
      const index = cards.filter((entry) => entry.options[0] === option).findIndex((entry) => entry.card === card);
      const target = phone.buttons(option)[index];
      // Its reply in the conversation, the card shows it chosen, also after a relaunch.
      if (!target || target.disabled || repliesRan(card)) return;
      log(`person taps ${JSON.stringify(option)} on card ${card}`);
      await act(async () => target.click());
    };
    const showQuestion = () => {
      phoneSeesQuestion = true;
      act(() => phone.workspace.nativeTranscriptStatus("c1", {
        busy: true, error: null, hasTurns: true, userCount: 1, pendingId: null,
        question: showing && {
          requestId: showing.requestId,
          questions: [{ id: "q", prompt: showing.prompt, multiSelect: false, allowCustom: false, options: [{ id: "a", label: "A" }] }],
        },
      }));
    };
    const step = async () => {
      const move = random();
      const kept = phone.draft.kept;
      if (move < 0.14) {
        const token = `w${++serial}x`;
        written.add(token);
        phone.type(field() ? `${field()} ${token}` : token);
        await send();
      } else if (move < 0.2 && kept.length && !field() && !phone.draft.sending) {
        // The same text typed again, by hand, and sent, while its card is there.
        phone.type(choose(kept).text);
        log(`person types a card's text again: ${JSON.stringify(field())}`);
        await phone.press("Send");
      } else if (move < 0.3 && kept.length) {
        const message = choose(kept);
        const button = phone.buttons("Send again").find((target) => target.closest("div")?.parentElement?.textContent?.includes(message.text));
        if (button && !button.disabled) await sendAgain(message, button);
      } else if (move < 0.36 && kept.length) {
        const message = choose(kept);
        const target = [...phone.container.querySelectorAll<HTMLButtonElement>('[aria-label="Put in message"]')]
          .find((button) => button.closest("div")?.parentElement?.textContent?.includes(message.text));
        if (target) {
          for (const token of message.text.match(TOKEN) ?? [])
            putBack.set(token, message.outcome === "notSent" ? "notSent" : ranTimes(token) ? "arrived" : "unknown");
          await act(async () => target.click());
        }
      } else if (move < 0.38) await send();
      else if (move < 0.4 && phone.state.cards.length) await tapReply(choose(phone.state.cards).card);
      else if (move < 0.45) {
        act(() => queueChange("desktop", "c1", "model", (id) => phone.workspace.configureSession("c1", { harness: "codex", model: choose(["a", "b"]) }, id), {
          newId: () => `change-${++serial}`, onRefused: () => {}, onFailed: () => {},
        }));
      } else if (move < 0.5) {
        const what = random();
        // A new question, or the one shown gone, or the one gone asked again in the same words.
        if (what < 0.45) showing = { requestId: ++question, prompt: `Which ${question}?`, answeredBy: null };
        else if (what < 0.75) {
          if (showing) cleared = showing;
          showing = null;
        } else if (cleared && !showing) showing = { ...cleared, answeredBy: null };
        log(`desktop shows ${JSON.stringify(showing)}`);
        showQuestion();
      } else if (move < 0.54 && phone.question) {
        const { requestId, displayId } = phone.question;
        act(() => {
          void phone.workspace.answerQuestion("c1", requestId, { kind: "answered", answers: { q: ["a"] } }, displayId).catch(() => undefined);
        });
      } else if (move < 0.58) {
        link.connected = !link.connected;
        phone.render();
      } else if (move < 0.62) {
        await act(async () => {
          void phone.workspace.reconcileNow();
        });
      } else if (move < 0.65) {
        // Closed and opened again: what was on its way never answers this run.
        network = [];
        phoneSeesQuestion = false;
        // A new run: what the last one still had on its way can't write for this one.
        phone.relaunch(() => openHost("desktop"));
      } else if (move < 0.67 && !phone.draft.sending && !field()) {
        // A burst on a bad link: messages whose replies, and the checks after them, are lost,
        // so a later reconcile asks about more of them than fit in one batch.
        for (let count = 0; count < 6 + Math.floor(random() * 6); count++) {
          const token = `w${++serial}x`;
          written.add(token);
          phone.type(token);
          await phone.press("Send");
          await settle();
          for (const request of network.filter((entry) => entry.method === "conversation.send" || entry.method === "session.configure")) {
            if (random() < 0.5) handle(request);
            settleRequest(request, true);
          }
          await settle();
          for (const request of network.filter((entry) => entry.method === "command.status")) settleRequest(request, true);
          await settle();
          if (phone.draft.sending || field()) break;
        }
        log(`burst of lost sends`);
      } else if (move < 0.69) {
        // The phone stops waiting for what is on its way; the replies may still come.
        log(`time passes`);
        for (const request of network) request.late = true;
        await act(async () => void vi.advanceTimersByTime(60_000));
      } else if (move < 0.71 && phone.state.cards.length < 6) {
        // The agent offers a reply, the same on two cards.
        const option = `Yes r${++serial}x`;
        phone.state.cards = [...phone.state.cards, { card: `a${serial}`, options: [option] }, { card: `b${serial}`, options: [option] }];
        phone.render();
      } else if (gateway.size && move < 0.74) decide(choose([...gateway.keys()]));
      else if (network.length) {
        const request = choose(network);
        const what = random();
        if (!request.delivered && what < 0.5) handle(request);
        else settleRequest(request, what > 0.85);
      }
      await settle();
      log(`step ${move.toFixed(3)} field=${JSON.stringify(field())} sending=${JSON.stringify(phone.draft.sending && [phone.draft.sending.text, phone.draft.sending.id, phone.draft.sending.sent])} kept=${JSON.stringify(phone.draft.kept.map((m) => [m.text, m.id, m.outcome]))}`);
      check(`step ${move.toFixed(3)}`);
    };

    for (let index = 0; index < 300 && !failures.length; index++) await step();

    // From here the desktop answers everything: whatever is left can be sent.
    wellBehaved = true;
    const drain = async () => {
      for (const id of [...gateway.keys()]) decide(id);
      for (let round = 0; round < 40 && network.length; round++) {
        for (const request of [...network]) {
          if (!request.delivered) handle(request);
          settleRequest(request, false);
        }
        await settle();
      }
    };
    for (let round = 0; round < 80 && !failures.length; round++) {
      await drain();
      link.connected = true;
      phone.render();
      await act(async () => {
        const reconciled = phone.workspace.reconcileNow();
        await settle();
        await drain();
        await reconciled;
      });
      await drain();
      check(`end ${round}`);
      // Checked: anything put back that the conversation doesn't have was not sent, as nothing is on its way.
      for (const [token, known] of putBack) if (known === "unknown") putBack.set(token, ranTimes(token) ? "arrived" : "notSent");
      const message = phone.draft.kept.at(-1);
      if (message && !phone.draft.sending) {
        const again = phone.buttons("Send again")[0];
        const tokens = message.text.match(TOKEN) ?? [];
        if (tokens.every((token) => ranTimes(token))) {
          // Checked: it is all in the conversation already, so it goes no further.
          log(`person at the end: drops ${JSON.stringify(message.text)}, which ran`);
          const before = field();
          await phone.press("Put in message");
          phone.type(before);
        } else if (again && !again.disabled) await sendAgain(message, again);
        else {
          for (const token of tokens) putBack.set(token, ranTimes(token) ? "arrived" : "notSent");
          log(`person at the end: puts ${JSON.stringify(message.text)} in the message`);
          await phone.press("Put in message");
        }
      }
      // A card whose reply did not run takes a tap again.
      for (const { card } of phone.state.cards) if (!repliesRan(card)) await tapReply(card);
      await drain();
      await send();
      await drain();
      check(`end ${round}`);
      if (!phone.draft.kept.length && !field() && !phone.draft.sending && phone.state.cards.every(({ card }) => repliesRan(card))) break;
    }
    if (failures.length && process.env.DELIVERY_TRACE) console.log(trace.join("\n"));
    expect(failures).toEqual([]);
    expect(phone.draft.kept).toEqual([]);
    expect(field()).toBe("");
    for (const token of written) expect(ranTimes(token), token).toBeGreaterThan(0);
    for (const { card } of phone.state.cards) expect(repliesRan(card), card).toBe(1);
  });
});

it.each([null, "declined"] as const)("keeps a request local until an explicit retry after agreement (%s)", async consent => {
  desktop(async () => ({}));
  link.aiConsent = consent;
  phone = createPhone();
  phone.type("Update the heading");
  await phone.press("Send");
  expect(asked).toEqual([]);
  expect(link.serial).toBe(0);
  expect(phone.field().value).toBe("Update the heading");
  expect(phone.button("Send again")).toBeNull();

  link.aiConsent = "agreed";
  phone.render();
  await settle();
  expect(asked).toEqual([]);
  await phone.press("Send");
  expect(asked).toEqual([["conversation.send", "id-1", "Update the heading"]]);
  expect(phone.field().value).toBe("");

  link.aiConsent = "declined";
  phone.render();
  phone.type("Another change");
  await phone.press("Send");
  expect(asked).toHaveLength(1);
  expect(link.serial).toBe(1);
  expect(phone.field().value).toBe("Another change");
});
