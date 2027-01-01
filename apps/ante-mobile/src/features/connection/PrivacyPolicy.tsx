import { useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import policy from "@/generated/privacy.json";
import { themedStyles } from "@/ui/theme";

/** The same readable notice is available before pairing and offline. */
export function usePrivacyPolicy() {
  const [visible, setVisible] = useState(false);
  return {
    openPrivacyPolicy: () => setVisible(true),
    privacyPolicy: visible ? <Policy onClose={() => setVisible(false)} /> : null,
  };
}

function Policy({ onClose }: { onClose: () => void }) {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible presentationStyle="fullScreen" animationType="slide" onRequestClose={onClose}>
      <View
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        style={[
          styles.screen,
          { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
        ]}
      >
        <View style={styles.bar}>
          <Text accessibilityRole="header" style={styles.heading}>Privacy policy</Text>
          <Pressable accessibilityRole="button" onPress={onClose} style={styles.close}>
            <Text style={styles.done}>Done</Text>
          </Pressable>
        </View>
        <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}>
          <Text style={styles.label}>{policy.title}</Text>
          {policy.sections.map(({ title, paragraphs }) => (
            <View key={title} style={styles.section}>
              {title ? <Text accessibilityRole="header" style={styles.heading}>{title}</Text> : null}
              {paragraphs.map((text) => <Text key={text} selectable style={styles.text}>{text}</Text>)}
            </View>
          ))}
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = themedStyles((colors) => ({
  screen: { flex: 1, backgroundColor: colors.background },
  bar: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 20,
    paddingRight: 8, paddingVertical: 4, borderBottomWidth: 1, borderColor: colors.stroke, gap: 8,
  },
  heading: { flexShrink: 1, color: colors.content, fontSize: 19, lineHeight: 25, fontWeight: "600" },
  close: { minWidth: 48, minHeight: 44, paddingHorizontal: 12, justifyContent: "center" },
  done: { color: colors.content, fontSize: 17, fontWeight: "600" },
  content: { width: "100%", maxWidth: 640, alignSelf: "center", padding: 20, gap: 22 },
  section: { gap: 12 },
  label: { fontSize: 15, color: colors.muted, lineHeight: 21 },
  text: { fontSize: 16, color: colors.content, lineHeight: 24 },
}));
