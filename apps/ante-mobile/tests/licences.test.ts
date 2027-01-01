import { expect, it, vi } from "vitest";
import { chunkNotices } from "@/features/about/about";

vi.mock("expo-file-system", () => ({ File: class {}, Paths: { bundle: "" } }));

it("splits the notices on paragraph breaks without losing or reordering any text", () => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `para ${i} ${"x".repeat(90)}`);
  const text = paragraphs.join("\n\n");
  const chunks = chunkNotices(text, 500);
  expect(chunks.length).toBeGreaterThan(4);
  expect(chunks.every((chunk) => chunk.length <= 500)).toBe(true);
  expect(chunks.join("\n\n")).toBe(text);
  expect(chunkNotices("")).toEqual([]);
});
