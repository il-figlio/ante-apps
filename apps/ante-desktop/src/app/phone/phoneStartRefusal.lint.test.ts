import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * R5 (review of ebf5441): a phone `session.start` whose submit is refused must not leave its
 * placeholder session behind. Otherwise the retry (same command ID, so the same session ID) hits
 * the `existing` branch and answers `{ sessionId }` although no message was ever sent.
 */
describe("phone session.start: a refused submit leaves no placeholder", () => {
  const app = readFileSync(join(__dirname, "phoneCommandHandler.ts"), "utf8");
  const start = app.slice(app.indexOf('if (method === "session.start") {'), app.indexOf('const conversationId = String(params.conversationId ?? "");'));
  it("the handler removes the session it added when the submit is refused, before throwing", () => {
    const refused = start.slice(start.indexOf("const started = await submitSessionRef.current("));
    const removal = refused.indexOf("current.filter((item) => item.id !== id)");
    const thrown = refused.indexOf('throw new Error("Desktop could not start this session")');
    expect(removal).toBeGreaterThan(0);
    expect(thrown).toBeGreaterThan(removal);
    expect(refused.slice(0, removal)).toContain("if (added)");
  });
  it("only a session this attempt added is removed", () => {
    expect(start).toContain("const added = !sessionsRef.current.some(current => current.id === id);");
  });
});

describe("an answer that comes later", () => {
  /** A promise is never false, so a refused message would be reported as sent. TypeScript lets `!promise` pass. */
  const untested = /(!|\bif \(|&& |\|\| |\? )\s*(submitSessionRef\.current|submitSession|onSubmit|submit)\(/;
  it("is never tested before it is there", () => {
    const found = ["../App.tsx", "phoneCommandHandler.ts", "../model/quickLaunchSession.ts", "../model/managedSubmission.ts"].flatMap((file) =>
      readFileSync(join(__dirname, file), "utf8").split("\n").filter((line) => untested.test(line) && !/^\s*(\*|\/\/)/.test(line)).map((line) => `${file}: ${line.trim()}`),
    );
    expect(found).toEqual([]);
    expect(untested.test('if (!submitSessionRef.current(session.id, text, [], {}))')).toBe(true);
    expect(untested.test('const ok = await submitSessionRef.current(session.id)')).toBe(false);
  });
});
