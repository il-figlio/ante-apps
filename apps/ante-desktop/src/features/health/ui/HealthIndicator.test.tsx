// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { cleanupMounted, mount as mountInContainer } from "../../../../tests/support/render";
import {
  ADD_TO_CHAT_EVENT,
  consumeQuoteRequest,
  type AddToChatRequest,
} from "../../sessions/model/quoteDraft";
import type { HealthSnapshot } from "../model/healthModel";

vi.mock("../model/healthApi", () => ({
  fetchHealthSnapshot: vi.fn(),
  fetchLogPreview: async () => "watchdog.webview_unresponsive 2001 ms",
  runHealthAction: vi.fn(),
}));
vi.mock("../../diagnostics", () => ({
  SupportBundleDialog: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="bundle">
      bundle dialog <button onClick={onClose}>close bundle</button>
    </div>
  ),
}));

import { HealthIndicator } from "./HealthIndicator";

const base: HealthSnapshot = {
  at: 1,
  services: [],
  markets: { pausedForSecs: null, strikes: 0 },
  watchdog: { unresponsiveMs: 0, lastFreezeRecoveryAt: null },
};
const broken: HealthSnapshot = {
  ...base,
  services: [
    {
      pluginId: "slides",
      serviceId: "dev",
      project: "/p",
      state: "exhausted",
      missedPolls: 0,
      error: "port in use",
    },
  ],
};

/** The popover portals to the page body, so queries and clicks look across the whole page. */
function mount(element: Parameters<typeof mountInContainer>[0]) {
  const m = mountInContainer(element);
  const query = <T extends Element = HTMLElement>(selector: string) =>
    document.body.querySelector<T>(selector);
  return {
    ...m,
    query,
    text: () => (document.body.textContent ?? "").replace(/\s+/g, " ").trim(),
    click(selector: string) {
      let target: Element | null = null;
      try {
        target = query(selector);
      } catch {
        target = null;
      }
      target ??=
        Array.from(document.body.querySelectorAll("button, a, [role=button]")).find(
          (el) => el.textContent?.trim() === selector,
        ) ?? null;
      if (!target) throw new Error(`click: nothing matches "${selector}"`);
      act(() => {
        target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
    },
  };
}

beforeEach(() => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});
afterEach(cleanupMounted);

async function mountWith(snapshot: HealthSnapshot, runAction = vi.fn(async () => {})) {
  const m = mount(
    <HealthIndicator fetchSnapshot={async () => snapshot} runAction={runAction} />,
  );
  await m.act(async () => {});
  return { m, runAction };
}

describe("HealthIndicator", () => {
  it("is a quiet dot with no label when all is well", async () => {
    const { m } = await mountWith(base);
    expect(m.query("[data-health-label]")).toBeNull();
    expect(m.query("[data-health-level]")!.getAttribute("data-health-level")).toBe("ok");
    m.click("[data-health-trigger]");
    expect(m.text()).toContain("Everything is running normally");
  });

  it("shows a label and a problem list with actions when something is wrong", async () => {
    const { m } = await mountWith(broken);
    expect(m.query("[data-health-label]")!.textContent).toBe("1 problem");
    expect(m.query("[data-health-popover]")).toBeNull();
    m.click("[data-health-trigger]");
    expect(m.text()).toContain("slides / dev keeps stopping");
    expect(m.text()).toContain("port in use");
    expect(m.text()).toContain("Retry service");
    expect(m.text()).toContain("Open logs");
  });

  it("only appends the reviewed summary to a draft on confirmation", async () => {
    const { m, runAction } = await mountWith({
      ...broken,
      services: [{ ...broken.services[0]!, error: "private".repeat(5000) }],
    });
    const requests: AddToChatRequest[] = [];
    const onAdd = (event: Event) => {
      requests.push((event as CustomEvent<AddToChatRequest>).detail);
    };
    window.addEventListener(ADD_TO_CHAT_EVENT, onAdd);
    try {
      const clickModal = (label: string) => m.act(async () => {
        const buttons = document.querySelectorAll<HTMLButtonElement>('[aria-modal="true"] button');
        Array.from(buttons).find((button) => button.textContent === label)!.click();
      });
      m.click("[data-health-trigger]");
      m.click("Copy logs to session");
      expect(requests).toHaveLength(0);
      await clickModal("Cancel");
      expect(document.querySelector('[aria-modal="true"]')).toBeNull();
      expect(requests).toHaveLength(0);

      m.click("[data-health-trigger]");
      m.click("Copy logs to session");
      const preview = document.querySelector("pre")!.textContent;
      expect(preview).toBe("Plugin service: exhausted\nMissed checks: 0");
      await clickModal("Add to draft");
      expect(requests).toEqual([{ text: preview, mode: "plain" }]);
      expect(consumeQuoteRequest("Existing text", null, { id: 1, ...requests[0]! }).draft)
        .toBe(`Existing text\n\n${preview}\n\n`);
      expect(runAction).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(ADD_TO_CHAT_EVENT, onAdd);
    }
  });

  it("previews only the watchdog event beside Open logs and Export diagnostics", async () => {
    const { m } = await mountWith({
      ...base,
      watchdog: { unresponsiveMs: 60_000, lastFreezeRecoveryAt: null },
    });
    m.click("[data-health-trigger]");
    expect(m.text()).toContain("Open logs");
    expect(m.text()).toContain("Export diagnostics");
    m.click("Copy logs to session");
    await m.act(async () => {});
    expect(document.querySelector("pre")!.textContent).toBe("Watchdog: app unresponsive\nDuration (ms): 60000\n\nwatchdog.webview_unresponsive 2001 ms");
  });

  it("runs the retry action with the service identity", async () => {
    const { m, runAction } = await mountWith(broken);
    m.click("[data-health-trigger]");
    await m.act(async () => m.click("Retry service"));
    expect(runAction).toHaveBeenCalledWith({
      kind: "retry-service",
      pluginId: "slides",
      serviceId: "dev",
      project: "/p",
    });
  });

  it("surfaces an action failure inline", async () => {
    const { m } = await mountWith(broken, vi.fn(async () => {
      throw new Error("trust check failed");
    }));
    m.click("[data-health-trigger]");
    await m.act(async () => m.click("Open logs"));
    expect(m.query("[data-health-failure]")!.textContent).toBe("trust check failed");
  });

  it("opens the support bundle dialog for Export diagnostics instead of calling the host", async () => {
    const stalled: HealthSnapshot = { ...base, watchdog: { unresponsiveMs: 60_000, lastFreezeRecoveryAt: null } };
    const { m, runAction } = await mountWith(stalled);
    m.click("[data-health-trigger]");
    m.click("Export diagnostics");
    expect(runAction).not.toHaveBeenCalled();
    expect(m.query("[data-testid=bundle]")).not.toBeNull();
    expect(m.query("[data-health-popover]")).toBeNull();
  });

  it("includes engine sessions passed by the caller and closes on Escape", async () => {
    const m = mount(
      <HealthIndicator
        fetchSnapshot={async () => base}
        runAction={async () => {}}
        engine={[{ sessionId: "a", title: "Refactor", state: "reconnecting" }]}
      />,
    );
    await m.act(async () => {});
    expect(m.query("[data-health-label]")!.textContent).toBe("1 issue");
    m.click("[data-health-trigger]");
    expect(m.text()).toContain("Refactor");
    await m.act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(m.query("[data-health-popover]")).toBeNull();
  });
});
