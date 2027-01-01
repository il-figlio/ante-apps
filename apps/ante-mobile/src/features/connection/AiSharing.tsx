import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { themedStyles } from "@/ui/theme";
import { usePrivacyPolicy } from "./PrivacyPolicy";
import { useConnection } from "./ConnectionProvider";
import { displayHostName } from "./invitation";

/** The choice for the paired computer, saved before it counts. */
function useChoice(onDone?: () => void) {
  const { pairing, aiConsent, setAiConsent } = useConnection();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const choose = async (agreed: boolean) => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await setAiConsent(agreed);
      onDone?.();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };
  return { name: displayHostName(pairing?.desktop.name ?? "") || "your computer", aiConsent, saving, error, choose };
}

/** What is shared and who receives it: the same words after pairing and in Settings. */
function Explanation({ name }: { name: string }) {
  const { openPrivacyPolicy, privacyPolicy } = usePrivacyPolicy();
  const styles = useStyles();
  return (
    <>
      <Text style={styles.text}>
        Ante is the coding agent on {name}. When you ask Ante to work from this phone, {name} sends the following
        to the AI provider configured there.
      </Text>
      <View style={styles.list}>
        {[
          "your messages, answers and attachments",
          "the conversation so far",
          "project files, changes and command output the agent uses",
        ].map((item) => (
          <View key={item} style={styles.item}>
            <Text style={styles.text}>•</Text>
            <Text style={[styles.text, styles.itemText]}>{item}</Text>
          </View>
        ))}
      </View>
      <Text style={styles.text}>
        The provider may be Anthropic, OpenAI or another service. Its terms and privacy policy apply.
      </Text>
      <Text style={styles.text}>
        If you don’t agree, you can still read conversations and files, stop an agent and deny requests. This choice covers
        this phone only. It doesn’t change what you do on {name}, or work that is already running there.
      </Text>
      {privacyPolicy}
      <Pressable accessibilityRole="link" onPress={openPrivacyPolicy} style={styles.policyLink}>
        <Text style={styles.link}>Privacy policy</Text>
      </Pressable>
    </>
  );
}

function Choices({ aiConsent, saving, error, choose, row }: ReturnType<typeof useChoice> & { row?: boolean }) {
  const styles = useStyles();
  return (
    <>
      {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
      {aiConsent !== "agreed" ? (
        <Pressable accessibilityRole="button" disabled={saving} style={[styles.primary, row && styles.half]} onPress={() => void choose(true)}>
          <Text style={styles.primaryLabel}>Agree</Text>
        </Pressable>
      ) : null}
      {aiConsent !== "declined" ? (
        <Pressable accessibilityRole="button" disabled={saving} style={[styles.secondary, row && styles.half]} onPress={() => void choose(false)}>
          <Text style={styles.secondaryLabel}>{aiConsent === "agreed" ? "Stop sharing from this phone" : "Not now"}</Text>
        </Pressable>
      ) : null}
    </>
  );
}

/** The choice in Settings. */
export function AiSharing({ onDone }: { onDone?: () => void }) {
  const styles = useStyles();
  const choice = useChoice(onDone);
  return (
    <View style={styles.body}>
      <Text style={styles.state}>
        {choice.aiConsent === "agreed" ? "AI sharing is on for this phone." : "AI sharing is off for this phone."}
      </Text>
      <Explanation name={choice.name} />
      <Choices {...choice} />
    </View>
  );
}

/** Asked once for each paired computer, before its workspace opens. Both answers stay in view while the text scrolls. */
export function AiSharingScreen() {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const choice = useChoice();
  const scroll = useRef<ScrollView>(null);
  const { width, height } = useWindowDimensions();
  const row = height - insets.top - insets.bottom < 440 && width - insets.left - insets.right >= 300;
  useEffect(() => {
    if (choice.error) scroll.current?.scrollTo({ y: 0, animated: false });
  }, [choice.error]);
  return (
    <View style={[styles.screen, { paddingLeft: insets.left, paddingRight: insets.right }]}>
      <ScrollView ref={scroll} contentContainerStyle={[styles.content, { paddingTop: insets.top + 24 }]}>
        {choice.error ? <Text accessibilityRole="alert" style={styles.error}>{choice.error}</Text> : null}
        <Text accessibilityRole="header" style={styles.title}>Sharing with{"\n"}AI providers</Text>
        <View style={styles.body}>
          <Explanation name={choice.name} />
        </View>
      </ScrollView>
      <View style={[styles.footer, row && styles.row, { paddingBottom: insets.bottom + 8 }]}>
        <Choices {...choice} row={row} error="" />
      </View>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  policyLink: { minHeight: 44, justifyContent: "center", alignSelf: "flex-start" },
  screen: { flex: 1, backgroundColor: colors.background },
  content: { width: "100%", maxWidth: 640, alignSelf: "center", paddingHorizontal: 24, paddingBottom: 24, gap: 20 },
  row: { flexDirection: "row", gap: 12 },
  half: { flex: 1, paddingHorizontal: 8, justifyContent: "center" },
  footer: { width: "100%", maxWidth: 640, alignSelf: "center", paddingHorizontal: 24, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.stroke },
  title: { color: colors.content, fontSize: 34, lineHeight: 40, fontWeight: "600" },
  body: { gap: 16, paddingHorizontal: 4 },
  list: { gap: 6 },
  item: { flexDirection: "row", gap: 8 },
  itemText: { flex: 1 },
  text: { color: colors.content, fontSize: 16, lineHeight: 23 },
  link: { color: colors.content, fontSize: 16, textDecorationLine: "underline" },
  state: { color: colors.muted, fontSize: 15 },
  error: { color: colors.deletions, fontSize: 14, lineHeight: 21 },
  primary: { padding: 17, borderRadius: 32, alignItems: "center", backgroundColor: colors.inverseSurface },
  primaryLabel: { color: colors.inverse, textAlign: "center", fontSize: 16, fontWeight: "600" },
  secondary: { padding: 14, alignItems: "center" },
  secondaryLabel: { color: colors.content, fontSize: 16, textAlign: "center" },
}));
