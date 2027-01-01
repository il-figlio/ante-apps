import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { resumeLost } from "./resumeLost";

it("says that a new conversation starts, and keeps the old one when there was no answer", () => {
  const emit = vi.fn();
  resumeLost("Cursor", new Error("Session not found"), emit);
  expect(emit).toHaveBeenCalledWith({ type: "status", text: "Cursor could not restore the previous conversation — starting a new session." });
  emit.mockClear();
  expect(() => resumeLost("Cursor", new Error("session/load timed out"), emit)).toThrow("Send again to retry");
  expect(emit).not.toHaveBeenCalled();
});

it.each(["cursor/cursor", "grok/grok", "hermes/hermes"])("%s uses it before it starts a new one", (file) => {
  const source = readFileSync(join(process.cwd(), `src/integrations/harness/providers/${file}.ts`), "utf8");
  expect(source).toMatch(/resumeLost\([^)]*error, input\.onEvent\);/);
});
