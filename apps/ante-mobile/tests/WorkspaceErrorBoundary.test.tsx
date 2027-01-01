import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

import { wellFormedCatalog } from "@/features/workspace/catalog";
import { WorkspaceCrashGuard } from "@/features/workspace/WorkspaceErrorBoundary";

const HOST = "a".repeat(64);
const storage = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => storage.get(key) ?? null,
    removeItemSync: (key: string) => storage.delete(key),
  },
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("@/ui/theme", () => ({ themedStyles: (make: (colors: object) => object) => () => make({}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => storage.clear());

it.each([[JSON.stringify({ fingerprint: HOST }), false], ["not json", true]])(
  "clears only the cached workspace, then tries again (pairing %s)", (pairing, kept) => {
  storage.set("ante.mobile.pairing", pairing);
  storage.set(`ante.mobile.${HOST}.catalog`, "{}");
  storage.set(`ante.mobile.${HOST}.draft.c1`, "{}");
  vi.spyOn(console, "error").mockImplementation(() => {});
  let broken = true;
  const Screen = () => {
    if (broken) throw new Error("Bad entry");
    return <p>Workspace</p>;
  };
  const container = document.createElement("div");
  act(() => createRoot(container).render(<WorkspaceCrashGuard><Screen /></WorkspaceCrashGuard>));
  expect(container.textContent).toContain("Bad entry");
  const button = container.querySelector("button")!;
  expect(button.textContent).toBe("Try again");
  broken = false;
  act(() => button.click());
  expect(container.textContent).toBe("Workspace");
  expect(storage.has(`ante.mobile.${HOST}.catalog`)).toBe(kept);
  expect(storage.has(`ante.mobile.${HOST}.draft.c1`)).toBe(true);
  expect(storage.get("ante.mobile.pairing")).toBe(pairing);
});

it("filters each kind of entry and returns a sound catalog as it is", () => {
  const project = { id: "p", name: "P", path: "/p" };
  const ante = { id: "a", name: "A", projectIds: [], lastMessage: "" };
  const session = { id: "s", projectId: "p", title: "S", model: "m", branch: "b" };
  const sound = { projects: [project], antes: [ante], sessions: [session] } as never;
  expect(wellFormedCatalog(sound)).toBe(sound);
  expect(wellFormedCatalog({
    projects: [null, { id: "x" }, project], antes: ["a", { id: "a", name: "A" }],
    sessions: [{ ...session, title: 4 }, { ...session, branch: null }], supportedMethods: "all",
  } as never)).toEqual({
    projects: [project], antes: [ante], sessions: [{ ...session, branch: "" }], supportedMethods: undefined,
  });
});
