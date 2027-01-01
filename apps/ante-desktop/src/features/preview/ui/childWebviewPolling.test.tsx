// @vitest-environment happy-dom
// Preview and plugin panels are child webviews: clicking into one blurs the
// main webview, so their pollers must gate on visibility, not focus.
import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";

const intervals = vi.hoisted(() => [] as { ms: number; options?: { requireFocus?: boolean } }[]);
vi.mock("../../../shared/hooks/useVisibleInterval", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startVisibleInterval: (_fn: () => void, ms: number, options?: { requireFocus?: boolean }) => {
    intervals.push({ ms, options });
    return () => undefined;
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ url: "", title: "", loading: false })) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { PreviewDock } from "./PreviewDock";
import { dismissPreview, requestPreview } from "../model/previewStore";
import { watchServicePanel } from "../../plugins/model/plugins";

afterEach(() => {
  cleanupMounted();
  act(() => dismissPreview());
  intervals.length = 0;
});

it("the preview load watchdog and page-state poll do not require focus", () => {
  act(() => requestPreview("http://127.0.0.1:5173/"));
  mount(createElement(PreviewDock, { hidden: false }));
  const polls = intervals.filter(({ ms }) => ms === 1000 || ms === 1500);
  expect(polls.map(({ ms }) => ms).sort()).toEqual([1000, 1500]);
  for (const poll of polls) expect(poll.options).toEqual({ requireFocus: false });
});

it("a plugin service panel's health watch does not require focus", () => {
  const stop = watchServicePanel(
    "/p",
    { id: "slides", panelTitle: "Slides", panelId: "studio", service: "studio" },
    "http://127.0.0.1:5183/",
    15_000,
  );
  expect(intervals).toEqual([{ ms: 15_000, options: { requireFocus: false } }]);
  stop();
});
