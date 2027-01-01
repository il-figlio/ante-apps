// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
/** The listeners the hook registered, so a test can flip the query. */
let listeners: (() => void)[];
let matches: boolean;
/** Every query the hook asked for, and every event name it listened to. */
let asked: string[];
let events: string[];

// The stub answers only the exact query, and records the event name, so a hook
// that asked for the wrong media feature or listened for the wrong event fails
// here instead of quietly matching a stub that was too forgiving.
const QUERY = "(prefers-reduced-motion: reduce)";

function stubMatchMedia() {
  listeners = [];
  asked = [];
  events = [];
  vi.stubGlobal("matchMedia", (query: string) => {
    asked.push(query);
    return {
      get matches() {
        return matches && query === QUERY;
      },
      addEventListener: (event: string, fn: () => void) => {
        events.push(event);
        listeners.push(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        events.push(event);
        listeners = listeners.filter((l) => l !== fn);
      },
    };
  });
}

function Probe() {
  return createElement("span", null, String(usePrefersReducedMotion()));
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("reports what the system asks for, and follows it when it changes", async () => {
  matches = false;
  stubMatchMedia();
  await act(async () => root.render(createElement(Probe)));
  expect(container.textContent).toBe("false");

  // Someone turns Reduce Motion on with the window already open. Without the
  // listener the app keeps animating until whatever is using this remounts.
  matches = true;
  await act(async () => listeners.forEach((fire) => fire()));
  expect(container.textContent).toBe("true");

  matches = false;
  await act(async () => listeners.forEach((fire) => fire()));
  expect(container.textContent).toBe("false");
});

it("asks the system the question it means, and listens for a change", async () => {
  matches = false;
  stubMatchMedia();
  await act(async () => root.render(createElement(Probe)));
  expect([...new Set(asked)]).toEqual([QUERY]);
  expect([...new Set(events)]).toEqual(["change"]);
  // Unsubscribing with a different event name would leak the listener, so the
  // stub records that side too rather than accepting any name.
  await act(async () => root.unmount());
  expect([...new Set(events)]).toEqual(["change"]);
  root = createRoot(container);
});

it("starts out true when the system already asks for it", async () => {
  matches = true;
  stubMatchMedia();
  await act(async () => root.render(createElement(Probe)));
  expect(container.textContent).toBe("true");
});

it("drops its listener on unmount", async () => {
  matches = false;
  stubMatchMedia();
  await act(async () => root.render(createElement(Probe)));
  expect(listeners.length).toBe(1);
  await act(async () => root.unmount());
  expect(listeners.length).toBe(0);
  root = createRoot(container);
});
