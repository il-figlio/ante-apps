// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-native", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios", select: (choice: { ios?: unknown }) => choice.ios },
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn() },
    ActivityIndicator: () => null,
    View: Box,
    ScrollView: Box,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    TextInput: ({ value, onChangeText }: { value: string; onChangeText: (text: string) => void }) => (
      <textarea value={value} onChange={(event) => onChangeText(event.target.value)} />
    ),
    Pressable: ({ children, onPress, disabled }: { children?: ReactNode; onPress?: () => void; disabled?: boolean }) => (
      <button disabled={disabled} onClick={onPress}>{typeof children === "function" ? null : children}</button>
    ),
  };
});
vi.mock("@expo/ui", () => ({
  BottomSheet: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  RNHostView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({ frame: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/theme", () => ({
  withAlpha: (color: string) => color,
  themedStyles: () => () => ({}),
  useColors: () => ({}),
  useScheme: () => "light",
}));
vi.mock("@/features/workspace/outcome", () => ({ failureAlert: () => ["", ""] }));

import { CommitSheet } from "@/features/changes/CommitSheet";
import { forgetCommitMessages } from "@/features/changes/commitMessages";
import { closeHost } from "@/features/connection/hostWrites";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const run = vi.fn(async (_action: object) => ({}));
const open = (draftKey: string) => {
  root = createRoot(container);
  act(() => root.render(
    <CommitSheet
      isPresented
      onDismiss={() => {}}
      status={{ branch: "main", ahead: 0, behind: 0, canGenerate: false } as never}
      error={null}
      staged={1}
      changed={1}
      additions={1}
      deletions={0}
      run={run}
      onChanged={() => {}}
      draftKey={draftKey}
    />,
  ));
};
const close = () => act(() => root.unmount());
const field = () => container.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field()), "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
beforeEach(() => { container = document.createElement("div"); document.body.append(container); });
afterEach(() => container.remove());

it("keeps a commit message when the changes are closed, for its own working copy, until it is committed", async () => {
  open("a");
  type("Fix the lock");
  close();
  open("b");
  expect(field().value).toBe("");
  close();
  open("a");
  expect(field().value).toBe("Fix the lock");
  const commit = [...container.querySelectorAll("button")].find((item) => /^Commit/.test(item.textContent ?? ""))!;
  await act(async () => commit.click());
  expect(run).toHaveBeenCalledWith({ action: "commit", message: "Fix the lock" });
  close();
  open("a");
  expect(field().value).toBe("");
  close();
});

it("keeps a message over a disconnect, and forgets it with the desktop", async () => {
  open("mac\nproject\n");
  type("For the old Mac");
  close();
  // Both close the desktop.
  await closeHost("mac");
  open("mac\nproject\n");
  expect(field().value).toBe("For the old Mac");
  close();
  forgetCommitMessages("mac");
  open("mac\nproject\n");
  expect(field().value).toBe("");
  close();
});
