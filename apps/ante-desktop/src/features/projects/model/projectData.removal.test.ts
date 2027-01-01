import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  listSessionsByProject: vi.fn(),
  deleteChats: vi.fn(),
  archiveChats: vi.fn(),
}));
vi.mock("../../sessions/data/sessionStore", () => store);
vi.mock("./projectLogos", () => ({ clearProjectLogo: vi.fn(async () => undefined) }));
vi.mock("./chatBackground", () => ({ clearProjectChatBackground: vi.fn(async () => undefined) }));

import { newSession } from "../../sessions/model/session";
import { forgetUnsaved, holdUnsaved, unsavedChats } from "../../sessions/model/unsavedChats";
import { projectSessionCount, removeProjectData } from "./projectData";

beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: new EventTarget(),
  });
  store.listSessionsByProject.mockReset().mockResolvedValue([{ id: "s1" }, { id: "s2" }]);
  store.deleteChats.mockReset().mockResolvedValue(undefined);
  store.archiveChats.mockReset().mockResolvedValue(undefined);
  for (const { id } of unsavedChats()) forgetUnsaved(id);
});

describe("removeProjectData sessions", () => {
  it("deletes conversations by default", async () => {
    await removeProjectData("/work/app");
    expect(store.deleteChats.mock.calls.map(([ids]) => [...ids])).toEqual([["s1", "s2"]]);
    expect(store.archiveChats).not.toHaveBeenCalled();
  });

  it("deletes those that are open or were never saved, and what only shows up once their lead is gone", async () => {
    holdUnsaved({ ...newSession("claude", "/work/app/"), id: "never-saved" });
    holdUnsaved({ ...newSession("claude", "/work/other"), id: "other" });
    expect(await projectSessionCount("/work/app")).toBe(3);
    store.deleteChats.mockImplementationOnce(async () => void store.listSessionsByProject.mockResolvedValue([{ id: "worker" }]));
    await removeProjectData("/work/app", { sessionIds: ["open"] });
    expect(store.deleteChats.mock.calls.map(([ids]) => [...ids])).toEqual([["s1", "s2", "never-saved", "open"], ["worker"]]);
  });

  it("says so when they cannot be listed or one is left", async () => {
    store.deleteChats.mockRejectedValue(new Error("1 of 2 left"));
    await expect(removeProjectData("/work/app")).rejects.toThrow("1 of 2 left");
    store.listSessionsByProject.mockRejectedValue(new Error("disk I/O error"));
    await expect(removeProjectData("/work/app", { sessions: "archive" })).rejects.toThrow("disk I/O error");
    expect(store.archiveChats).not.toHaveBeenCalled();
  });

  it("archives stored and open conversations without deleting any", async () => {
    await removeProjectData("/work/app", {
      sessions: "archive",
      sessionIds: ["s2", "open"],
    });
    expect(store.deleteChats).not.toHaveBeenCalled();
    expect(store.archiveChats.mock.calls.map(([ids]) => [...new Set(ids)])).toEqual([["s1", "s2", "open"]]);
  });

  it("leaves conversations untouched when asked to keep them", async () => {
    await removeProjectData("/work/app", { sessions: "keep" });
    expect(store.deleteChats).not.toHaveBeenCalled();
    expect(store.archiveChats).not.toHaveBeenCalled();
  });
});
