import { describe, expect, it } from "vitest";
import {
  ANTE_EYES,
  ANTE_FRIGHT,
  ANTE_GHOSTS,
  ANTE_NEUTRAL_PATH,
  ANTE_ORANGE,
  ANTE_WALKING_PATH,
  anteFramePath,
  anteGhostColor,
} from "./anteSprite";

describe("anteSprite", () => {
  it("has two distinct, well-formed frames", () => {
    expect(anteFramePath("neutral")).toBe(ANTE_NEUTRAL_PATH);
    expect(anteFramePath("walking")).toBe(ANTE_WALKING_PATH);
    expect(ANTE_NEUTRAL_PATH).not.toBe(ANTE_WALKING_PATH);
    for (const d of [ANTE_NEUTRAL_PATH, ANTE_WALKING_PATH]) {
      expect(d.startsWith("M")).toBe(true);
      expect(d.endsWith("Z")).toBe(true);
    }
  });

  it("gives four ghosts four distinct colours, one of them brand orange", () => {
    expect(ANTE_GHOSTS).toHaveLength(4);
    expect(new Set(ANTE_GHOSTS.map((g) => g.color)).size).toBe(4);
    expect(anteGhostColor("orange")).toBe(ANTE_ORANGE);
    expect(anteGhostColor("nope")).toBe(ANTE_ORANGE);
  });

  it("keeps frightened blue apart from every ghost colour", () => {
    for (const ghost of ANTE_GHOSTS) {
      expect(ghost.color).not.toBe(ANTE_FRIGHT.blue.body);
    }
    expect(ANTE_EYES).toHaveLength(2);
  });
});
