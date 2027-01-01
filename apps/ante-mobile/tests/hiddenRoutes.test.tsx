import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DocumentRoute from "@/app/document";
import AnteNew from "@/app/ante-new";
import AnteProfileRest from "@/app/ante-profile/[anteId]/[...rest]";
import AnteProfileIndex from "@/app/ante-profile/[anteId]/index";

vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), useColors: () => ({}) }));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("expo-router", () => ({
  router: { back: vi.fn() },
  Stack: { Screen: () => null },
  Slot: () => null,
  useLocalSearchParams: () => ({ documentId: "d1", title: "Plan" }),
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureHandlerRootView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/features/files/codeScreen", () => ({
  CodeHeaderTitle: () => null,
  HeaderButton: () => null,
}));
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = join(__dirname, "..", "src");
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("routes the desktop does not serve", () => {
  it.each([
    ["an Ante profile", AnteProfileIndex],
    ["any page under an Ante profile", AnteProfileRest],
    ["new Ante", AnteNew],
    ["an Ante document", DocumentRoute],
  ])("%s says it is not available", (_name, Route) => {
    act(() => root.render(<Route />));
    expect(container.textContent).toContain("Not available with this desktop");
  });

  it("keeps no profile page but the notice", () => {
    expect(readdirSync(join(SRC, "app", "ante-profile", "[anteId]")).sort()).toEqual([
      "[...rest].tsx",
      "_layout.tsx",
      "index.tsx",
    ]);
  });

  it("has no way to navigate to them", () => {
    const sources = files(SRC).filter(
      (file) => !/app[\\/]_layout\.tsx$|ui[\\/]SceneFade\.tsx$/.test(file),
    );
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/push\([^)]*ante-new|href=[^\n]*ante-new/);
      expect(text, file).not.toMatch(/pathname: "\/ante-profile/);
    }
  });

  it("offers no delete, push, PR or sync", () => {
    for (const file of files(SRC)) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/deleteSession|session\.delete/);
      expect(text, file).not.toMatch(/run\(\{ action: "(sync|pr)"|createPr/);
    }
  });
});
