// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultIdentity } from "@ante/identity";
import { cleanupMounted, mount } from "../../../../tests/support/render";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

import { AnteIdentityCustomizer } from "./AnteIdentityCustomizer";
import { AnteAvatar } from "./AnteAvatar";
import { clearAnteIdentityCache, anteIdentityFor } from "../model/anteIdentity";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  invoke.mockReset();
  invoke.mockImplementation(async (command: string) =>
    command === "ante_peek_identity" ? null : "h2",
  );
  clearAnteIdentityCache();
});
afterEach(() => {
  cleanupMounted();
  vi.unstubAllGlobals();
});

const chip = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === text)!;

it("has a live preview, a picker for every field and Randomise", async () => {
  const view = mount(createElement(AnteIdentityCustomizer, { anteId: "c1" }));
  const root = document.body;
  expect(root.querySelector("svg rect")).not.toBeNull();
  for (const title of ["Color", "Eyes", "Accessory", "Blush", "Resting", "Emote", "Pose", "Motion", "Sound"]) {
    expect(root.textContent).toContain(title);
  }
  expect(chip(root, "Randomise")).toBeDefined();
  expect(root.textContent).not.toContain("Backdrop");
  view.unmount();
});

it("keeps older identities transparent and saves pose and playback preferences", async () => {
  invoke.mockResolvedValueOnce(JSON.stringify({ ...defaultIdentity("old"), background: "tint" }));
  mount(createElement(AnteIdentityCustomizer, { anteId: "old" }));
  await act(async () => {});
  expect(anteIdentityFor("old").background).toBe("tint");
  expect(document.querySelector('rect[width="16"][height="16"]')).toBeNull();
  for (const option of ["Walking", "Visor", "Still", "Quiet"]) {
    await act(async () => chip(document.body, option).click());
  }
  expect(anteIdentityFor("old")).toMatchObject({ pose: "walking", glasses: "visor", still: true, quietSound: true });
});

it("saves a pick at once and the avatar follows it", async () => {
  mount(createElement(AnteIdentityCustomizer, { anteId: "c2" }));
  mount(createElement(AnteAvatar, { anteId: "c2", still: true }));
  await act(async () => chip(document.body, "Heart").click());
  expect(anteIdentityFor("c2").eyes).toBe("heart");
  expect(invoke).toHaveBeenCalledWith(
    "ante_save",
    expect.objectContaining({ ante: "c2", path: "identity.json" }),
  );
});

it("randomises to a valid identity and reports the color", async () => {
  const onColor = vi.fn();
  mount(createElement(AnteIdentityCustomizer, { anteId: "c3", onColor }));
  await act(async () => chip(document.body, "Randomise").click());
  expect(onColor).toHaveBeenCalledOnce();
  expect(anteIdentityFor("c3").color).toBe(onColor.mock.calls[0][0]);
  await act(async () => chip(document.body, "Default").click());
  expect(anteIdentityFor("c3")).toEqual(defaultIdentity("c3"));
});
