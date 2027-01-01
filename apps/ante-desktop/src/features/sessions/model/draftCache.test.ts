import { describe, expect, it } from "vitest";
import type { Attachment } from "./session";
import {
  clearComposerDraft,
  composerHolds,
  getComposerMode,
  handedOverAttachments,
  offerAttachments,
  setComposerMode,
  getComposerDraft,
  getComposerMcpTags,
  setComposerDraft,
  setComposerMcpTags,
} from "./draftCache";
import { newMcpTag } from "./mcpPicker";

describe("draftCache", () => {
  it("returns undefined for a session that never had a draft", () => {
    expect(getComposerDraft("never-seen")).toBeUndefined();
  });

  it("gives back the last text set for a session, across separate reads", () => {
    // This is the actual bug: SessionPane used to keep the composer's text
    // in a component-local ref, so closing a session's pane (unmounting
    // SessionPane) and reopening it - a fresh component instance calling
    // getComposerDraft again - lost whatever was typed. A module-level
    // cache has to answer the same text back on a later, independent read.
    setComposerDraft("s1", "half-typed message");

    expect(getComposerDraft("s1")).toBe("half-typed message");
  });

  it("keeps drafts for different sessions apart", () => {
    setComposerDraft("s2", "draft for session two");
    setComposerDraft("s3", "draft for session three");

    expect(getComposerDraft("s2")).toBe("draft for session two");
    expect(getComposerDraft("s3")).toBe("draft for session three");
  });

  it("treats setting an empty string as clearing the draft", () => {
    setComposerDraft("s4", "something");
    setComposerDraft("s4", "");

    expect(getComposerDraft("s4")).toBeUndefined();
  });

  it("clearComposerDraft removes a stored draft", () => {
    setComposerDraft("s5", "will be cleared");
    clearComposerDraft("s5");

    expect(getComposerDraft("s5")).toBeUndefined();
  });

  it("keeps MCP tag metadata with its session draft", () => {
    const tag = newMcpTag(
      {
        provider: "codex",
        name: "docs",
        scope: "user",
        configPath: "/config.toml",
        transport: "stdio",
      },
      [],
    );
    setComposerDraft("mcp-one", `Ask ${tag.token}`);
    setComposerMcpTags("mcp-one", [tag]);
    setComposerDraft("mcp-two", "Another draft");
    expect(getComposerMcpTags("mcp-one")).toEqual([tag]);
    expect(getComposerMcpTags("mcp-two")).toEqual([]);
    setComposerDraft("mcp-one", "");
    expect(getComposerMcpTags("mcp-one")).toEqual([]);
  });
});

it("a composer that goes leaves its files and its mode for the next one of the same chat", () => {
  const files = [{ id: "f", name: "a.png", previewUrl: "blob:x" }] as unknown as Attachment[];
  const off = offerAttachments("moved", () => files);
  // The new one is made before the old one has gone.
  expect(handedOverAttachments("moved")).toEqual([{ id: "f", name: "a.png" }]);
  off();
  expect(handedOverAttachments("moved")).toEqual([{ id: "f", name: "a.png" }]);
  offerAttachments("moved", () => [])();
  expect(handedOverAttachments("moved")).toEqual([]);

  const mode = { plan: false, operator: false, delegate: false, workers: 2, fleet: { kind: "swarm" as const, cap: 3, items: "a\nb", check: false } };
  setComposerMode("moved", mode);
  expect(getComposerMode("moved")).toEqual(mode);
  expect(composerHolds("moved")).toBe(true);
  setComposerMode("moved", { ...mode, fleet: { kind: "single" } });
  expect(getComposerMode("moved")).toBeUndefined();
});
