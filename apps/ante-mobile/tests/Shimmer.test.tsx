import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reduced: true, repeats: 0 }));
vi.mock("react-native", () => ({
  StyleSheet: { create: (s: object) => s, flatten: (s: object) => s ?? {}, absoluteFill: {} },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-native-masked-view/masked-view", () => ({
  default: ({ children }: { children?: ReactNode }) => <div data-testid="mask">{children}</div>,
}));
vi.mock("expo-linear-gradient", () => ({ LinearGradient: () => null }));
vi.mock("@/ui/theme", () => ({ useColors: () => ({ content: "#fff" }), withAlpha: () => "#000" }));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  Easing: { linear: null },
  useReducedMotion: () => mocks.reduced,
  useSharedValue: () => ({ set: () => {}, get: () => 0 }),
  useAnimatedStyle: () => ({}),
  withTiming: () => 0,
  withRepeat: () => {
    mocks.repeats += 1;
    return 0;
  },
}));

import { Shimmer } from "@/ui/Shimmer";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const render = async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<Shimmer style={{ color: "#fff" }}>Thinking…</Shimmer>));
  return container;
};

it("with Reduce Motion on, shows the words as still text and starts no sweep", async () => {
  mocks.reduced = true;
  mocks.repeats = 0;
  const container = await render();
  expect(container.textContent).toBe("Thinking…");
  expect(container.querySelector('[data-testid="mask"]')).toBeNull();
  expect(mocks.repeats).toBe(0);
});

it("with Reduce Motion off, sweeps the light through the words", async () => {
  mocks.reduced = false;
  mocks.repeats = 0;
  const container = await render();
  expect(container.querySelector('[data-testid="mask"]')).not.toBeNull();
  expect(mocks.repeats).toBe(1);
});
