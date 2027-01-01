// Copied from src/features/projects/model/projectMascots.ts in the desktop app. Keep the two in sync.
/**
 * 8×8 pixel Antes used in place of a project's color dot: the Ante and its
 * poses and accessories, matching the roster in Ante Desktop.
 *
 * '#' paints the project color, '.' stays transparent so the surface shows
 * through — eyes and gaps are holes, like the arcade sprites they borrow from.
 *
 * Each mascot has two frames: `rest`, and `talk` swapped in on a loop while the
 * project has a turn in flight, where the Ante's feet shuffle.
 */
const GRID = 8;

type MascotRows = readonly string[];

export type ProjectMascot = {
  name: string;
  rest: MascotRows;
  talk: MascotRows;
  /** SVG path data over an 8×8 viewBox, one per frame. */
  restPath: string;
  talkPath: string;
};

const REST: Record<string, MascotRows> = {
  // The Ante itself, reduced from the brand artwork in @ante/identity: two
  // antennae over a crown, the widest row carrying its side arms, two eye
  // holes, a tapering body and two feet.
  ante: [
    ".#....#.",
    "..####..",
    ".######.",
    "########",
    ".#.##.#.",
    ".######.",
    "..####..",
    ".#....#.",
  ],
  // Arms up, as in the brand's cheer pose.
  cheer: [
    ".#....#.",
    "#.####.#",
    "########",
    ".######.",
    ".#.##.#.",
    ".######.",
    "..####..",
    ".#....#.",
  ],
  // Wearing shades: one dark band with two wide lenses.
  shades: [
    ".#....#.",
    "..####..",
    ".######.",
    "########",
    "#..##..#",
    ".######.",
    "..####..",
    ".#....#.",
  ],
  // One eye shut.
  wink: [
    ".#....#.",
    "..####..",
    ".######.",
    "########",
    ".#.####.",
    ".######.",
    "..####..",
    ".#....#.",
  ],
};

/** Each pose shuffles its feet apart while its project has a turn in flight. */
const TALK: Record<string, MascotRows> = Object.fromEntries(
  Object.entries(REST).map(([name, rows]) => [name, [...rows.slice(0, 7), "#......#"]]),
);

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

export const PROJECT_MASCOTS: readonly ProjectMascot[] = Object.entries(
  REST,
).map(([name, rest]) => ({
  name,
  rest,
  talk: TALK[name],
  restPath: mascotPath(rest),
  talkPath: mascotPath(TALK[name]),
}));

export const MASCOT_GRID = GRID;

/**
 * The Ante's own silhouette: what a project shows unless someone picks another
 * mascot for it, and what any name this build does not know falls back to.
 */
export const ANTE_MASCOT = "ante";

const ANTE = PROJECT_MASCOTS.find((mascot) => mascot.name === ANTE_MASCOT)!;

/**
 * A project's mascot: the Ante, or the Ante pose picked for it in the project
 * menu. A saved pick from before (a crab, an invader) is not in the roster and
 * draws the Ante.
 */
export function projectMascot(
  /** Kept so callers still read as "this project's mascot". */
  _project: string,
  name?: string | null,
): ProjectMascot {
  const chosen = name
    ? PROJECT_MASCOTS.find((mascot) => mascot.name === name)
    : undefined;
  return chosen ?? ANTE;
}
