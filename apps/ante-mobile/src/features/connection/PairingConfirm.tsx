import { useMemo, useState } from "react";
import { Modal, Pressable, Text, View } from "react-native";

import { themedStyles } from "@/ui/theme";
import { useConnection } from "./ConnectionProvider";
import { forgetOutcomeMessage, REVOKE_BOX } from "./forgetDesktop";
import { useAppBlocked } from "./AppLock";
import { useSettledAfter } from "./modalSettle";
import {
  clearPairingRequest,
  planPairing,
  usePairingRequest,
} from "./pairingRequest";

/**
 * The step before any pairing: the desktop's name and its 4-word phrase, to
 * check against the desktop's own screen. A link from outside the scanner gets
 * the full step, and says which desktop it would replace. Nothing pairs until
 * the user taps Connect. Held back while the app is locked or covered, and for a moment after.
 */
export function PairingConfirm() {
  const request = usePairingRequest();
  // Not while the lock or the privacy cover is up, nor until it has left:
  // a Modal can't present over one still dismissing.
  const connection = useConnection();
  const ready = useSettledAfter(useAppBlocked() || connection.restoring || connection.working);
  const [action, setAction] = useState<"verify" | "forget" | null>(null);
  const [notice, setNotice] = useState<ReturnType<typeof forgetOutcomeMessage>>(null);
  const styles = useStyles();
  const result = useMemo(() => {
    if (!request) return null;
    try {
      return {
        plan: planPairing(request.link, request.origin, connection.pairing?.desktop ?? null),
        problem: null,
      };
    } catch (reason) {
      return {
        plan: null,
        problem: reason instanceof Error ? reason.message : "Invalid pairing code",
      };
    }
  }, [request, connection.pairing]);
  if (!ready) return null;
  // An incoming invitation must not replace the Box under a pending check or erase.
  const check = connection.boxCheck;
  if (check || action === "forget" || notice) {
    const verify = async () => {
      if (action) return;
      setAction("verify");
      try {
        await connection.confirmBox();
      } catch {
        setNotice({ title: "Couldn’t save verification", body: "Check the words again or forget this Box.", retry: false });
      } finally {
        setAction(null);
      }
    };
    const forget = async () => {
      if (action) return;
      setAction("forget");
      try {
        // forget detaches the Box and clears its check once the erase is journaled.
        const outcome = check ? await connection.forget() : await connection.retryForget();
        setNotice(forgetOutcomeMessage(outcome, "box"));
      } catch {
        setNotice({ title: "Couldn’t forget this Box", body: `Try again to finish erasing this connection. ${REVOKE_BOX}`, retry: true });
      } finally {
        setAction(null);
      }
    };
    return (
      <Modal visible animationType="fade" transparent onRequestClose={() => { /* Back cannot verify a Box. */ }}>
        <View style={styles.backdrop}>
          <View style={styles.card}>
            {action ? (
              <Text style={styles.note}>{action === "forget" ? "Forgetting this Box…" : "Saving verification…"}</Text>
            ) : notice ? (
              <>
                <Text accessibilityRole="header" style={styles.title}>{notice.title}</Text>
                <Text style={styles.note}>{notice.body}</Text>
                {notice.retry && (
                  <Pressable accessibilityRole="button" onPress={forget} style={styles.action}>
                    <Text style={styles.secondaryLabel}>Retry erase</Text>
                  </Pressable>
                )}
                <Pressable accessibilityRole="button" onPress={() => setNotice(null)} style={styles.action}>
                  <Text style={styles.secondaryLabel}>{check ? "Back to word check" : "Done"}</Text>
                </Pressable>
              </>
            ) : check ? (
              <>
                <Text accessibilityRole="header" style={styles.title}>Verify {check.name}</Text>
                <Text style={styles.note}>
                  On your Box, run “sudo ante-box status” and compare its four security words with these. They are not the
                  one-time code.
                </Text>
                <Text style={styles.phrase} accessibilityLabel={`Phrase: ${check.phrase}`}>
                  {check.phrase}
                </Text>
                <Text style={styles.note}>If they differ, forget this Box to erase its data on this phone.</Text>
                <Text style={styles.note}>
                  No security words on your Box? It needs an update. Forget it here, update it, then pair again.
                </Text>
                <Pressable accessibilityRole="button" onPress={verify} style={[styles.action, styles.primary]}>
                  <Text style={styles.primaryLabel}>Words match</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={forget} style={styles.action}>
                  <Text style={styles.warning}>Don’t match — forget</Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      </Modal>
    );
  }
  if (!request || !result) return null;
  const { plan, problem } = result;
  const connect = () => {
    clearPairingRequest();
    void connection.pair(request.link);
  };
  return (
    <Modal visible animationType="fade" transparent onRequestClose={clearPairingRequest}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          {plan ? (
            <>
              <Text accessibilityRole="header" style={styles.title}>
                Connect to {plan.desktopName}?
              </Text>
              {plan.phrase ? (
                <>
                  <Text style={styles.note}>
                    Match these words on the machine you trust. This phone can run commands there.
                  </Text>
                  <Text style={styles.phrase} accessibilityLabel={`Phrase: ${plan.phrase}`}>
                    {plan.phrase}
                  </Text>
                </>
              ) : (
                <>
                  <Text style={styles.note}>
                    This phone can run commands on this Box. The code works once, and the Box must prove it knows it.
                  </Text>
                  <Text style={styles.warning}>
                    Check that {plan.desktopName} is your Box. Anyone who gave you this name and code can pose as it.
                  </Text>
                </>
              )}
              {plan.replaces ? (
                <Text style={styles.warning}>
                  This will replace {plan.replaces}. This phone will stop
                  following it, but keeps its cached chats. To erase them,
                  cancel and forget it in Settings first.
                  {plan.kind === "invitation" ? null : ` If the words in the next step don’t match, you’ll have to pair ${plan.replaces} again.`}
                </Text>
              ) : null}
              {request.origin !== "scanner" && plan.kind === "invitation" ? (
                <Text style={styles.note}>
                  Link from outside Ante Mobile. Verify the sender before connecting.
                </Text>
              ) : null}
            </>
          ) : (
            <>
              <Text accessibilityRole="header" style={styles.title}>
                Can’t use this link
              </Text>
              <Text style={styles.note}>{problem}</Text>
            </>
          )}
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              onPress={clearPairingRequest}
              style={[styles.action, styles.rowButton]}
            >
              <Text style={styles.secondaryLabel}>{plan ? "Cancel" : "OK"}</Text>
            </Pressable>
            {plan ? (
              <Pressable accessibilityRole="button" onPress={connect} style={[styles.action, styles.primary, styles.rowButton]}>
                <Text style={styles.primaryLabel}>
                  {plan.replaces ? "Replace" : "Connect"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const useStyles = themedStyles((colors) => ({
  backdrop: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
    backgroundColor: "rgba(0,0,0,0.5)",
  },
  card: { backgroundColor: colors.sheet, borderRadius: 24, padding: 24, gap: 14 },
  title: { color: colors.content, fontSize: 20, fontWeight: "600", textAlign: "center" },
  note: { color: colors.muted, fontSize: 15, lineHeight: 21, textAlign: "center" },
  phrase: {
    color: colors.content,
    fontSize: 24,
    fontWeight: "700",
    textAlign: "center",
    paddingVertical: 8,
  },
  warning: { color: colors.deletions, fontSize: 15, lineHeight: 21, textAlign: "center" },
  row: { flexDirection: "row", gap: 12, marginTop: 6 },
  action: { padding: 15, alignItems: "center" },
  rowButton: { flex: 1 },
  secondaryLabel: { color: colors.accent, fontSize: 16 },
  primary: {
    borderRadius: 32,
    backgroundColor: colors.inverseSurface,
  },
  primaryLabel: { color: colors.inverse, fontSize: 16, fontWeight: "600" },
}));
