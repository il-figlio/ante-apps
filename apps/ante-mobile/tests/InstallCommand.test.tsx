import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const openURL = vi.hoisted(() => vi.fn(async (_url: string) => true));
vi.mock("react-native", () => ({
  Linking: { openURL },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
    onPress ? <span role="link" onClick={onPress}>{children}</span> : <span>{children}</span>,
}));
vi.mock("@/ui/theme", () => ({ themedStyles: () => () => ({}), withAlpha: (c: string) => c }));

import { InstallCommand } from "@/features/connection/InstallCommand";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
});

it("says how to get the desktop during the private preview", () => {
  act(() => root.render(<InstallCommand />));
  expect(container.textContent).toContain("Don’t have Ante Desktop?");
  expect(container.textContent).toContain("Mac installer");
  expect(container.textContent).toContain("Ante Box trial");
  const link = container.querySelector<HTMLElement>('[role="link"]')!;
  expect(link.textContent).toBe("support@example.invalid");
  act(() => link.click());
  expect(openURL).toHaveBeenCalledWith("mailto:support@example.invalid");
});

it("offers no command, link or copy action that cannot work while the release is private", () => {
  act(() => root.render(<InstallCommand />));
  const text = container.textContent ?? "";
  expect(text).not.toMatch(/curl|https?:\/\/|github|install-desktop|\| sh/i);
  expect(text).not.toMatch(/Tap to copy|Copied/);
  expect(container.querySelector("button, a")).toBeNull();
});
