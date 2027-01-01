// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AlertsTab } from "./AlertsTab";
import { MarketsSettings } from "./MarketsSettings";

const invoke = vi.hoisted(() => vi.fn());
const ask = vi.hoisted(() => vi.fn(async (_question: string, _options?: unknown) => true));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, message: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

const events = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: () => void) => {
    events.set(name, handler);
    return () => events.delete(name);
  },
}));

let container: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const text = () => container.textContent ?? "";
const byText = (selector: string, label: string) =>
  Array.from(container.querySelectorAll(selector)).find((el) => el.textContent?.trim() === label) as
    | HTMLElement
    | undefined;
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await flush();
};
function type(el: Element | null, value: string) {
  const input = el as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("adds an alert, saves it through Rust, and shows the test result", async () => {
  let stored: unknown[] = [];
  invoke.mockImplementation(async (command: string, payload?: { change: { rule: unknown } }) => {
    if (command === "markets_alerts_load") return { schemaVersion: 1, rules: stored };
    if (command === "markets_alerts_change") {
      stored = [payload!.change.rule];
      return { schemaVersion: 1, rules: stored };
    }
    if (command === "markets_alerts_test") {
      const id = (stored[0] as { id: string }).id;
      stored = stored.map((rule) => ({ ...(rule as object), armed: false, lastFiredAt: 1, lastCheckedAt: 1 }));
      return [{ id, outcome: "fired", error: null }];
    }
    throw new Error(`unexpected ${command}`);
  });
  await act(async () => root.render(createElement(AlertsTab, { defaultCoin: "BTC" })));
  await flush();
  expect(text()).toContain("No alerts yet");
  await click(byText("button", "Add alert"));
  expect((container.querySelector('input[placeholder="BTC"]') as HTMLInputElement).value).toBe("BTC");
  type(container.querySelector('input[inputmode="decimal"]'), "97000");
  await click(byText("button", "Add"));
  const saved = invoke.mock.calls.find(([c]) => c === "markets_alerts_change")![1] as { change: { kind: string; rule: Record<string, unknown> } };
  expect(saved.change.kind).toBe("add");
  expect(saved.change.rule).toMatchObject({ kind: "priceAbove", coin: "BTC", threshold: 97000, enabled: true });
  expect(text()).toContain("BTC above 97,000");
  await click(byText("button", "Test alerts now"));
  expect(text()).toContain("test: fired");
  expect(text()).toContain("Fired — re-arms after it clears");
});

it("names builder and k markets by their label in rule rows", async () => {
  const rule = (id: string, coin: string) => ({
    id, kind: "priceAbove", coin, threshold: 400, enabled: true, armed: true, lastFiredAt: null, lastCheckedAt: null, lastError: null,
  });
  invoke.mockImplementation(async (command: string) => {
    if (command === "markets_alerts_load") return { schemaVersion: 1, rules: [rule("a", "xyz:TSLA"), rule("b", "kPEPE")] };
    throw new Error(`unexpected ${command}`);
  });
  await act(async () => root.render(createElement(AlertsTab, {})));
  await flush();
  expect(text()).toContain("TSLA above 400");
  expect(text()).toContain("PEPE ×1000 above 400");
  expect(text()).not.toContain("xyz:");
  expect(text()).not.toContain("kPEPE");
  expect(container.querySelector('input[aria-label="Enable TSLA above 400"]')).toBeTruthy();
});

it("shows a pause set from the menu bar and resumes it", async () => {
  let paused = true;
  const rule = { id: "a", kind: "priceAbove", coin: "BTC", threshold: 1, enabled: true };
  invoke.mockImplementation(async (command: string, payload?: { paused: boolean }) => {
    if (command === "markets_alerts_load") return { schemaVersion: 1, rules: [rule], alertsPaused: paused };
    if (command === "markets_alerts_set_paused") {
      paused = payload!.paused;
      return { schemaVersion: 1, rules: [rule], alertsPaused: paused };
    }
    throw new Error(`unexpected ${command}`);
  });
  await act(async () => root.render(createElement(AlertsTab, {})));
  await flush();
  expect(container.querySelector("[data-alerts-paused]")).toBeTruthy();
  expect(byText("button", "Test alerts now")!.hasAttribute("disabled")).toBe(true);
  await click(byText("button", "Resume alerts"));
  expect(invoke).toHaveBeenCalledWith("markets_alerts_set_paused", { paused: false });
  expect(container.querySelector("[data-alerts-paused]")).toBeNull();
  expect(byText("button", "Pause alerts")).toBeTruthy();
});

it("sends only the change, and shows what another window did without losing a half-typed alert", async () => {
  const rule = (id: string, coin: string) => ({ id, kind: "priceAbove", coin, threshold: 1, enabled: true });
  let stored = [rule("btc", "BTC"), rule("sol", "SOL")];
  invoke.mockImplementation(async (command: string) => {
    if (command === "markets_alerts_load" || command === "markets_alerts_change") return { schemaVersion: 1, rules: stored };
    if (command === "markets_alerts_status") return null;
    throw new Error(`unexpected ${command}`);
  });
  const changes = () => invoke.mock.calls.filter(([c]) => c === "markets_alerts_change").map(([, payload]) => payload.change);
  await act(async () => root.render(createElement(AlertsTab, {})));
  await flush();
  // The other window's ETH alert is not on this screen yet.
  stored = [rule("btc", "BTC"), rule("eth", "ETH")];
  await click(container.querySelector('input[aria-label="Enable BTC above 1"]'));
  expect(changes()).toEqual([{ kind: "enable", id: "btc", enabled: false }]);
  expect(text()).toContain("ETH above 1");
  expect(text()).not.toContain("SOL above 1");
  await click(container.querySelector('[data-alert-id="btc"] button'));
  type(container.querySelector('input[inputmode="decimal"]'), "97");
  stored = [rule("eth", "ETH"), rule("xrp", "XRP")];
  await act(async () => events.get("ante-markets-alerts-changed")!());
  await flush();
  expect(text()).toContain("XRP above 1");
  expect((container.querySelector('input[inputmode="decimal"]') as HTMLInputElement).value).toBe("97");
  await click(byText("button", "Save"));
  expect(changes()[1]).toMatchObject({ kind: "edit", rule: { id: "btc", threshold: 97 } });
  ask.mockResolvedValueOnce(false);
  await click(container.querySelector('[aria-label="Delete ETH above 1"]'));
  expect(changes()).toHaveLength(2);
  await click(container.querySelector('[aria-label="Delete ETH above 1"]'));
  expect(changes()[2]).toEqual({ kind: "remove", id: "eth" });
});

it("reports an unreadable alerts file instead of replacing it", async () => {
  invoke.mockImplementation(async (command: string) => {
    if (command === "markets_alerts_load") throw "markets-alerts.json is not valid JSON; it was left untouched";
    throw new Error(`unexpected ${command}`);
  });
  await act(async () => root.render(createElement(AlertsTab, {})));
  await flush();
  expect(text()).toContain("left untouched");
  expect(invoke.mock.calls.some(([c]) => c === "markets_alerts_change")).toBe(false);
});

const REPORT = {
  settingsPath: "/home/.ante/settings.json",
  configured: true,
  reason: "server file missing",
  entry: true,
  command: "node",
  serverPath: "/gone/bin/ante-markets.mjs",
  serverFileExists: false,
  usesBundled: false,
  bundledPath: "/App/Resources/markets-mcp/bin/ante-markets.mjs",
  bundledExists: true,
  nodePath: "/opt/homebrew/bin/node",
  hasComments: false,
};

it("Settings › Markets flags a missing server file and repoints on click only", async () => {
  let report = REPORT;
  invoke.mockImplementation(async (command: string) => {
    if (command === "markets_server_report") return report;
    if (command === "markets_use_bundled") {
      report = { ...REPORT, reason: "", serverPath: REPORT.bundledPath, serverFileExists: true, usesBundled: true };
      return { status: "changed", message: null, snippet: null };
    }
    throw new Error(`unexpected ${command}`);
  });
  await act(async () => root.render(createElement(MarketsSettings)));
  await flush();
  expect(text()).toContain("Server file missing");
  expect(invoke.mock.calls.some(([c]) => c === "markets_use_bundled")).toBe(false);
  await click(container.querySelector("[data-markets-use-bundled]"));
  expect(text()).toContain("Using the bundled server");
  expect(container.querySelector("[data-markets-use-bundled]")).toBeNull();
});

it("Settings › Markets shows the snippet for a commented settings file", async () => {
  invoke.mockImplementation(async (command: string) => {
    if (command === "markets_server_report")
      return { ...REPORT, configured: false, entry: false, serverPath: null, serverFileExists: null, hasComments: true, reason: "x" };
    if (command === "markets_use_bundled")
      return { status: "has-comments", message: "settings.json has comments; add the entry manually", snippet: '{"mcp_servers":{}}' };
    throw new Error(`unexpected ${command}`);
  });
  await act(async () => root.render(createElement(MarketsSettings)));
  await flush();
  await click(container.querySelector("[data-markets-use-bundled]"));
  expect(text()).toContain("add the entry manually");
  expect(container.querySelector("pre")?.textContent).toContain("mcp_servers");
});

it("an alert that is changed while it is being saved is changed again by the next save, and not added twice", async () => {
  let stored: { id: string }[] = [];
  const kinds: string[] = [];
  let go: (() => void) | undefined;
  let wait = false;
  invoke.mockImplementation(async (command: string, payload?: { change: { kind: string; rule: { id: string } } }) => {
    if (command === "markets_alerts_load") return { schemaVersion: 1, rules: stored };
    if (command !== "markets_alerts_change") return null;
    const { kind, rule } = payload!.change;
    if (wait) await new Promise<void>((resolve) => (go = resolve));
    kinds.push(kind);
    stored = [...stored.filter(({ id }) => id !== rule.id), rule];
    return { schemaVersion: 1, rules: stored };
  });
  await act(async () => root.render(createElement(AlertsTab, { defaultCoin: "BTC", startDraft: true })));
  await flush();
  const form = () => container.querySelector("form");
  const number = () => [...form()!.querySelectorAll("input")].find((input) => input.inputMode === "decimal" || input.type === "number" || /thresh|value|price/i.test(input.getAttribute("aria-label") ?? ""))!;
  const submit = () => act(async () => void form()!.requestSubmit());
  type(number(), "100");
  wait = true;
  await submit();
  type(number(), "200");
  wait = false;
  await act(async () => go!());
  await flush();
  expect(form()?.getAttribute("aria-label")).toBe("Edit alert");
  await submit();
  await flush();
  expect(kinds).toEqual(["add", "edit"]);
  expect(stored).toHaveLength(1);
  expect(JSON.stringify(stored)).toContain("200");
  expect(form()).toBeNull();
});

it("an alert whose form was opened while another one was being saved is changed itself", async () => {
  const rule = (id: string, value: number) => ({
    id, kind: "priceAbove", coin: "BTC", threshold: value, enabled: true, armed: true, lastFiredAt: null, lastCheckedAt: null, lastError: null,
  });
  let stored: { id: string }[] = [];
  let go: (() => void) | undefined;
  let wait = false;
  invoke.mockImplementation(async (command: string, payload?: { change: { rule: { id: string } } }) => {
    if (command === "markets_alerts_load") return { schemaVersion: 1, rules: stored };
    if (command !== "markets_alerts_change") return null;
    if (wait) await new Promise<void>((resolve) => (go = resolve));
    const changed = payload!.change.rule;
    stored = stored.some(({ id }) => id === changed.id) ? stored.map((one) => (one.id === changed.id ? changed : one)) : [...stored, changed];
    return { schemaVersion: 1, rules: stored };
  });
  stored = [rule("a", 1), rule("b", 2)];
  await act(async () => root.render(createElement(AlertsTab, {})));
  await flush();
  const form = () => container.querySelector("form");
  const number = () => [...form()!.querySelectorAll("input")].find((input) => input.inputMode === "decimal" || input.type === "number" || /thresh|value|price/i.test(input.getAttribute("aria-label") ?? ""))!;
  const button = (label: string, at = 0) => [...container.querySelectorAll("button")].filter((el) => el.textContent?.trim() === label)[at];
  await click(button("Edit", 0));
  type(number(), "100");
  wait = true;
  await act(async () => void form()!.requestSubmit());
  await click(button("Cancel"));
  // Another view, and back: this one does not know that something is being saved.
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(createElement(AlertsTab, {})));
  await flush();
  await click(button("Edit", 1));
  type(number(), "200");
  wait = false;
  await act(async () => go!());
  await flush();
  expect(form()).toBeTruthy();
  await act(async () => void form()!.requestSubmit());
  await flush();
  expect(stored.map(({ id }) => id)).toEqual(["a", "b"]);
  expect(JSON.stringify(stored[0])).toContain("100");
  expect(JSON.stringify(stored[1])).toContain("200");
});
