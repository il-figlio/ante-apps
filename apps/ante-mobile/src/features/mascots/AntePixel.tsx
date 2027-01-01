import { View } from "react-native";

import { anteRects, type AnteVariant } from "./antePixels";
import { PIXEL_GRID } from "./pixelMascots";

/** A pixel Ante mark, drawn with Views like PixelMascot (no SVG dependency). */
export function AntePixel({
  variant,
  color,
  size = 22,
}: {
  variant: AnteVariant;
  color: string;
  size?: number;
}) {
  const unit = size / PIXEL_GRID;
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden>
      {anteRects(variant, color).map(({ x, y, w, h, fill }, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: x * unit,
            top: y * unit,
            width: w * unit,
            height: h * unit,
            backgroundColor: fill,
          }}
        />
      ))}
    </View>
  );
}
