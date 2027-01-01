import { Pressable, Text, View } from "react-native";

import { themedStyles, useColors } from "@/ui/theme";
import { useConnection } from "./ConnectionProvider";
import { pairingHelp } from "./linkError";
import { classifyHost, pillLabel, type NetworkKind } from "./networkKind";

/**
 * How the phone reaches the desktop: `Tailscale`, `LAN`, `Remote`, or
 * `Offline since 14:02`. Tapping it while offline retries at once.
 *
 * `host` is the address the connection won on. The native link doesn't report
 * which candidate won yet, so Home passes nothing and the pill says
 * "Connected"; once it does, pass the host and the network kind shows.
 */
export function ConnectionPill({ host }: { host?: string | null }) {
  const connection = useConnection();
  const styles = useStyles();
  const colors = useColors();
  if (!connection.pairing) return null;
  // Before the first poll answers there is nothing to report yet.
  if (!connection.connected && !connection.error) return null;
  const kind: NetworkKind | null = connection.connected && host ? classifyHost(host) : null;
  const label = pillLabel({
    connected: connection.connected,
    host,
    offlineSince: connection.offlineSince,
  });
  const dot = connection.connected ? (kind === "remote" ? colors.muted : colors.accent) : colors.deletions;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={connection.connected ? label : `${label}. Tap to retry.`}
        disabled={connection.connected}
        onPress={() => void connection.refresh().catch(() => {})}
        style={styles.pill}
      >
        <View style={[styles.dot, { backgroundColor: dot }]} />
        <Text style={styles.label} numberOfLines={1}>
          {label}
        </Text>
      </Pressable>
      {!connection.connected ? <Text style={styles.help}>{pairingHelp(connection.error)}</Text> : null}
    </>
  );
}

const useStyles = themedStyles((colors) => ({
  pill: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 12,
    backgroundColor: colors.surface,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  label: { color: colors.muted, fontSize: 12, fontWeight: "600" },
  help: { color: colors.content, fontSize: 13, lineHeight: 18, marginTop: 6 },
}));
