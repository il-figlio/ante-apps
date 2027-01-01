import { Text, View } from "react-native";

import { themedStyles } from "@/ui/theme";

/** What a screen shows when the paired desktop does not serve what it needs. */
export function NotAvailable({ what }: { what?: string }) {
  const styles = useStyles();
  return (
    <View style={styles.root} accessibilityRole="summary">
      <Text style={styles.title}>Not available with this desktop</Text>
      <Text style={styles.body}>
        {what ? `${what} is` : "This is"} managed on the desktop.
      </Text>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  root: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
    gap: 8,
  },
  title: { color: colors.content, fontSize: 17, fontWeight: "600", textAlign: "center" },
  body: { color: colors.muted, fontSize: 15, textAlign: "center" },
}));
