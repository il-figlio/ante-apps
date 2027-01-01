import {
  BRAND_COLORS,
  MASCOT_COLS,
  MASCOT_NEUTRAL,
  MASCOT_ROWS_COUNT,
  MASCOT_WALKING,
  hashId,
} from "@ante/identity";
import type { ProjectIconColors } from "../../settings/model/appearance";

/**
 * Projects and tab groups are drawn as Antes (see `ProjectMascot`), tinted by
 * Settings > Appearance > Project icons. This module keeps the colors that
 * choice resolves to and the pixel helpers other sprites in the app share.
 */
type MascotRows = readonly string[];

export type MascotFrames = {
  rest: MascotRows;
  talk: MascotRows;
  /** SVG path data over the frame's grid, one per frame. */
  restPath: string;
  talkPath: string;
};

/** The brand artwork's half-pixel grid. */
export const MASCOT_GRID_COLS = MASCOT_COLS;
export const MASCOT_GRID_ROWS = MASCOT_ROWS_COUNT;

/** The Ante oranges a project is dealt under the "Ante oranges" choice. */
const ANTE_ORANGES = [BRAND_COLORS.accent, BRAND_COLORS.accent2, BRAND_COLORS.accentInk];

/**
 * The color a project's Ante is drawn in. `own` is the project's color, and
 * `accent` the theme accent resolved to a concrete color. Monochrome is the
 * brand's dim grey, which reads on both light and dark surfaces and keeps the
 * Ante's dark eyes visible, unlike the text color.
 */
export function projectIconColor(
  mode: ProjectIconColors,
  project: string,
  own: string,
  accent: string,
): string {
  if (mode === "ante") return ANTE_ORANGES[hashId(project) % ANTE_ORANGES.length];
  if (mode === "accent") return accent;
  if (mode === "monochrome") return BRAND_COLORS.dim;
  return own;
}

/**
 * Names that seed an Ante's default name ("AnteCrab", "AnteShroom") until
 * someone renames it. Names only: no creature is drawn anywhere any more.
 */
export const ANTE_NAME_SEEDS: readonly string[] = [
  "invader",
  "robot",
  "cat",
  "skull",
  "crab",
  "mushroom",
  "rocket",
  "dino",
  "frog",
];

/** Merges each row's filled runs into one rect so the path stays short. */
export function mascotPath(rows: MascotRows): string {
  let path = "";
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (row[x] !== "#") {
        x += 1;
        continue;
      }
      let run = 1;
      while (row[x + run] === "#") run += 1;
      path += `M${x} ${y}h${run}v1h-${run}z`;
      x += run;
    }
  });
  return path;
}

function frames(rest: MascotRows, talk: MascotRows): MascotFrames {
  return { rest, talk, restPath: mascotPath(rest), talkPath: mascotPath(talk) };
}

/** The neutral brand Ante on its half-pixel grid, for pictures 40 px and up. */
export const ANTE_ARTWORK = frames(MASCOT_NEUTRAL, MASCOT_WALKING);
