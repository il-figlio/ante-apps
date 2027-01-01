import { Text, View } from "react-native";

import { themedStyles } from "@/ui/theme";

/**
 * A small pixel-style "NEW" tag, as on the desktop's Settings rail: a caps label on an accent
 * block whose corners step in one pixel at a time (stacked bars, not a border radius), so it stays crisp.
 */
export function PixelNewBadge() {
  const styles = useStyles();
  return (
    <View accessible accessibilityRole="text" accessibilityLabel="New" style={styles.badge}>
      <View style={[styles.bar, styles.step2]} />
      <View style={[styles.bar, styles.step1]} />
      <View style={styles.body}>
        <Text style={styles.label}>NEW</Text>
      </View>
      <View style={[styles.bar, styles.step1]} />
      <View style={[styles.bar, styles.step2]} />
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  badge: { marginRight: 8 },
  bar: { height: 2, backgroundColor: colors.accent },
  step1: { marginHorizontal: 2 },
  step2: { marginHorizontal: 4 },
  body: { backgroundColor: colors.accent, paddingHorizontal: 6, paddingVertical: 1 },
  label: {
    color: colors.sheet,
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 1,
    lineHeight: 14,
  },
}));
