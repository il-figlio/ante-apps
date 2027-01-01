import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import policy from "@/generated/privacy.json";

it("ships the complete privacy notice with the unpaired client", () => {
  const source = readFileSync(`${process.cwd()}/docs/PRIVACY.md`, "utf8");
  const visible = source.trim().split("\n").filter(Boolean).map((line) =>
    line.replace(/^#{1,2} /, "").replace(/^- /, "• ").replaceAll("**", "").replace(/\[([^\]]+)\]\(mailto:[^)]+\)/g, "$1"),
  );
  expect([policy.title, ...policy.sections.flatMap(({ title, paragraphs }) => [title, ...paragraphs].filter(Boolean))])
    .toEqual(visible);
  expect(policy.sections.map(({ title }) => title)).toContain("Practice on this device");
  expect(policy.sections.map(({ title }) => title)).toContain("Sharing with AI providers");
});
