import { invitationLink } from "./anteIdentity";
import { BottomSheet, RNHostView } from "@expo/ui";
import { useEffect, useRef, useState } from "react";
import { Image, Pressable, Text, TextInput, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { themedStyles, useColors, useScheme } from "@/ui/theme";

import boxLogo from "../../../assets/images/ante-box.png";
import { boxSheetLink, checkBoxCode, isBoxLink } from "./boxPairing";

/**
 * Ante Desktop issues a private invitation link. Ante Box shows a name and a one-time code
 * instead. A desktop invitation pasted into the Box field still works; a pasted Box link does not.
 */
export function PairingLinkSheet({
  isPresented,
  sandbox,
  retryHost,
  onDismiss,
  onReview,
}: {
  isPresented: boolean;
  sandbox: boolean;
  onDismiss: () => void;
  retryHost: string | null;
  onReview: (link: string) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const { bottom, left, right } = useSafeAreaInsets();
  const input = useRef<TextInput>(null);
  const [entry, setEntry] = useState<string | null>(null);
  const link = entry ?? (sandbox ? retryHost ?? "" : "");
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const codeInput = useRef<TextInput>(null);
  // Focused once the sheet is up, as focusing during its slide drops the keyboard.
  useEffect(() => {
    if (!isPresented) return;
    const field = sandbox && retryHost ? codeInput : input;
    const timer = setTimeout(() => field.current?.focus(), 350);
    return () => clearTimeout(timer);
  }, [isPresented, sandbox, retryHost]);
  const clear = () => {
    setEntry(null);
    setCode("");
    setProblem(null);
  };
  const dismiss = () => {
    clear();
    onDismiss();
  };
  const invitation = invitationLink.test(link.trim());
  const validation = sandbox && !invitation && code.trim() ? checkBoxCode(code) : null;
  const issue = sandbox && isBoxLink(link)
    ? "Enter the name and code shown on your Box, not a link."
    : problem ?? validation?.problem;
  const ready = !!link.trim() && !issue && (!sandbox || !!validation?.normalized || invitation);
  const review = () => {
    if (!ready) return;
    let value: string;
    try {
      value = sandbox ? boxSheetLink(link, code) : link.trim();
    } catch (reason) {
      // A typo is caught here, before the Box sees it and the code is used up.
      setProblem(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    clear();
    onReview(value);
  };
  return (
    <BottomSheet
      isPresented={isPresented}
      onDismiss={dismiss}
      contentPadding={0}
      containerColor={colors.sheet}
    >
      <RNHostView matchContents={{ vertical: true }}>
        <View style={[styles.sheet, {
          width,
          paddingLeft: left + 24,
          paddingRight: right + 24,
          paddingBottom: Math.max(bottom, 16) + 8,
        }]}>
          {sandbox && <Image source={boxLogo} style={styles.logo} accessible={false} />}
          <Text accessibilityRole="header" style={styles.title}>
            {sandbox ? "Enter Box name and code" : "Paste Desktop invitation"}
          </Text>
          <Text style={styles.hint}>
            {sandbox
              ? "Use the name and one-time code on your trusted Box console. If the Box uses Tailscale, connect this phone to the same Tailscale network first."
              : "On your Mac, choose Copy pairing link and leave the dialog open. Check the Mac name and four words before connecting."}
          </Text>
          <TextInput
            ref={input}
            accessibilityLabel={sandbox ? "Box name or address" : "Desktop invitation"}
            placeholder={sandbox ? "Name or address, like ante-box-alpha" : "Paste Desktop invitation"}
            placeholderTextColor={colors.muted}
            value={link}
            onChangeText={(value) => {
              setEntry(value);
              setProblem(null);
            }}
            onSubmitEditing={sandbox ? () => codeInput.current?.focus() : review}
            autoCapitalize="none"
            autoCorrect={false}
            // A desktop link carries the pairing secret; a Box name does not.
            secureTextEntry={!sandbox}
            returnKeyType={sandbox ? "next" : "go"}
            keyboardAppearance={scheme}
            cursorColor={colors.accent}
            selectionColor={colors.accent}
            style={styles.input}
          />
          {sandbox && (
            <TextInput
              ref={codeInput}
              accessibilityLabel="One-time code"
              placeholder="Code, like 7-cobalt-fjord-ember-delta"
              placeholderTextColor={colors.muted}
              value={code}
              onChangeText={(value) => {
                setCode(value);
                setProblem(null);
              }}
              onSubmitEditing={review}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              returnKeyType="go"
              keyboardAppearance={scheme}
              cursorColor={colors.accent}
              selectionColor={colors.accent}
              style={styles.input}
            />
          )}
          {issue ? (
            <Text accessibilityRole="alert" style={styles.problem}>{issue}</Text>
          ) : validation?.hint ? (
            <Text style={styles.hint}>{validation.hint}</Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={!ready}
            onPress={review}
            style={({ pressed }) => [
              styles.button,
              !ready && styles.dimmed,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.buttonLabel}>Review</Text>
          </Pressable>
        </View>
      </RNHostView>
    </BottomSheet>
  );
}

const useStyles = themedStyles((colors) => ({
  logo: { width: 44, height: 44, borderRadius: 11, alignSelf: "center" },
  sheet: {
    paddingTop: 28,
    gap: 16,
  },
  title: {
    color: colors.content,
    fontSize: 20,
    fontWeight: "600",
    textAlign: "center",
  },
  hint: {
    color: colors.muted,
    fontSize: 15,
    lineHeight: 21,
    textAlign: "center",
    marginTop: -6,
  },
  input: {
    color: colors.content,
    fontSize: 16,
    backgroundColor: colors.background,
    borderRadius: 16,
    paddingHorizontal: 16,
    paddingVertical: 15,
  },
  button: {
    backgroundColor: colors.inverseSurface,
    borderRadius: 32,
    padding: 17,
    alignItems: "center",
  },
  buttonLabel: { color: colors.inverse, fontSize: 16, fontWeight: "600" },
  problem: { color: colors.deletions, fontSize: 14, lineHeight: 19, textAlign: "center", marginTop: -6 },
  dimmed: { opacity: 0.4 },
  pressed: { opacity: 0.8 },
}));
