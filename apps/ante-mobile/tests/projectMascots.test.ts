import { describe, expect, it } from "vitest";

import {
  ANTE_MASCOT,
  PROJECT_MASCOTS,
  projectMascot,
} from "@/features/mascots/projectMascots";
import { pixelLayers, pixelSprite } from "@/features/mascots/pixelMascots";

describe("project mascots", () => {
  it("offers the Ante in place of the retired ghost", () => {
    const names = PROJECT_MASCOTS.map((mascot) => mascot.name);
    expect(names).not.toContain("ghost");
    expect(names).toContain(ANTE_MASCOT);
  });

  it("gives every project the Ante until someone picks otherwise", () => {
    // The phone used to hash a project's path to one of the arcade creatures,
    // so the same project showed an Ante on the desktop and an invader here.
    const picked = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"].map(
      (project) => projectMascot(project).name,
    );
    expect([...new Set(picked)]).toEqual([ANTE_MASCOT]);
    expect(projectMascot("alpha", "shades").name).toBe("shades");
  });

  it("understands the mascot the desktop sends for an explicit Ante", () => {
    // The desktop publishes project.mascot. Once someone picks the Ante there
    // it arrives as "ante", and a phone that did not know the name re-hashed
    // it to a random creature.
    expect(projectMascot("alpha", ANTE_MASCOT).name).toBe(ANTE_MASCOT);
    expect(pixelSprite(ANTE_MASCOT)).toBe(pixelSprite(ANTE_MASCOT));
  });

  it("draws a project still saved as a ghost as the Ante", () => {
    expect(projectMascot("alpha", "ghost").name).toBe(ANTE_MASCOT);
    expect(pixelSprite("ghost")).toBe(pixelSprite(ANTE_MASCOT));
    expect(pixelLayers("ghost", "#ff8800")).toEqual(
      pixelLayers(ANTE_MASCOT, "#ff8800"),
    );
  });

  it("draws the Ante with antennae, two eyes and feet", () => {
    // This file is a copy of the desktop's, and the copies drifted once: the
    // desktop retired the ghost while the phone kept drawing it, so one
    // project had two different icons. Pin the roster and the shape here, so
    // the phone cannot quietly go back to the old mascot on its own. The two files
    // are compared against each other by the release gate, not from here:
    // the desktop's copy lives on its own release branch.
    expect(PROJECT_MASCOTS.map((mascot) => mascot.name)).toEqual([
      "ante", "cheer", "shades", "wink",
    ]);
    const ante = PROJECT_MASCOTS.find((mascot) => mascot.name === ANTE_MASCOT)!;
    expect(ante.rest[4]).toBe(".#.##.#."); // eye holes
    expect(ante.rest[0]).toBe(".#....#."); // antennae
    expect(ante.rest[7]).toBe(".#....#."); // feet
  });

  it("draws a cheer pick as the cheer pose and a retired creature as the Ante", () => {
    // Desktop retired the arcade creatures for Ante poses. The phone kept them,
    // so a project set to "robot" showed a robot here and the Ante there, and
    // "cheer" showed the plain Ante here and the cheer pose there.
    const cheer = projectMascot("alpha", "cheer");
    expect(cheer.name).toBe("cheer");
    expect(cheer.rest).not.toEqual(projectMascot("alpha", ANTE_MASCOT).rest);
    expect(pixelSprite("cheer")).toBe(cheer.rest);
    expect(projectMascot("alpha", "robot").name).toBe(ANTE_MASCOT);
    expect(pixelSprite("robot")).toBe(pixelSprite(ANTE_MASCOT));
    expect(pixelLayers("robot", "#ff8800")).toEqual(pixelLayers(ANTE_MASCOT, "#ff8800"));
  });
});
