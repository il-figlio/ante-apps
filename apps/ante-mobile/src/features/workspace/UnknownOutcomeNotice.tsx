import { Alert, Pressable, Text, View } from "react-native";

import { themedStyles } from "@/ui/theme";

import { CHECK_BEFORE_SENDING, DISMISS_WARNING } from "./pendingCommands";
import { useUnknownOutcome } from "./WorkspaceProvider";

/**
 * Shown when the desktop could not say whether a send ran. "Check what happened" comes first;
 * "Send again" is offered only once the check says it never started (or its turn failed), or,
 * when the desktop cannot tell, as the user's own choice. When only the desktop can settle it
 * (a receipt with no sign it ran, or a phone on the local network that cannot check), the user
 * is told where to look and releases the hold only after saying they did. Until then the
 * composer's next send is held back.
 */
export function UnknownOutcomeNotice({ outcomeKey }: { outcomeKey: string | null }) {
  const styles = useStyles();
  const { outcome, reply, check, sendAnyway, unresolved, checkAll, dismiss } = useUnknownOutcome(outcomeKey);
  // The transcript already explains the missing or partial reply.
  // Offer a status lookup here without adding a second warning or a retry.
  if (reply) return (
    <View style={styles.box}>
      {reply.message && !reply.checking ? <Text style={styles.text}>{reply.message}</Text> : null}
      <View style={styles.row}>
        <Pressable accessibilityRole="button" disabled={reply.checking} onPress={() => void reply.check()} style={styles.button}>
          <Text style={styles.label}>{reply.checking ? "Checking…" : "Check reply"}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={reply.dismiss} style={styles.button}>
          <Text style={styles.label}>Dismiss</Text>
        </Pressable>
      </View>
      {unresolved.count > 0 && <UnresolvedLine {...unresolved} onCheck={checkAll} onDismiss={dismiss} />}
    </View>
  );
  if (!outcome) return unresolved.count > 0 ? (
    <View style={styles.box} accessibilityRole="summary">
      <UnresolvedLine {...unresolved} onCheck={checkAll} onDismiss={dismiss} />
    </View>
  ) : null;
  const { checking, step, error, command } = outcome;
  const released = !!command.released;
  const text = checking
    ? "Checking delivery…"
    : error
      ? `Could not check: ${error}`
      : (step?.message ?? (released ? "You can send it again." : CHECK_BEFORE_SENDING));
  return (
    <View style={styles.box} accessibilityRole="alert">
      <Text style={styles.text}>{text}</Text>
      <View style={styles.row}>
        {step?.kind === "ran" ? (
          <Pressable accessibilityRole="button" onPress={sendAnyway} style={styles.button}>
            <Text style={styles.label}>OK</Text>
          </Pressable>
        ) : (
          <>
            {!released && (
              <Pressable accessibilityRole="button" disabled={checking} onPress={() => void check()} style={styles.button}>
                <Text style={styles.label}>Check what happened</Text>
              </Pressable>
            )}
            {step?.kind === "confirm" && !released && (
              <Pressable accessibilityRole="button" onPress={sendAnyway} style={styles.button}>
                <Text style={styles.label}>Send again anyway</Text>
              </Pressable>
            )}
            {step?.kind === "desktop" && !released && (
              <Pressable accessibilityRole="button" onPress={sendAnyway} style={styles.button}>
                <Text style={styles.label}>I checked on the desktop</Text>
              </Pressable>
            )}
          </>
        )}
      </View>
      {unresolved.count > 1 && <UnresolvedLine {...unresolved} onCheck={checkAll} onDismiss={dismiss} />}
    </View>
  );
}

export function unresolvedText({ count, checking, unavailable, refused }: { count: number; checking: boolean; unavailable: boolean; refused?: string | null }) {
  if (checking) return "Checking delivery…";
  const sends = `${count} unresolved ${count === 1 ? "request" : "requests"}`;
  if (refused) return `${sends} ${refused}`;
  return unavailable ? `${sends}. Status unavailable. Try again when connected.` : sends;
}

/** How many sends to this desktop are unresolved, with "Check now" (`command.status` for each). */
function UnresolvedLine({ count, checking, unavailable, refused, onCheck, onDismiss }: {
  count: number; checking: boolean; unavailable: boolean; refused?: string | null; onCheck: () => Promise<void>; onDismiss: () => number;
}) {
  // An explicit, warned choice: only non-send records (rename, archive, configure, cancel, answer,
  // resume) are forgotten; sends keep their records and holds until checked.
  const confirmDismiss = () =>
    Alert.alert("Dismiss unresolved commands?", DISMISS_WARNING, [
      { text: "Cancel", style: "cancel" },
      { text: "Dismiss", style: "destructive", onPress: () => void onDismiss() },
    ]);
  const styles = useStyles();
  return (
    <View style={styles.row}>
      <Text style={styles.text}>{unresolvedText({ count, checking, unavailable, refused })}</Text>
      <Pressable accessibilityRole="button" disabled={checking} onPress={() => void onCheck()} style={styles.button}>
        <Text style={styles.label}>Check now</Text>
      </Pressable>
      <Pressable accessibilityRole="button" disabled={checking} onPress={confirmDismiss} style={styles.button}>
        <Text style={styles.label}>Dismiss</Text>
      </Pressable>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  box: {
    backgroundColor: colors.sheet,
    borderColor: colors.stroke,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  text: {
    color: colors.content,
    fontSize: 13,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: 14,
  },
  button: {
    minHeight: 36,
    justifyContent: "center",
  },
  label: {
    color: colors.accent,
    fontSize: 13,
    fontWeight: "600",
  },
}));
