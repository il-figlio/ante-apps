// Render helpers for component tests.
//
//   renderToText(el)  Cheap smoke test. react-dom/server, no DOM needed, works
//                     in the default `node` environment. Returns static markup
//                     and `text` (tags stripped, entities decoded).
//   mount(el)         Interaction test. Needs `// @vitest-environment happy-dom`
//                     at the top of the test file. Mounts into document.body
//                     inside act() and returns helpers; call `unmount()` (or
//                     use `afterEach(cleanupMounted)`) when done.
//
// Neither helper adds dependencies: happy-dom and react-dom are already
// installed.

import { act } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
};

export function markupToText(markup: string): string {
  return markup
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot|#x27|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

export function renderToText(element: ReactElement): {
  html: string;
  text: string;
} {
  const html = renderToStaticMarkup(element);
  return { html, text: markupToText(html) };
}

export type Mounted = {
  container: HTMLElement;
  root: Root;
  /** Re-render with a new element inside act(). */
  rerender(element: ReactElement): void;
  /** Runs `fn` inside act() so effects and state updates flush. */
  act(fn: () => void | Promise<void>): Promise<void>;
  /** Clicks the first element matching `selector`, or the button whose text is `selector` when it is not a CSS selector hit. */
  click(selector: string): void;
  query<T extends Element = HTMLElement>(selector: string): T | null;
  text(): string;
  unmount(): void;
};

const live = new Set<Mounted>();

export function mount(element: ReactElement): Mounted {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof document === "undefined") {
    throw new Error(
      "mount() needs a DOM: add `// @vitest-environment happy-dom` to the top of the test file.",
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(element));

  const mounted: Mounted = {
    container,
    root,
    rerender(next) {
      act(() => root.render(next));
    },
    async act(fn) {
      await act(async () => {
        await fn();
      });
    },
    click(selector) {
      let target: Element | null = null;
      try {
        target = container.querySelector(selector);
      } catch {
        target = null;
      }
      if (!target) {
        target =
          Array.from(container.querySelectorAll("button, a, [role=button]")).find(
            (el) => el.textContent?.trim() === selector,
          ) ?? null;
      }
      if (!target) throw new Error(`mount.click: nothing matches "${selector}"`);
      act(() => {
        target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
    },
    query<T extends Element = HTMLElement>(selector: string) {
      return container.querySelector<T>(selector);
    },
    text() {
      return (container.textContent ?? "").replace(/\s+/g, " ").trim();
    },
    unmount() {
      if (!live.has(mounted)) return;
      live.delete(mounted);
      act(() => root.unmount());
      container.remove();
    },
  };
  live.add(mounted);
  return mounted;
}

/** Use as `afterEach(cleanupMounted)` in files that call mount(). */
export function cleanupMounted(): void {
  for (const m of Array.from(live)) m.unmount();
}
