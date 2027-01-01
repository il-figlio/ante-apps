// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentMarkdown } from "./AgentMarkdown";
import { OPEN_SESSION_LINK_EVENT } from "../../preview/model/openLink";
import {
  councilSessionLink,
  parseCouncilSessionLink,
} from "../../parallel/model/council";

describe("in-app session links (council transcripts, I-1e)", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(text: string, document = false) {
    await act(async () =>
      root.render(
        createElement(AgentMarkdown, {
          text,
          cwd: "/repo",
          ...(document ? { documentPath: "/repo/.ante/notes/council/run.md" } : {}),
        }),
      ),
    );
  }

  it.each([false, true])(
    "keeps the href through sanitize and opens the session on click (note document=%s)",
    async (document) => {
      const href = councilSessionLink("app-s1:member 2");
      await render(`_[Transcript](${href}) · Done_`, document);
      const link = container.querySelector<HTMLAnchorElement>("a");
      expect(link).not.toBeNull();
      expect(link!.getAttribute("href")).toBe(href);
      expect(link!.textContent).toBe("Transcript");
      const opened: unknown[] = [];
      const listener = (event: Event) => opened.push((event as CustomEvent).detail);
      window.addEventListener(OPEN_SESSION_LINK_EVENT, listener);
      try {
        await act(async () => link!.click());
      } finally {
        window.removeEventListener(OPEN_SESSION_LINK_EVENT, listener);
      }
      expect(opened).toEqual([parseCouncilSessionLink(href)]);
      expect(opened).toEqual(["app-s1:member 2"]);
    },
  );

  it("still strips javascript: links", async () => {
    await render("[x](javascript:alert(1))");
    const href = container.querySelector("a")?.getAttribute("href") ?? "";
    expect(href.toLowerCase()).not.toContain("javascript");
  });
});
