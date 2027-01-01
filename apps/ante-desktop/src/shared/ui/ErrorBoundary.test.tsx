// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppLogSink } from "../../integrations/harness/core/appLog";
import { cleanupMounted, mount, renderToText } from "../../../tests/support/render";
import { ErrorBoundary } from "./ErrorBoundary";

let shouldThrow = true;
function Bomb() {
  if (shouldThrow) throw new Error("secret user prompt text");
  return <p data-testid="bomb">recovered</p>;
}

function Counter() {
  const [n, setN] = useState(0);
  return (
    <button data-testid="counter" onClick={() => setN(n + 1)}>
      count {n}
    </button>
  );
}

const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];

beforeEach(() => {
  shouldThrow = true;
  logs.length = 0;
  setAppLogSink((event, fields) => logs.push({ event, fields }));
  // React logs caught render errors; keep test output readable.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanupMounted();
  setAppLogSink(null);
  vi.restoreAllMocks();
});

describe("ErrorBoundary", () => {
  it("renders children untouched when nothing throws", () => {
    shouldThrow = false;
    const { text } = renderToText(
      <ErrorBoundary view="t">
        <Bomb />
      </ErrorBoundary>,
    );
    expect(text).toBe("recovered");
  });

  it("shows the fallback for a throwing child and keeps siblings mounted", () => {
    const m = mount(
      <div>
        <Counter />
        <ErrorBoundary view="markets" label="Markets">
          <Bomb />
        </ErrorBoundary>
      </div>,
    );
    expect(m.query('[role="alert"]')).not.toBeNull();
    expect(m.text()).toContain("Something went wrong in Markets.");
    expect(m.text()).toContain("Reload this view");
    expect(m.text()).toContain("Reload window");
    // Reloading the window reaps every child, so it must not promise otherwise.
    expect(m.text()).toContain("reloading the window interrupts any agent");
    expect(m.text()).not.toContain("not affected");
    expect(m.text()).not.toContain("Export diagnostics");
    // Sibling still alive and interactive.
    m.click('[data-testid="counter"]');
    expect(m.query('[data-testid="counter"]')!.textContent).toBe("count 1");
  });

  it("renders no fallback while the wrapped view is hidden, and shows it again after", () => {
    function Host() {
      const [hidden, setHidden] = useState(true);
      return (
        <div>
          <button data-testid="toggle" onClick={() => setHidden(!hidden)}>toggle</button>
          <ErrorBoundary view="preview" label="the preview" hidden={hidden}>
            <Bomb />
          </ErrorBoundary>
        </div>
      );
    }
    const m = mount(<Host />);
    expect(m.query('[role="alert"]')).toBeNull();
    m.click('[data-testid="toggle"]');
    expect(m.query('[role="alert"]')).not.toBeNull();
  });

  it("logs ui.boundary with the view id and stack length only", () => {
    mount(
      <ErrorBoundary view="notes">
        <Bomb />
      </ErrorBoundary>,
    );
    const entry = logs.find((l) => l.event === "ui.boundary");
    expect(entry).toBeDefined();
    expect(Object.keys(entry!.fields).sort()).toEqual(["stackLen", "view"]);
    expect(entry!.fields.view).toBe("notes");
    expect(entry!.fields.stackLen).toBeGreaterThan(0);
    expect(JSON.stringify(entry)).not.toContain("secret user prompt text");
  });

  it("does not show the error message to the user", () => {
    const m = mount(
      <ErrorBoundary view="x">
        <Bomb />
      </ErrorBoundary>,
    );
    expect(m.text()).not.toContain("secret user prompt text");
  });

  it("'Reload this view' remounts the subtree from scratch", () => {
    const m = mount(
      <ErrorBoundary view="x">
        <Bomb />
      </ErrorBoundary>,
    );
    expect(m.query('[data-testid="bomb"]')).toBeNull();
    shouldThrow = false;
    m.click("Reload this view");
    expect(m.query('[role="alert"]')).toBeNull();
    expect(m.query('[data-testid="bomb"]')!.textContent).toBe("recovered");
  });

  it("falls back again if the retry throws again", () => {
    const m = mount(
      <ErrorBoundary view="x">
        <Bomb />
      </ErrorBoundary>,
    );
    m.click("Reload this view");
    expect(m.query('[role="alert"]')).not.toBeNull();
    expect(logs.filter((l) => l.event === "ui.boundary")).toHaveLength(2);
  });

  it("'Reload window' calls the host reload", () => {
    const onReloadWindow = vi.fn();
    const m = mount(
      <ErrorBoundary view="x" onReloadWindow={onReloadWindow}>
        <Bomb />
      </ErrorBoundary>,
    );
    m.click("Reload window");
    expect(onReloadWindow).toHaveBeenCalledTimes(1);
  });

  it("shows and wires the export slot only when provided", () => {
    const onExport = vi.fn();
    const m = mount(
      <ErrorBoundary view="x" onExport={onExport}>
        <Bomb />
      </ErrorBoundary>,
    );
    m.click("Export diagnostics");
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it("resets when resetKeys change while the fallback is showing", () => {
    const m = mount(
      <ErrorBoundary view="x" resetKeys={["a"]}>
        <Bomb />
      </ErrorBoundary>,
    );
    expect(m.query('[role="alert"]')).not.toBeNull();
    shouldThrow = false;
    m.rerender(
      <ErrorBoundary view="x" resetKeys={["b"]}>
        <Bomb />
      </ErrorBoundary>,
    );
    expect(m.query('[data-testid="bomb"]')).not.toBeNull();
  });

  it("keeps working with createElement-style callers", () => {
    shouldThrow = false;
    const { text } = renderToText(
      createElement(ErrorBoundary, null, createElement(Bomb)),
    );
    expect(text).toBe("recovered");
  });
});
