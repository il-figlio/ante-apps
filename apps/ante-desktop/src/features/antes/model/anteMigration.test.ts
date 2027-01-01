// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function stubStorage(entries: [string, string][]) {
  const stored = new Map(entries);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  return stored;
}

it("turns each project's Ante into one of its own that works on that project", async () => {
  const stored = stubStorage([
    ["ante-desktop:project-agents", JSON.stringify({ "/code/app": "chat-1" })],
    [
      "ante-desktop:project-agent-profiles",
      JSON.stringify({
        "/code/app": { name: "Skull", claim: "claimed" },
        "/code/site": { claim: "claimed" },
        "/code/off": { claim: "declined" },
      }),
    ],
    ["ante-desktop:tab-group:mascots", JSON.stringify({ "/code/app": "skull" })],
  ]);
  const { isAnteSession, listAntes, anteForSession } = await import("./ante");

  const antes = listAntes();
  expect(antes.map((ante) => ante.projects)).toEqual([
    ["/code/app"],
    ["/code/site"],
  ]);
  expect(anteForSession("chat-1")).toMatchObject({
    name: "Skull",
    mascot: "skull",
    projects: ["/code/app"],
    legacyProject: "/code/app",
  });
  expect(isAnteSession("chat-1")).toBe(true);
  expect(antes[1].sessionId).toBeUndefined();
  expect(
    [...stored.keys()].filter((key) => /agent|antes|profiles/.test(key)),
  ).toEqual([]);
});

it("migrates only once, so a deleted Ante stays deleted", async () => {
  stubStorage([["ante-desktop:antes", JSON.stringify({ "/code/app": "chat-1" })]]);
  const ante = await import("./ante");
  const [only] = ante.listAntes();
  ante.removeAnte(only.id);
  vi.resetModules();
  const again = await import("./ante");
  expect(again.listAntes()).toEqual([]);
});
