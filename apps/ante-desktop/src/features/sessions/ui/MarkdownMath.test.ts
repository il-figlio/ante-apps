import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentMarkdown } from "./AgentMarkdown";
import { MarkdownDocumentPreview } from "./MarkdownDocumentPreview";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(),
}));

const doc = (text: string) =>
  renderToStaticMarkup(
    createElement(MarkdownDocumentPreview, {
      text,
      metadataLabel: "Properties",
      cwd: "/p",
      documentPath: "/p/a.md",
    }),
  );

describe("math in Markdown", () => {
  it("renders inline, display and fenced math in a document", () => {
    expect(doc("Inline $x^2$ here")).toContain('class="katex"');
    expect(doc("$$\n\\frac{a}{b}\n$$")).toContain("katex-display");
    expect(doc("```math\nx^2\n```")).toContain("katex");
  });

  it("keeps prices in a document as text", () => {
    const html = doc("It costs $5 and $10.");
    expect(html).not.toContain("katex");
    expect(html).toContain("$5 and $10");
  });

  it("keeps single-dollar prose literal in a transcript", () => {
    const html = renderToStaticMarkup(
      createElement(AgentMarkdown, { text: "Costs $5 and $10, or $x$." }),
    );
    expect(html).not.toContain("katex");
    expect(html).toContain("$5 and $10");
  });
});

describe("task checkboxes", () => {
  it("are read-only without a toggle handler", () => {
    const html = doc("- [ ] a\n- [x] b");
    expect(html.match(/<input[^>]*disabled/g)?.length).toBe(2);
  });

  it("are enabled in the files pane when a handler is given", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownDocumentPreview, {
        text: "- [ ] a",
        metadataLabel: "P",
        cwd: "/p",
        documentPath: "/p/a.md",
        onToggleTask: () => {},
      }),
    );
    expect(html).toMatch(/<input[^>]*type="checkbox"/);
    expect(html).not.toMatch(/<input[^>]*disabled/);
  });
});
