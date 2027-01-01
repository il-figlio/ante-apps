import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { defaultIdentity, identityRects, moodForIdentity, resolveIdentity } from "@ante/identity";
import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  View: ({ children, style }: { children?: ReactNode; style?: CSSProperties }) => <div style={style}>{children}</div>,
}));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), withAlpha: (c: string) => c }));

import { AnteMascot, anteIdentityOf } from "@/features/mascots/AnteMascot";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function draw(ante: { id: string; color: string; identity?: unknown }, status: "idle" | "working" | "needs-you" = "idle") {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<AnteMascot ante={ante} status={status} size={32} />));
  const count = container.querySelectorAll("div > div > div").length;
  act(() => root.unmount());
  return count;
}

it("falls back to the default derived from the id, in the Ante's own colour", () => {
  const color = "hsl(142 55% 50%)";
  expect(anteIdentityOf({ id: "m1", color })).toEqual(defaultIdentity("m1", { color }));
  expect(anteIdentityOf({ id: "m1", color, identity: "junk" })).toEqual(defaultIdentity("m1", { color }));
});

it("keeps the valid fields the desktop sent and repairs the rest", () => {
  const sent = { ...defaultIdentity("m2"), eyes: "heart", glasses: "shades", color: "not-a-colour" };
  const got = anteIdentityOf({ id: "m2", color: "hsl(12 80% 58%)", identity: sent });
  expect(got.eyes).toBe("heart");
  expect(got.glasses).toBe("shades");
  expect(got.color).toBe(resolveIdentity(undefined, "m2", { color: "hsl(12 80% 58%)" }).color);
});

it("draws exactly the shared renderer's rects, and a busier mood draws its own", () => {
  const ante = { id: "m3", color: "hsl(211 92% 62%)", identity: { ...defaultIdentity("m3"), glasses: "round" } };
  const identity = anteIdentityOf(ante);
  expect(draw(ante)).toBe(identityRects(identity, { mood: moodForIdentity(identity, "idle") }).length);
  expect(draw(ante, "working")).toBe(identityRects(identity, { mood: "working" }).length);
  expect(draw(ante, "needs-you")).toBe(identityRects(identity, { mood: "needs-you" }).length);
});
