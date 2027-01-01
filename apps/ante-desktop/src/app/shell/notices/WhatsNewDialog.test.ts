import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { version } from "../../../../package.json";
import { WhatsNewBody } from "./WhatsNewDialog";

describe("WhatsNewBody", () => {
  it("renders the current version notes without repeating the changelog heading", () => {
    const markup = renderToStaticMarkup(createElement(WhatsNewBody, { version }));

    expect(markup).toContain(`aria-label="What&#x27;s new in Ante Desktop ${version}"`);
    expect(markup).toContain("whats-new-md");
    expect(markup).not.toContain(`[${version}]`);
    expect(markup).not.toMatch(/<h2\b/);
  });

  it("shows the unavailable message for an archived release", () => {
    const markup = renderToStaticMarkup(
      createElement(WhatsNewBody, { version: "0.1.25" }),
    );

    expect(markup).toContain("Release notes for this version are not available in this build.");
    expect(markup).not.toContain("whats-new-md");
  });
});
