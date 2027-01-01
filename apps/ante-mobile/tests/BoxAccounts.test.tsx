import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { linkErrorFrom } from "@/features/connection/linkError";
import { BoxAccounts } from "@/features/settings/BoxAccounts";

type Reply = { resolve: (value: unknown) => void; reject: (reason: unknown) => void };
const box = vi.hoisted(() => ({
  capabilities: ["boxAuth", "boxApiKeys"],
  calls: [] as { method: string; params: Record<string, unknown> }[],
  replies: new Map<string, Reply[]>(),
  listeners: new Set<(state: string) => void>(),
  openURL: vi.fn(async (_url: string) => {}),
  readClipboard: vi.fn(),
}));
function next(method: string) {
  return box.replies.get(method)!.shift()!;
}

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      box.listeners.add(listener);
      return { remove: () => box.listeners.delete(listener) };
    },
  },
  Image: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => <span onClick={onPress}>{children}</span>,
  Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityState }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean;
    accessibilityLabel?: string; accessibilityState?: { selected?: boolean };
  }) => (
    <button disabled={disabled} aria-label={accessibilityLabel} aria-selected={accessibilityState?.selected}
      onClick={onPress}>{children}</button>
  ),
  // Like React Native, a field that isn't editable ignores typing.
  TextInput: ({ accessibilityLabel, value, onChangeText, secureTextEntry, editable = true }: {
    accessibilityLabel: string; value: string; onChangeText: (t: string) => void; secureTextEntry?: boolean; editable?: boolean;
  }) => (
    <input aria-label={accessibilityLabel} type={secureTextEntry ? "password" : "text"} readOnly={!editable}
      value={value} onChange={(e) => editable && onChangeText(e.target.value)} />
  ),
}));
vi.mock("expo-linking", () => ({ openURL: box.openURL }));
vi.mock("expo-clipboard", () => ({ getStringAsync: box.readClipboard }));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), useColors: () => ({}) }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ connected: true, catalog: { capabilities: box.capabilities } }),
}));
vi.mock("@/features/connection/nativeLink", () => ({
  request: (_pairing: unknown, method: string, params: Record<string, unknown> = {}) => {
    box.calls.push({ method, params });
    return new Promise((resolve, reject) => {
      const queue = box.replies.get(method) ?? [];
      queue.push({ resolve, reject });
      box.replies.set(method, queue);
    });
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  box.capabilities = ["boxAuth", "boxApiKeys"];
  box.calls.length = 0;
  box.replies.clear();
  container = document.createElement("div");
  root = createRoot(container);
  box.openURL.mockClear();
  box.readClipboard.mockClear();
  const pairing = {
    desktop: { name: "Studio Box", fingerprint: "fixture", deviceId: "test", addresses: [] },
    identity: { certificate: "fixture", privateKey: "fixture" },
  };
  act(() => root.render(<BoxAccounts pairing={pairing} />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

const button = (text: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith(text))!;
function checkSaved(title: string, detail: string, action: "Selected" | "Use") {
  const row = container.querySelector(`button[aria-label="${title} · ${detail}, ${action}"]`);
  expect(row, `${title} · ${detail}, ${action}`).not.toBeNull();
  expect([...row!.querySelectorAll("span")].map(part => part.textContent)).toEqual([title, detail, action]);
}
const cancels = () => box.calls.filter((c) => c.method === "boxAuth.cancel");
async function settle(method: string, value: unknown) {
  await act(async () => next(method).resolve(value));
}
function type(label: string, text: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    set.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function openFlow() {
  act(() => button("Anthropic").click());
  act(() => button("Continue with Anthropic").click());
  await settle("boxAuth.begin", { id: "flow-1", url: "https://claude.com/cai/oauth/authorize?state=s" });
  type("Redirect address", "http://localhost:1455/callback?code=c&state=s");
}

it("explains the redirect before launch and counts browser time without reading the clipboard", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null });
  act(() => button("Anthropic").click());
  expect(container.textContent).toContain("Studio Box");
  expect(container.textContent).toContain("localhost:1455");
  expect(container.textContent).toContain("page may not load");
  expect(container.textContent).toContain("five minutes");
  expect(box.openURL).not.toHaveBeenCalled();
  act(() => button("Continue with Anthropic").click());
  const url = "https://claude.com/cai/oauth/authorize?state=s";
  await settle("boxAuth.begin", { id: "flow-1", url });
  expect(box.openURL).toHaveBeenCalledWith(url);
  expect(container.textContent).toContain("5:00 remaining");
  // A suspended JS runtime gets no timer ticks while the browser is open.
  vi.setSystemTime(Date.now() + 126_000);
  act(() => box.listeners.forEach((listener) => listener("active")));
  expect(container.textContent).toContain("2:54 remaining");
  expect(container.textContent).toContain("Studio Box");
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Redirect address"]')!;
  expect(input.type).toBe("password");
  expect(input.value).toBe("");
  expect(box.readClipboard).not.toHaveBeenCalled();
  await act(async () => {
    [...container.querySelectorAll("span")].find((s) => s.textContent === "Reopen sign-in page")!.click();
  });
  expect(box.openURL).toHaveBeenCalledTimes(2);
  act(() => vi.advanceTimersByTime(173_000));
  expect(container.textContent).toContain("0:01 remaining");
  act(() => vi.advanceTimersByTime(1000));
  expect(container.textContent).toContain("Sign-in expired");
  expect(container.contains(input)).toBe(false);
  expect(cancels()).toEqual([{ method: "boxAuth.cancel", params: { id: "flow-1" } }]);
  expect(box.listeners.size).toBe(0);
});

it("rejects an expired paste even before the first foreground tick", async () => {
  await openFlow();
  vi.setSystemTime(Date.now() + 300_000);
  await act(async () => button("Finish sign-in").click());
  expect(container.textContent).toContain("Sign-in expired");
  expect(cancels()).toHaveLength(1);
  expect(box.calls.some((call) => call.method === "boxAuth.finish")).toBe(false);
});

it("requires the OpenAI callback path and lets Cancel discard the masked paste", async () => {
  act(() => button("OpenAI").click());
  act(() => button("Continue with OpenAI").click());
  await settle("boxAuth.begin", { id: "openai-1", url: "https://auth.openai.com/oauth/authorize?state=s" });
  type("Redirect address", "http://localhost:1455/callback?code=c&state=s");
  await act(async () => button("Finish sign-in").click());
  expect(container.textContent).toContain("Paste the full address");
  expect(box.calls.some((call) => call.method === "boxAuth.finish")).toBe(false);
  act(() => button("Cancel").click());
  expect(container.querySelector("input")).toBeNull();
  expect(cancels()).toEqual([{ method: "boxAuth.cancel", params: { id: "openai-1" } }]);
  expect(box.listeners.size).toBe(0);
});

it("refuses to launch another provider’s authorization page", async () => {
  act(() => button("Anthropic").click());
  act(() => button("Continue with Anthropic").click());
  await settle("boxAuth.begin", { id: "wrong", url: "https://auth.openai.com/oauth/authorize?state=s" });
  expect(box.openURL).not.toHaveBeenCalled();
  expect(cancels()).toEqual([{ method: "boxAuth.cancel", params: { id: "wrong" } }]);
});

it("shows an error instead of crashing on a malformed accounts reply", async () => {
  await settle("boxAuth.list", { accounts: null });
  expect(container.textContent).toContain("Couldn’t load accounts");
});

it("asks for an API key at once where the Box offers no account sign-in, and keeps both elsewhere", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null, signIn: ["antix"] });
  for (const title of ["Anthropic", "OpenAI"]) {
    act(() => button(title).click());
    expect(button("Subscription")).toBeUndefined();
    expect(container.textContent).not.toContain("subscription");
    expect(container.textContent).not.toContain("localhost:1455");
    type("Provider API key", "synthetic-key");
    await act(async () => button("Save API key").click());
    expect(box.calls.at(-1)).toEqual({ method: "boxAuth.addKey", params: { name: title.toLowerCase(), key: "synthetic-key" } });
    // This reply doesn't repeat the sign-ins; the next provider still opens on its key.
    await settle("boxAuth.addKey", { accounts: [`secret:${title.toLowerCase()}`], selected: null });
  }
  act(() => button("Antix").click());
  expect(container.textContent).toContain("Sign in to Antix.");
  expect(button("Subscription")).toBeUndefined();
  expect(button("API key")).toBeUndefined();
  expect(button("Continue with Antix").disabled).toBe(false);
});

it.each([["OpenAI", "ChatGPT"], ["Anthropic", "Claude"]])(
  "distinguishes %s subscriptions from API keys before the user continues",
  async (provider, plan) => {
    await settle("boxAuth.list", { accounts: [], selected: null, signIn: [provider.toLowerCase()] });
    act(() => button(provider).click());
    expect(button("Subscription").getAttribute("aria-selected")).toBe("true");
    expect(button("API key").getAttribute("aria-selected")).toBe("false");
    expect(container.textContent).toContain(`Sign in with your ${plan} subscription.`);
    act(() => button("API key").click());
    expect(button("Subscription").getAttribute("aria-selected")).toBe("false");
    expect(button("API key").getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain(`Use your ${provider} API key.`);
    expect(container.textContent).not.toContain(`${plan} subscription`);
    act(() => button("Subscription").click());
    expect(button(`Continue with ${provider}`)).toBeDefined();
    expect(box.calls.map(call => call.method)).toEqual(["boxAuth.list"]);
    expect(box.openURL).not.toHaveBeenCalled();
  },
);

it("distinguishes saved methods, names and selection in the visible rows and their accessible labels", async () => {
  const longTag = "a".repeat(64);
  await settle("boxAuth.list", {
    accounts: ["openai/work", "secret:openai/work", "anthropic", "secret:anthropic", "antix/" + longTag],
    selected: "openai/work",
  });
  checkSaved("OpenAI", "Subscription · work", "Selected");
  checkSaved("OpenAI", "API key · work", "Use");
  checkSaved("Anthropic", "Subscription", "Use");
  checkSaved("Anthropic", "API key", "Use");
  checkSaved("Antix", "Sign-in · " + longTag, "Use");
  expect(box.calls.map(call => call.method)).toEqual(["boxAuth.list"]);
});

it("identifies subscription access when the Box offers sign-in alone", async () => {
  box.capabilities = ["boxAuth"];
  await settle("boxAuth.list", { accounts: [], selected: null });
  act(() => button("OpenAI").click());
  expect(container.textContent).toContain("Sign in with your ChatGPT subscription.");
  expect(button("Continue with OpenAI")).toBeDefined();
  expect(button("API key")).toBeUndefined();
  expect(container.querySelector('[aria-label="Provider API key"]')).toBeNull();
  expect(box.openURL).not.toHaveBeenCalled();
});

it("offers both ways on an older Box that doesn’t list its sign-ins", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null });
  act(() => button("Anthropic").click());
  expect(button("Subscription")).toBeDefined();
  expect(button("API key")).toBeDefined();
  expect(button("Continue with Anthropic")).toBeDefined();
});

it("shows why the Box refused a sign-in, and keeps link failures generic", async () => {
  act(() => button("Anthropic").click());
  const reason = "This Box does not offer Anthropic account sign-in. Add an Anthropic API key instead.";
  act(() => button("Continue with Anthropic").click());
  await act(async () => next("boxAuth.begin").reject(linkErrorFrom({ error: reason, origin: "desktop", code: "refused" })));
  expect(container.textContent).toContain(reason);
  expect(container.textContent).not.toContain("Check your connection");
  act(() => button("Continue with Anthropic").click());
  await act(async () => next("boxAuth.begin").reject(linkErrorFrom({ error: "secret detail", origin: "link" })));
  expect(container.textContent).toContain("Check your connection");
  expect(container.textContent).not.toContain("secret detail");
});

it("never cancels a flow that Finish has taken, even if the timer fires or the screen closes", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null });
  await openFlow();
  act(() => button("Finish sign-in").click());
  act(() => vi.advanceTimersByTime(300_000));
  await settle("boxAuth.finish", { accounts: ["anthropic"], selected: "anthropic" });
  act(() => root.unmount());
  expect(cancels()).toEqual([]);
  root = createRoot(container);
});

it("cancels an open flow when the user leaves it", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null });
  await openFlow();
  act(() => root.unmount());
  expect(cancels()).toEqual([{ method: "boxAuth.cancel", params: { id: "flow-1" } }]);
  root = createRoot(container);
});

it("keeps a newer sign-in result when an older list reply arrives late", async () => {
  await openFlow();
  act(() => button("Finish sign-in").click());
  await settle("boxAuth.finish", { accounts: ["anthropic"], selected: "anthropic" });
  await settle("boxAuth.list", { accounts: [], selected: null });
  checkSaved("Anthropic", "Subscription", "Selected");
});

it("sends a named OpenAI key only to the Box and shows its reference", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null });
  act(() => button("OpenAI").click());
  act(() => button("API key").click());
  expect(container.textContent).toContain("Studio Box");
  expect(container.textContent).not.toContain("localhost");
  type("Provider API key", "fixture");
  type("Account label", "work");
  act(() => button("Save API key").click());
  expect(box.calls.at(-1)).toEqual({ method: "boxAuth.addKey", params: { name: "openai/work", key: "fixture" } });
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Provider API key"]')?.value).toBe("");
  await settle("boxAuth.addKey", { accounts: ["secret:openai/work"], selected: "secret:openai/work" });
  checkSaved("OpenAI", "API key · work", "Selected");
});

it("shows why the Box refused a key, and keeps link failures generic", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null });
  expect(container.textContent).toContain("sent to the provider you choose");
  act(() => button("OpenAI").click());
  act(() => button("API key").click());
  for (const [response, shown] of [
    [{ error: "Quota exceeded", origin: "desktop", code: "refused" }, "The key wasn’t saved. Quota exceeded"],
    [{ error: "socket 0x1f closed", origin: "link" }, "Couldn’t connect this provider"],
  ] as const) {
    type("Provider API key", "fixture");
    act(() => button("Save API key").click());
    await act(async () => next("boxAuth.addKey").reject(linkErrorFrom(response)));
    expect(container.textContent).toContain(shown);
    expect(container.textContent).not.toContain("socket");
  }
});

it("keeps the label it is saving while the key is being saved", async () => {
  await settle("boxAuth.list", { accounts: [], selected: null });
  act(() => button("OpenAI").click());
  act(() => button("API key").click());
  type("Provider API key", "fixture");
  type("Account label", "work");
  act(() => button("Save API key").click());
  const label = container.querySelector<HTMLInputElement>('input[aria-label="Account label"]')!;
  expect(label.readOnly).toBe(true);
  type("Account label", "home");
  expect(label.value).toBe("work");
  expect(box.calls.at(-1)).toEqual({ method: "boxAuth.addKey", params: { name: "openai/work", key: "fixture" } });
  await settle("boxAuth.addKey", { accounts: ["secret:openai/work"], selected: "secret:openai/work" });
  checkSaved("OpenAI", "API key · work", "Selected");
  expect(container.textContent).not.toContain("home");
});
