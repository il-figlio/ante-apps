import { Linking, Text, View } from "react-native";

import { themedStyles, withAlpha } from "@/ui/theme";

const contact = "support@example.invalid";

export function InstallCommand() {
  const styles = useStyles();
  return (
    <View style={styles.root}>
      <Text style={styles.question}>Don’t have Ante Desktop?</Text>
      <View style={styles.note}>
        <Text style={styles.body}>Request the Ante Desktop Mac installer or an Ante Box trial. Keep pairing links and codes private.</Text>
        <Text
          selectable
          accessibilityRole="link"
          style={styles.contact}
          onPress={() => void Linking.openURL(`mailto:${contact}`).catch(() => {
            // The address remains selectable on devices without Mail.
          })}
        >{contact}</Text>
      </View>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  root: { gap: 8, paddingTop: 4 },
  question: { color: withAlpha(colors.content, 0.7), fontSize: 13 },
  note: {
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: withAlpha(colors.content, 0.08),
  },
  body: { color: colors.content, fontSize: 13, lineHeight: 18 },
  contact: { color: colors.accent, fontSize: 14, fontWeight: "600", paddingVertical: 10 },
}));
