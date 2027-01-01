import { describe, expect, it, vi } from "vitest";
import {
  buildThreadTitlePrompt,
  hasPromptTitle,
  parseGeneratedSessionTitle,
  retitleFromExchange,
  shouldGenerateSessionTitle,
  titleExchange,
} from "./sessionTitle";
import { newSession, promptHeadline, titleFromPrompt } from "./session";

describe("session title metadata", () => {
  it("asks the title pass for one optional work item", () => {
    expect(buildThreadTitlePrompt("Fix PR #42")).toContain(
      "title and workItem",
    );
  });

  it("accepts a referenced PR number", () => {
    expect(
      parseGeneratedSessionTitle(
        '{"title":"Fix session links","workItem":{"kind":"pr","number":42}}',
        "Please fix PR #42",
      ),
    ).toEqual({
      title: "Fix session links",
      workItem: { kind: "pr", number: 42 },
    });
  });

  it("drops a model-invented number without losing the title", () => {
    expect(
      parseGeneratedSessionTitle(
        '{"title":"Fix session links","workItem":{"kind":"issue","number":99}}',
        "Please fix the session links",
      ),
    ).toEqual({ title: "Fix session links", workItem: null });
  });

  it("keeps compatibility with a bare generated title", () => {
    expect(parseGeneratedSessionTitle("Fix session links", "anything")).toEqual(
      { title: "Fix session links", workItem: null },
    );
  });

  it("can refresh a generated title for an event added to an existing session", () => {
    expect(shouldGenerateSessionTitle(false, false, true)).toBe(true);
    expect(shouldGenerateSessionTitle(false, false)).toBe(false);
    expect(shouldGenerateSessionTitle(true, true)).toBe(true);
  });
});

describe("the title cut from a prompt", () => {
  it("skips greetings, filler and code fences and drops a polite lead", () => {
    expect(promptHeadline("hi\n\nPlease can you fix the flaky sidebar test")).toBe(
      "Fix the flaky sidebar test",
    );
    expect(promptHeadline("```ts\nconst x = 1;\n```\n## Why is the build slow on CI?")).toBe(
      "Why is the build slow on CI?",
    );
    expect(promptHeadline("hello, could you review PR 42")).toBe("Review PR 42");
    expect(promptHeadline("continue")).toBe("");
    expect(promptHeadline("  \n ")).toBe("");
  });

  it("cuts a long line at a word, not mid-word", () => {
    const line = promptHeadline("Investigate why the nightly release pipeline keeps timing out when it signs the helper bundle", 40);
    expect(line.length).toBeLessThanOrEqual(40);
    expect(line.endsWith("…")).toBe(true);
    expect(line).toBe("Investigate why the nightly release…");
  });

  it("falls back to the harness label, or attachment names, when the prompt says nothing", () => {
    expect(titleFromPrompt("ok", "claude")).toBe("claude");
    expect(
      titleFromPrompt("", "claude", [
        { id: "1", name: "spec.pdf", mimeType: "application/pdf", kind: "file", size: 1 },
      ]),
    ).toContain("spec.pdf");
    expect(titleFromPrompt("Fix the sidebar", "claude")).toBe("claude · Fix the sidebar");
  });
});

describe("naming a session by its first exchange", () => {
  const base = () => {
    const session = newSession("claude", "/tmp/a");
    session.blocks = [{ id: "u1", role: "user", text: "hi" }];
    return session;
  };

  it("matches only a title still cut from the first prompt", () => {
    const session = base();
    session.title = titleFromPrompt("hi", "claude");
    expect(hasPromptTitle(session)).toBe(true);
    // A title the model wrote, or the user typed, is never replaced.
    expect(hasPromptTitle({ ...session, title: "claude · Fix session links" })).toBe(false);
    // No prompt was sent yet: nothing to compare with.
    expect(hasPromptTitle({ ...session, blocks: [] })).toBe(false);
    const asked = { ...base(), blocks: [{ id: "u1", role: "user" as const, text: "Fix the sidebar" }] };
    asked.title = titleFromPrompt("Fix the sidebar", "claude");
    expect(hasPromptTitle(asked)).toBe(true);
    expect(hasPromptTitle({ ...asked, title: "claude · Fix the sidebar toggle" })).toBe(false);
  });

  it("reads the first prompt and the first reply, and nothing when either is missing", () => {
    const session = base();
    const text = titleExchange(session, "Cache misses on the signing step.");
    expect(text).toContain("hi");
    expect(text).toContain("What the agent replied:\nCache misses on the signing step.");
    expect(titleExchange(session, "   ")).toBeNull();
    expect(titleExchange({ blocks: [] }, "x")).toBeNull();
  });

  it("asks the model at most once per session, even when it answers nothing", async () => {
    const session = base();
    session.title = titleFromPrompt("hi", "claude");
    const retried = new Set<string>();
    const generate = vi.fn().mockResolvedValue(null);
    // First finished turn: the retry runs and the model gives nothing.
    expect(await retitleFromExchange(session, "Cache misses.", generate, retried)).toBeNull();
    expect(generate).toHaveBeenCalledTimes(1);
    // A second finished turn, same cut title still in place: no extra model call.
    expect(await retitleFromExchange(session, "Fixed.", generate, retried)).toBeNull();
    expect(generate).toHaveBeenCalledTimes(1);
    // A failing pass is claimed too, and another session is independent.
    const failing = vi.fn().mockRejectedValue(new Error("signed out"));
    const other = { ...session, id: "other" };
    await expect(retitleFromExchange(other, "x", failing, retried)).rejects.toThrow();
    await retitleFromExchange(other, "y", failing, retried);
    expect(failing).toHaveBeenCalledTimes(1);
    const fresh = vi.fn().mockResolvedValue({ title: "Slow CI cache", workItem: null });
    expect(await retitleFromExchange({ ...session, id: "third" }, "z", fresh, retried)).toEqual({ title: "Slow CI cache", workItem: null });
  });

  it("does not ask, or use up the attempt, when there is nothing to base a title on", async () => {
    const retried = new Set<string>();
    const generate = vi.fn().mockResolvedValue(null);
    const session = base();
    session.title = titleFromPrompt("hi", "claude");
    await retitleFromExchange(session, "   ", generate, retried);
    await retitleFromExchange({ ...session, title: "claude · Typed by the user" }, "reply", generate, retried);
    expect(generate).not.toHaveBeenCalled();
    expect(retried.size).toBe(0);
  });

  it("asks no model when a phone wrote in the chat", async () => {
    const generate = vi.fn().mockResolvedValue(null);
    const session = base();
    session.blocks = [...session.blocks, { id: "p", role: "user", text: "and this", origin: "phone" }];
    expect(await retitleFromExchange(session, "Cache misses.", generate, new Set())).toBeNull();
    expect(generate).not.toHaveBeenCalled();
    session.blocks = session.blocks.slice(0, -1);
    await retitleFromExchange(session, "Cache misses.", generate, new Set());
    expect(generate).toHaveBeenCalledOnce();
  });
});
