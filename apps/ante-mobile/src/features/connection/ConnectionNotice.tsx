import { router } from "expo-router";
import { useEffect, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { useOperator } from "@/features/operator/OperatorProvider";
import { NOTICE_GAP, useNoticeSlot, useSessionLayout } from "@/features/sessions/SessionScreen";
import { approvalPending, approvalWhere } from "@/features/workspace/approvalWhere";
import { useDuoWorkspace } from "@/features/workspace/DuoWorkspaceContext";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { withAlpha, themedStyles, useColors } from "@/ui/theme";

import { useConnection } from "./ConnectionProvider";
import { compatNotice, desktopApprovalNote } from "./compat";
import { HOST_COPY } from "./hostIdentity";
import { conversationErrorText, pairingHelp } from "./linkError";
import { clockTime } from "./networkKind";

/** The desktop can't be reached: a poll failed and none has since succeeded. */
export function useOffline() {
  const connection = useConnection();
  // `connected` starts false before the first poll; only a failed one counts.
  return !!connection.pairing && !connection.connected && !!connection.error;
}

/**
 * Errors other than losing the desktop, like a conversation that failed to
 * load, a version that does not fit, an approval waiting for the Mac, a
 * workspace this phone couldn't save, or a restart of the desktop: a card
 * under the header that wraps to show all of its text.
 * A lost connection takes priority so chats without a worktree line also
 * show how to pair again. The card is opaque, so the transcript or the background
 * behind it never reads through the words. A host notice has a close button.
 * A request this phone can decide has a card of its own that opens it: the conversation
 * itself only says that it waits.
 */
export function ConnectionNotice({ error, sessionId, children }: { error?: string | null; sessionId?: string | null; children: ReactNode }) {
  const styles = useStyles();
  const colors = useColors();
  const offline = useOffline();
  const connection = useConnection();
  const { frame } = useSessionLayout();
  const reserve = useNoticeSlot();
  // This build and the desktop do not fit, or an approval this conversation is waiting on
  // (now, not before it exists) can only be decided on the Mac.
  const session = sessionId ? connection.catalog.sessions.find((entry) => entry.id === sessionId) : undefined;
  const operator = useOperator();
  const duo = useDuoWorkspace();
  const review =
    !offline && !!session && approvalPending(session) && approvalWhere(session)?.route !== "desktop" &&
    operator.availability.approvals && !operator.tailscale;
  // A restart or a reconnect, said for a minute after it was seen; the two are never the same line.
  const hostNote = connection.hostEvent ? HOST_COPY[connection.hostEvent.kind] : null;
  const blocking = compatNotice(connection.catalog) ?? (session ? desktopApprovalNote(session) : null);
  // Connected, but this phone couldn't save what the desktop sent: as other screens say it, until a poll saves.
  const unsaved = connection.connected ? connection.error : null;
  const text = offline
    ? pairingHelp(connection.error)
    : ((error && conversationErrorText(error)) ?? blocking ?? unsaved ?? hostNote);
  // Reserve one measured inset for connection and delivery notices together.
  useEffect(() => () => reserve(0), [reserve]);
  const closable = !offline && !error && !blocking && !unsaved;
  return (
    <View
      style={[styles.stack, { top: frame + NOTICE_GAP }]}
      pointerEvents="box-none"
      onLayout={(event) => reserve(Math.ceil(event.nativeEvent.layout.height))}
    >
      {text ? (
        <View style={styles.inline} accessibilityRole="alert">
          <Text style={styles.inlineText}>{text}</Text>
          {closable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss"
              hitSlop={12}
              onPress={connection.dismissHostEvent}
              style={styles.close}
            >
              <Icon name="close" size={16} color={colors.muted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {review ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Needs your approval. Review"
          onPress={() => (duo.expanded ? duo.openInspector("approvals") : router.push("/approvals"))}
          style={({ pressed }) => [styles.inline, pressed && styles.pressed]}
        >
          <Text style={styles.inlineText}>Needs your approval</Text>
          <Text style={styles.review}>Review</Text>
        </Pressable>
      ) : null}
      {children}
    </View>
  );
}

/** How long one pulse of the reconnecting dot takes. */
const PULSE_MS = 1400;

/**
 * A small capsule in place of the worktree line while the desktop can't be
 * reached: a red dot pulsing out like a recording light, and that the app
 * keeps trying. Tapping it tries again at once. Nothing when connected.
 */
export function ReconnectingStatus() {
  const colors = useColors();
  const styles = useStyles();
  const offline = useOffline();
  const connection = useConnection();
  // Reachable, but nothing on the desktop can run phone work: say why.
  if (!offline && connection.connected && connection.catalog.desktop?.available === false)
    return (
      <LiquidView
        accessibilityLabel={connection.catalog.desktop.reason ?? "The desktop cannot run phone work now"}
        tintColor={withAlpha(colors.deletions, 0.12)}
        innerStyle={styles.status}
      >
        <PulsingDot />
        <Text style={styles.statusLabel} numberOfLines={1}>
          {connection.catalog.desktop.reason ?? "Desktop cannot run phone work now"}
        </Text>
      </LiquidView>
    );
  if (!offline) return null;
  return (
    // Glass, as the header's buttons are, faintly red.
    <LiquidView
      accessibilityLabel="Can’t connect. Tap to retry now."
      // A failed try shows as staying offline.
      onPress={() => void connection.refresh().catch(() => {})}
      pressedScale={1.04}
      tintColor={withAlpha(colors.deletions, 0.12)}
      innerStyle={styles.status}
    >
      <PulsingDot />
      <Text style={styles.statusLabel} numberOfLines={1}>
        {connection.offlineSince
          ? `Disconnected since ${clockTime(connection.offlineSince)} · Retry`
          : "Can’t connect · Retry"}
      </Text>
    </LiquidView>
  );
}

/** A red dot pulsing out like a recording light. */
export function PulsingDot() {
  const styles = useStyles();
  const pulse = useSharedValue(0);
  const reduceMotion = useReducedMotion();
  useEffect(() => {
    // Reduce Motion: a steady dot. The label beside it carries the state.
    if (reduceMotion) {
      pulse.set(0);
      return;
    }
    pulse.set(
      withRepeat(
        withTiming(1, { duration: PULSE_MS, easing: Easing.out(Easing.cubic) }),
        -1,
      ),
    );
  }, [pulse, reduceMotion]);
  // A ring grows out of the dot and fades, while the dot dims and comes back.
  const ring = useAnimatedStyle(() => ({
    opacity: 0.6 * (1 - pulse.get()),
    transform: [{ scale: 1 + pulse.get() * 1.6 }],
  }));
  const dot = useAnimatedStyle(() => ({
    opacity: 0.55 + 0.45 * Math.abs(Math.cos(pulse.get() * Math.PI)),
  }));
  return (
    <View style={styles.dotBox}>
      {reduceMotion ? null : <Animated.View style={[styles.dot, ring]} />}
      <Animated.View style={[styles.dot, dot]} />
    </View>
  );
}

const DOT = 7;

const useStyles = themedStyles((colors) => ({
  // Exactly the 22pt line under the header it stands in for, which would
  // otherwise cut a taller pill off.
  status: {
    height: 22,
    gap: 7,
    paddingLeft: 9,
    paddingRight: 11,
  },
  statusLabel: {
    color: colors.deletions,
    fontSize: 12,
    lineHeight: 15,
    fontWeight: "600",
  },
  dotBox: {
    width: DOT,
    height: DOT,
  },
  dot: {
    position: "absolute",
    width: DOT,
    height: DOT,
    borderRadius: DOT / 2,
    backgroundColor: colors.deletions,
  },
  stack: {
    position: "absolute",
    zIndex: 5,
    elevation: 5,
    left: 16,
    right: 16,
    gap: NOTICE_GAP,
  },
  inline: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingVertical: 12,
    paddingLeft: 14,
    paddingRight: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    backgroundColor: colors.sheet,
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  inlineText: {
    flex: 1,
    color: colors.content,
    fontSize: 13,
    lineHeight: 18,
  },
  close: {
    paddingTop: 1,
  },
  review: {
    color: colors.accent,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
  pressed: {
    opacity: 0.7,
  },

}));
