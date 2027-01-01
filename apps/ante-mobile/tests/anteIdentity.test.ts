import { describe, expect, it } from "vitest";

import {
  anteConversationId,
  anteForAlert,
  anteForConversation,
  readAnteCatalog,
} from "@/features/connection/anteIdentity";
import { normalizeSelection, selectedWorkspace } from "@/features/connection/selection";
import versionOne from "../compatibility/protocol-v1.json";

describe("Ante compatibility with previous hosts and saved workspaces", () => {
  it("restores a selected Ante and its sessions even outside selected projects", () => {
    const previous = {
      projects: [{ id: "other" }],
      [versionOne.catalog]: [{ id: "a" }, { id: "b" }],
      sessions: [{ id: "s", projectId: "other", [versionOne.anteId]: "a" }],
      capabilities: ["approvals"],
    };
    const catalog = readAnteCatalog(previous);
    const selection = normalizeSelection({ projectIds: [], [versionOne.selection]: ["a", "a", null] });
    expect(selection).toEqual({ projectIds: [], anteIds: ["a"] });
    expect(selectedWorkspace(catalog!, selection)).toEqual({
      projects: [],
      antes: [{ id: "a" }],
      sessions: [{ id: "s", projectId: "other", anteId: "a" }],
      capabilities: ["approvals"],
    });
    expect(previous).toHaveProperty(versionOne.catalog);
  });

  it("honors a current empty selection and never revives a stale one", () => {
    expect(normalizeSelection({ projectIds: [], anteIds: [], [versionOne.selection]: ["x"] }))
      .toEqual({ projectIds: [], anteIds: [] });
    const mixed = {
      projects: [],
      antes: [],
      [versionOne.catalog]: [{ id: "old" }],
      sessions: [{ anteId: "current", [versionOne.anteId]: "previous" }],
    };
    expect(readAnteCatalog(mixed)).toEqual({ projects: [], antes: [], sessions: [{ anteId: "current" }] });
    expect(anteForAlert(mixed.sessions[0])).toBe("current");
    expect(readAnteCatalog({ ...mixed, antes: null })).toBeNull();
  });

  it("retains references for current data and rejects malformed catalogs", () => {
    const current = { projects: [], antes: [], sessions: [{ id: "s", anteId: "a" }] };
    expect(readAnteCatalog(current)).toBe(current);
    expect(readAnteCatalog({ projects: [], sessions: [] })).toBeNull();
    expect(readAnteCatalog({ ...current, sessions: {} })).toBeNull();
    expect(readAnteCatalog(null)).toBeNull();
  });

  it("keeps the exact conversation key used by existing drafts and send receipts", () => {
    const existing = versionOne.conversationPrefix + "a:b";
    expect(anteConversationId("a:b")).toBe(existing);
    expect(anteForConversation(existing)).toBe("a:b");
    expect(anteForConversation("session")).toBeUndefined();
    expect(anteForConversation(undefined)).toBeUndefined();
  });
});
