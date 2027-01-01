import type { Palette } from "@/ui/theme";

// Shared visual definitions only. A local example never loads the session composer.
export const BUTTON = 36;
/** Gap between the round buttons and the composer's edge. */
export const EDGE = 7;
export const COLLAPSED = BUTTON + EDGE * 2;
export const RADIUS = COLLAPSED / 2;
export const BOTTOM_ROW = BUTTON + EDGE * 2;
export const INPUT_MIN = 64;
/** A compact field's least height once it has its own row: two lines. */
export const INPUT_MIN_COMPACT = 60;
export const INPUT_MAX = 160;
/** Inset from the screen edges: roomier as a pill, wider as a card. */
export const MARGIN_COLLAPSED = 20;
export const MARGIN_EXPANDED = 12;
const LINE_HEIGHT = 22;
const INPUT_PADDING = 8;

export function composerLineHeight(scale: number) {
  return Math.ceil(LINE_HEIGHT * scale) + INPUT_PADDING * 2;
}

export const composerStyles = (colors: Palette) => ({
  context: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 15,
    fontWeight: "500",
  },
  branch: {
    color: colors.muted,
    fontWeight: "400",
  },
  input: {
    flex: 1,
    paddingTop: INPUT_PADDING,
    paddingBottom: INPUT_PADDING,
    color: colors.content,
    fontSize: 17,
    lineHeight: LINE_HEIGHT,
    textAlignVertical: "top",
  },
  round: {
    width: BUTTON,
    height: BUTTON,
    borderRadius: BUTTON / 2,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.fill,
  },
  roundPrimary: {
    backgroundColor: colors.inverseSurface,
  },
  pressed: {
    opacity: 0.6,
  },
  disabled: {
    opacity: 0.4,
  },
} as const);
