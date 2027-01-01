import { router } from "expo-router";
import { useEffect, useState, type ReactNode } from "react";
import { Modal, Pressable, Text, View } from "react-native";

import { useAppBlocked } from "@/features/connection/AppLock";
import { useConnection } from "@/features/connection/ConnectionProvider";
import { displayHostName } from "@/features/connection/invitation";
import { useSettledAfter } from "@/features/connection/modalSettle";
import type { Pairing } from "@/features/connection/nativeLink";
import { usePairingRequest } from "@/features/connection/pairingRequest";
import { WorkspaceGate as ConnectionGate } from "@/features/connection/WorkspaceGate";
import { listBoxAccounts } from "@/features/settings/BoxAccounts";
import { themedStyles } from "@/ui/theme";
import { hasCapability } from "./capabilities";

// The connection gate owns restore, pairing and workspace selection. Keep the
// navigator mounted while checking accounts so Later leaves the workspace intact.
export function WorkspaceGate({ children }: { children: ReactNode }) {
  return (
    <>
      <ConnectionGate>{children}</ConnectionGate>
      <BoxProviderPrompt />
    </>
  );
}

export function BoxProviderPrompt() {
  const { pairing, connected, catalog, working, boxCheck, restoring, selection, aiConsent } = useConnection();
  const pending = usePairingRequest();
  const blocked = useAppBlocked();
  if (restoring || !pairing || !hasCapability(catalog, "boxAuth")) return null;
  // Check after the words match, but don't navigate until the router is mounted.
  return (
    <ProviderCheck
      key={`${pairing.desktop.fingerprint}:${pairing.desktop.boxSlot}`}
      pairing={pairing}
      enabled={connected && !working && !boxCheck}
      blocked={blocked || !!pending || selection === null || aiConsent === null}
    />
  );
}

function ProviderCheck({ pairing, enabled, blocked }: {
  pairing: Pairing;
  enabled: boolean;
  blocked: boolean;
}) {
  const styles = useStyles();
  const [done, setDone] = useState(false);
  const [empty, setEmpty] = useState(false);
  const ready = useSettledAfter(!enabled || blocked);
  useEffect(() => {
    if (!enabled || done) return;
    let current = true;
    listBoxAccounts(pairing).then(
      ({ accounts, selected }) => {
        if (!current) return;
        if (accounts.length || selected !== null) setDone(true);
        else setEmpty(true);
      },
      () => {
        // Unknown is not empty. Leave the workspace usable; retry on reconnect.
      },
    );
    return () => {
      current = false;
      setEmpty(false);
    };
  }, [enabled, done, pairing]);

  if (!ready || !empty || done) return null;
  const later = () => setDone(true);
  return (
    <Modal visible transparent onRequestClose={later}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.title}>Set up new chats</Text>
          <Text style={styles.note}>
            Connect a provider on {displayHostName(pairing.desktop.name)} to start
            chatting. You can also do this later in Settings → Providers.
          </Text>
          <Pressable
            accessibilityRole="button"
            style={styles.primary}
            onPress={() => {
              setDone(true);
              router.push("/settings/providers", { withAnchor: true });
            }}
          >
            <Text style={styles.primaryLabel}>Connect provider</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.later} onPress={later}>
            <Text style={styles.laterLabel}>Later</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const useStyles = themedStyles((c) => ({
  backdrop: { flex: 1, justifyContent: "center", alignItems: "center", padding: 24, backgroundColor: "rgba(0,0,0,0.5)" },
  card: { width: "100%", maxWidth: 400, backgroundColor: c.sheet, borderRadius: 24, padding: 24, gap: 12 },
  title: { color: c.content, fontSize: 20, fontWeight: "600", textAlign: "center" },
  note: { color: c.muted, fontSize: 15, lineHeight: 21, textAlign: "center" },
  primary: { marginTop: 6, padding: 15, borderRadius: 32, backgroundColor: c.inverseSurface },
  primaryLabel: { color: c.inverse, fontSize: 16, fontWeight: "600", textAlign: "center" },
  later: { paddingVertical: 12 },
  laterLabel: { color: c.content, fontSize: 16, textAlign: "center" },
}));
