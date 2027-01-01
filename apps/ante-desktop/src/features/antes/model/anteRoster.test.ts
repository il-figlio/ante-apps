// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  addAnteProject,
  createAnte,
  findAnte,
  listAntes,
  anteLook,
  anteProjectsPhrase,
  anteWorksOn,
  removeAnte,
  removeAnteProject,
  reorderAntes,
  saveAnteName,
  updateAnte,
} from "./ante";
import { saveTabGroupLabel } from "../../workspace/model/tabGroups";
import { anteBackgroundKey, anteChatBackground } from "./anteBackground";
import { saveProjectChatBackgroundSettings } from "../../projects/model/projectChatBackground";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("gives each new Ante a mascot and color the others are not using", () => {
  const first = createAnte();
  const second = createAnte();
  expect(second.mascot).not.toBe(first.mascot);
  expect(second.color).not.toBe(first.color);
  expect(anteLook(first).name).toBe("Assistant");
  expect(anteLook(second).name).toBe("Assistant 2");
  expect(first.projects).toEqual([]);
});

it("uses the project's label once and keeps names stable as projects and looks change", () => {
  saveTabGroupLabel("/code/site", "Orbit");
  const first = createAnte(["/code/site", "/code/site/"]);
  const second = createAnte(["/code/site"]);
  expect(anteLook(first).name).toBe("Orbit assistant");
  expect(anteLook(second).name).toBe("Orbit assistant 2");
  removeAnte(first.id);
  saveTabGroupLabel("/code/site", "Another label");
  addAnteProject(second.id, "/code/app");
  updateAnte(second.id, (agent) => ({ ...agent, color: "#abcdef" }));
  expect(anteLook(findAnte(second.id)!).name).toBe("Orbit assistant 2");
  saveAnteName(second.id, "Editor");
  expect(anteLook(findAnte(second.id)!).name).toBe("Editor");
  saveAnteName(second.id, "");
  expect(anteLook(findAnte(second.id)!).name).toBe("Assistant");
});

it("skips chosen names regardless of case without renaming legacy agents", () => {
  const legacy = { id: "a", mascot: "cat", projects: [], color: "#abcdef" };
  localStorage.setItem("ante-desktop:ante-roster", JSON.stringify([
    legacy,
    { ...legacy, id: "b", name: "ASSISTANT" },
    { ...legacy, id: "c", name: "Assistant 3" },
  ]));
  const before = listAntes().map(anteLook);
  expect(createAnte(["/one", "/two"]).name).toBe("Assistant 2");
  expect(createAnte(["/code/" + "long".repeat(20)]).name).toBe("Assistant 4");
  expect(listAntes().slice(0, 3).map(anteLook)).toEqual(before);
  expect(findAnte("a")!.name).toBeUndefined();
});

it("adds each project once and takes one away by its path", () => {
  const { id } = createAnte(["/code/app"]);
  addAnteProject(id, "/code/site");
  addAnteProject(id, "/code/app/");
  expect(findAnte(id)?.projects).toEqual(["/code/app", "/code/site"]);
  expect(anteWorksOn(findAnte(id)!, "/code/site/")).toBe(true);
  removeAnteProject(id, "/code/app/");
  expect(findAnte(id)?.projects).toEqual(["/code/site"]);
});

it("keeps the rail's order and forgets a removed Ante", () => {
  const a = createAnte();
  const b = createAnte();
  const c = createAnte();
  reorderAntes([c.id, a.id, b.id]);
  expect(listAntes().map((ante) => ante.id)).toEqual([c.id, a.id, b.id]);
  removeAnte(a.id);
  expect(listAntes().map((ante) => ante.id)).toEqual([c.id, b.id]);
});

it("names its projects the way a sentence would", () => {
  const project = (name: string) => ({ path: `/code/${name}`, name });
  expect(anteProjectsPhrase([])).toBe("");
  expect(anteProjectsPhrase([project("app")])).toBe("app");
  expect(
    anteProjectsPhrase([project("app"), project("site"), project("api")]),
  ).toBe("app, site and api");
});

it("forgets its background along with the Ante", () => {
  const ante = createAnte();
  saveProjectChatBackgroundSettings(anteBackgroundKey(ante.id), {
    path: "/bg/ante.png",
    emptyOpacity: 0.24,
    sessionOpacity: 0.24,
    scope: "all",
    effect: "gradient-blur",
  });
  expect(anteChatBackground(ante.id)?.path).toBe("/bg/ante.png");
  removeAnte(ante.id);
  expect(anteChatBackground(ante.id)).toBeNull();
});

it("never rewrites a saved mascot, even one this build retired", () => {
  // The ghost left the roster in 0.17.1. Mapping it while parsing would have
  // rewritten the stored value the next time anything saved this Ante.
  localStorage.setItem(
    "ante-desktop:ante-roster",
    JSON.stringify([{ id: "a1", mascot: "ghost", color: "#aabbcc", projects: [] }]),
  );

  const [ante] = listAntes();
  expect(ante!.mascot).toBe("ghost");

  updateAnte("a1", (entry) => entry);
  const stored = JSON.parse(localStorage.getItem("ante-desktop:ante-roster")!);
  expect(stored[0].mascot).toBe("ghost");

  // It is still named using the current brand, at the point the name is read.
  const name = anteLook(ante!).name;
  expect(name).not.toBe("AnteGhost");
  expect(name).not.toBe("Ante");
});
