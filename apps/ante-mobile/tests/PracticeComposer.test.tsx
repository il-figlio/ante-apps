import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { PracticeComposer } from "@/features/practice/PracticeComposer";

type Field = {
  accessibilityLabel: string;
  accessibilityHint: string;
  keyboardAppearance: string;
  placeholder: string;
  maxLength: number;
  multiline: boolean;
  returnKeyType: string;
  submitBehavior: string;
  value: string;
  onChangeText: (text: string) => void;
  onFocus: () => void;
  onBlur: () => void;
  onSubmitEditing: () => void;
  onLayout: (event: { nativeEvent: { layout: { width: number } } }) => void;
  onContentSizeChange: (event: { nativeEvent: { contentSize: { height: number } } }) => void;
};

const ui = vi.hoisted(() => ({
  height: 844, fontScale: 1, scheme: "dark", field: null as Field | null,
}));
vi.mock("@/ui/theme", () => ({
  useScheme: () => ui.scheme,
  useColors: () => ({ inverse: "ink", accent: "accent", muted: "muted" }),
  themedStyles: (build: (colors: object) => object) => () => build({ inverseSurface: "paper" }),
}));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({ borderRadius }: { borderRadius: number }) => <i data-glass={borderRadius} />,
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color: string }) => <i data-icon={name} data-color={color} />,
}));
vi.mock("react-native", () => ({
  StyleSheet: { absoluteFill: {} },
  useWindowDimensions: () => ui,
  View: ({ style, children }: { style?: { height?: number; marginHorizontal?: number }; children?: ReactNode }) => (
    <div data-height={style?.height} data-margin={style?.marginHorizontal}>{children}</div>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: (props: Field) => {
    ui.field = props;
    return <textarea aria-label={props.accessibilityLabel} value={props.value}
      maxLength={props.maxLength} placeholder={props.placeholder} onFocus={props.onFocus} onBlur={props.onBlur}
      onInput={event => props.onChangeText(event.currentTarget.value)}
      onKeyDown={event => { if (event.key === "Enter") props.onSubmitEditing(); }} />;
  },
  Pressable: ({ accessibilityLabel, accessibilityState, children, disabled, hitSlop, onPress, style }: {
    accessibilityLabel: string; accessibilityState: { disabled: boolean }; children: ReactNode;
    disabled: boolean; hitSlop: number; onPress: () => void; style: (state: { pressed: boolean }) => object[];
  }) => {
    const surface = Object.assign({}, ...style({ pressed: false }));
    return <button aria-label={accessibilityLabel} aria-disabled={accessibilityState.disabled}
      data-target={surface.width + 2 * hitSlop} data-fill={surface.backgroundColor}
      disabled={disabled} onClick={onPress}>{children}</button>;
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(initial = "") {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const change = vi.fn();
  const submit = vi.fn();
  const render = (value: string, branch = "fix/comment-retry") => act(() => {
    root.render(<PracticeComposer value={value} onChange={change} onSubmit={submit} branch={branch} />);
  });
  render(initial);
  const field = container.querySelector("textarea")!;
  const button = container.querySelector("button")!;
  const enter = () => act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  return {
    field, button, container, change, submit, render, enter,
    close: () => { act(() => root.unmount()); container.remove(); },
  };
}

afterEach(() => {
  Object.assign(ui, { height: 844, fontScale: 1, scheme: "dark", field: null });
  vi.unstubAllGlobals();
});

it("uses one glass pill with a text field and a disabled, labelled send action", () => {
  const { container, field, button, submit, render, enter, close } = mount();
  try {
    expect(container.querySelector("[data-glass='25']")).not.toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(field.getAttribute("aria-label")).toBe("Find an example");
    expect(field.placeholder).toBe("Find an example…");
    expect(field.maxLength).toBe(300);
    expect(ui.field?.accessibilityHint).toContain("offline");
    expect(ui.field?.keyboardAppearance).toBe("dark");
    expect(button.getAttribute("aria-label")).toBe("Find example");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.dataset.target).toBe("44");
    expect(button.dataset.fill).toBe("paper");
    expect(button.querySelector("[data-icon='send'][data-color='ink']")).not.toBeNull();
    expect(button.disabled).toBe(true);
    enter();
    render(" \n  ");
    act(() => button.click());
    enter();
    expect(submit).not.toHaveBeenCalled();
  } finally { close(); }
});

it("keeps input identity and focus across expansion, draft updates, and branch changes", () => {
  const { container, field, render, close } = mount();
  try {
    expect(container.textContent).toBe("");
    expect(container.firstElementChild?.getAttribute("data-margin")).toBe("20");
    act(() => field.focus());
    expect(container.textContent).toContain("Relay fix/comment-retry");
    expect(container.firstElementChild?.getAttribute("data-margin")).toBe("12");
    render("retry", "feat/share-view");
    expect(container.querySelector("textarea")).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(container.textContent).toContain("Relay feat/share-view");
    expect(container.textContent).toContain("Offline · 5/300");
    act(() => field.blur());
    expect(container.textContent).toContain("feat/share-view");
    render("");
    expect(container.textContent).toBe("");
    expect(container.querySelector("textarea")).toBe(field);
  } finally { close(); }
});

it("passes edits to the parent, bounds long input and never splits the final emoji", () => {
  const { change, submit, close } = mount();
  try {
    act(() => ui.field!.onChangeText("x".repeat(301)));
    expect(change).toHaveBeenLastCalledWith("x".repeat(300));
    act(() => ui.field!.onChangeText("x".repeat(299) + "🚲"));
    expect(change).toHaveBeenLastCalledWith("x".repeat(299));
    act(() => ui.field!.onChangeText("x".repeat(298) + "🚲"));
    expect(change).toHaveBeenLastCalledWith("x".repeat(298) + "🚲");
    expect(submit).not.toHaveBeenCalled();
  } finally { close(); }
});

it("requests a local example only on button or keyboard activation and leaves clearing to the parent", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { field, button, submit, change, enter, render, close } = mount("  lost reply  ");
  try {
    expect(ui.field?.multiline).toBe(true);
    expect(ui.field?.returnKeyType).toBe("search");
    expect(ui.field?.submitBehavior).toBe("blurAndSubmit");
    expect(submit).not.toHaveBeenCalled();
    act(() => button.click());
    expect(submit).toHaveBeenCalledOnce();
    expect(field.value).toBe("  lost reply  ");
    render("search");
    enter();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(change).not.toHaveBeenCalled();
    render("");
    expect(button.disabled).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  } finally { close(); }
});

it("fits short viewports and large text, and adjusts the hint to the measured input width", () => {
  ui.height = 320;
  ui.fontScale = 2;
  ui.scheme = "light";
  const { container, field, render, close } = mount();
  try {
    expect(ui.field?.keyboardAppearance).toBe("light");
    expect(field.parentElement?.dataset.height).toBe("60");
    act(() => ui.field!.onLayout({ nativeEvent: { layout: { width: 140 } } }));
    expect(field.placeholder).toBe("Find…");
    expect(field.getAttribute("aria-label")).toBe("Find an example");
    render("Search");
    act(() => ui.field!.onContentSizeChange({ nativeEvent: { contentSize: { height: 400 } } }));
    expect(field.parentElement?.dataset.height).toBe("80");
    expect(container.textContent).not.toContain("/300");
    ui.height = 844;
    ui.fontScale = 1;
    render("Search");
    act(() => ui.field!.onLayout({ nativeEvent: { layout: { width: 310 } } }));
    expect(field.placeholder).toBe("Find an example…");
    expect(field.parentElement?.dataset.height).toBe("160");
    expect(container.textContent).toContain("6/300");
  } finally { close(); }
});
