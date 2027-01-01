import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { closeHost, openHost } from "@/features/connection/hostWrites";
import { useDraft, dropDraftsForTests, type DraftStore } from "@/features/sessions/drafts";
import { EMPTY_HEADLINE, EmptySession } from "@/features/sessions/EmptySession";
import type { Project } from "@/features/workspace/types";

const pairing = vi.hoisted(() => ({ desktop: { fingerprint: "desktop" } }));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    View,
    ScrollView: View,
    Image: () => null,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    StyleSheet: { absoluteFill: {} },
  };
});
vi.mock("react-native-keyboard-controller", () => ({
  useReanimatedKeyboardAnimation: () => ({ progress: { get: () => 0 } }),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  Easing: { out: () => 0, quad: 0 },
  FadeIn: { duration: () => ({ easing: () => 0 }) },
  useAnimatedStyle: () => ({}),
}));
vi.mock("expo-sqlite/kv-store", () => {
  const values = new Map<string, string>();
  return { default: {
    getItemSync: (key: string) => values.get(key) ?? null,
    setItemSync: (key: string, value: string) => void values.set(key, value),
    removeItemSync: (key: string) => void values.delete(key),
    getAllKeysSync: () => [...values.keys()],
  } };
});
vi.mock("@/features/connection/ConnectionProvider", () => ({ useConnection: () => ({ pairing }) }));
vi.mock("@/features/background/AsciiField", () => ({ AsciiField: () => null }));
vi.mock("@/features/background/FadingBackground", () => ({ FadingBackground: () => null }));
vi.mock("@/features/mascots/AnteMascot", () => ({ AnteMascot: () => null }));
vi.mock("@/features/mascots/PixelMascot", () => ({ PixelMascot: () => null }));
vi.mock("@/ui/brand", () => ({ ANTE_MARK: 1 }));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}) }));
vi.mock("@/features/sessions/SessionScreen", () => ({
  COMPOSER_FADE: 0,
  useSessionLayout: () => ({ top: 0, bottom: 0, settled: true }),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let store: DraftStore;

beforeEach(() => {
  openHost("desktop");
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  dropDraftsForTests();
  closeHost("desktop");
});

function Screen() {
  [, store] = useDraft("project:one");
  return <EmptySession project={{ id: "one", name: "Mobile" } as Project} draftKey="project:one" accessory={<b>Working</b>} />;
}

it("gives its greeting's place to kept messages, and has it back once they go", () => {
  act(() => root.render(<Screen />));
  expect(container.textContent).toContain(EMPTY_HEADLINE);
  expect(container.textContent).toContain("Mobile");

  act(() => store.update(() => ({ kept: [{ text: "Hi", quote: null, files: [], fileCount: 0, id: "id-1", outcome: "unconfirmed" }] })));
  expect(container.textContent).toBe("Working");

  act(() => store.update(() => ({ kept: [] })));
  expect(container.textContent).toContain(EMPTY_HEADLINE);
});
