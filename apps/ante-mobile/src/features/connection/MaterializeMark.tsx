import { requireNativeView } from "expo";
import { type ViewProps } from "react-native";
import { useMemo } from "react";
import { useReducedMotion } from "react-native-reanimated";
import { defaultIdentity, type AnteIdentity } from "@ante/identity";

import { AnteMascot } from "@/features/mascots/AnteMascot";
import { hasMaterializeMark, hasMaterializeSprite } from "./nativeLink";
import { spriteMask } from "./spriteMask";

type Props = ViewProps & {
  reduceMotion: boolean;
  duration: number;
  /** A sprite mask (see spriteMask.ts); without it the view forms the Antigma mark. */
  maskSize?: number;
  palette?: string[];
  mask?: string;
};
const NativeView = hasMaterializeMark
  ? requireNativeView<Props>("AnteLink", "MaterializeMarkView")
  : null;

/** The hero Ante: the default mascot, in the default palette. */
export const HERO_IDENTITY: AnteIdentity = {
  ...defaultIdentity("ante-hero"),
  body: "ante-mascot",
  eyes: "open",
  glasses: "none",
  blush: false,
  restingMood: "idle",
  emote: "none",
  background: "none",
};

/**
 * The Ante Studio outro with an Ante for its shape: noise glyphs that lock into the mascot's
 * pixels, in its own colours, drawn natively. Touch stirs the cells back into noise and they
 * settle again; Reduce Motion shows it formed. A build whose view only knows the Antigma mark
 * (or has none) shows the static mascot instead, drawn from the same identity.
 */
export function MaterializeMark({
  size,
  identity = HERO_IDENTITY,
}: {
  size: number;
  identity?: AnteIdentity;
}) {
  const reduceMotion = useReducedMotion();
  const sprite = useMemo(() => (hasMaterializeSprite ? spriteMask(identity) : null), [identity]);
  if (!NativeView || !sprite)
    return <AnteMascot ante={{ id: "ante-hero", color: identity.color, identity }} size={size} still />;
  return (
    <NativeView
      reduceMotion={reduceMotion}
      duration={2.4}
      maskSize={sprite.size}
      palette={sprite.palette}
      mask={sprite.cells}
      style={{ width: size, height: size }}
      accessibilityLabel="Ante"
      accessibilityRole="image"
    />
  );
}
