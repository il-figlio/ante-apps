import { router } from "expo-router";
import { Pressable, Text, View } from "react-native";

import { AntePixel } from "@/features/mascots/AntePixel";
import { AnteMascot } from "@/features/mascots/AnteMascot";
import { Icon } from "@/ui/Icon";
import { radii, themedStyles, useColors } from "@/ui/theme";

import { useDuoWorkspace } from "@/features/workspace/DuoWorkspaceContext";
import { entryMode, TAILSCALE_MESSAGE } from "./entry";
import { useOperator } from "./OperatorProvider";

/** Opens the chief's conversation: the Ante screen, over the id `chief.info` gave. */
export function openChief(chief: { id: string; conversationId: string }) {
  router.push({
    pathname: "/ante/[anteId]",
    params: { anteId: chief.id, conversationId: chief.conversationId },
  });
}

/**
 * The top of Home and of the drawer: "Ante Orchestrator" with the chief's mascot (or
 * the pixel Ante mark), plus Attention and Approvals rows. Hidden without the
 * operator link; says to connect over Tailscale when the phone is not on it.
 */
export function OperatorEntry() {
  const operator = useOperator();
  const duo = useDuoWorkspace();
  const styles = useStyles();
  const colors = useColors();
  const mode = entryMode(operator.availability, operator.tailscale);
  if (mode === "hidden") return null;
  const { chief, attention, approvals } = operator.availability;
  if (mode === "tailscale") {
    return (
      <View style={styles.card} accessibilityRole="summary">
        <View style={styles.row}>
          <AntePixel variant="face" color={colors.muted} size={32} />
          <Text style={styles.sub}>{TAILSCALE_MESSAGE}</Text>
        </View>
      </View>
    );
  }
  const chiefInfo = operator.chief;
  return (
    <View style={styles.card}>
      {chief ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Ante Orchestrator"
          disabled={!operator.chief}
          onPress={() => operator.chief && openChief(operator.chief)}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          {chiefInfo?.identity ? (
            // The raw identity goes to resolveIdentity, which checks it field by field.
            <AnteMascot ante={{ id: chiefInfo.id, color: colors.accent, identity: chiefInfo.identity }} size={32} />
          ) : (
            <AntePixel variant="face" color={colors.accent} size={32} />
          )}
          <View style={styles.text}>
            <Text style={styles.title}>Ante Orchestrator</Text>
            <Text style={styles.sub} numberOfLines={1}>
              {operator.chief?.name ?? "Connecting…"}
            </Text>
          </View>
          <Icon name="chevronRight" size={16} color={colors.muted} />
        </Pressable>
      ) : null}
      {attention ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            operator.unacked ? `Attention, ${operator.unacked} unacknowledged` : "Attention"
          }
          onPress={() => (duo.expanded ? duo.toggleInspector("attention") : router.push("/attention"))}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <Icon name="notifications" size={22} color={colors.content} />
          <Text style={[styles.title, styles.text]}>Attention</Text>
          {operator.unacked > 0 ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{operator.unacked > 99 ? "99+" : operator.unacked}</Text>
            </View>
          ) : null}
          <Icon name="chevronRight" size={16} color={colors.muted} />
        </Pressable>
      ) : null}
      {approvals ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Approvals"
          onPress={() => (duo.expanded ? duo.toggleInspector("approvals") : router.push("/approvals"))}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <Icon name="lock" size={22} color={colors.content} />
          <Text style={[styles.title, styles.text]}>Approvals</Text>
          <Icon name="chevronRight" size={16} color={colors.muted} />
        </Pressable>
      ) : null}
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  card: {
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 8,
    borderRadius: radii.card,
    backgroundColor: colors.surface,
    overflow: "hidden",
  },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  pressed: { backgroundColor: colors.selection },
  text: { flex: 1 },
  title: { color: colors.content, fontSize: 17, fontWeight: "600" },
  sub: { color: colors.muted, fontSize: 14, flexShrink: 1 },
  badge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accent,
  },
  badgeText: { color: colors.inverse, fontSize: 13, fontWeight: "700" },
}));
