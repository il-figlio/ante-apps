import Storage from "expo-sqlite/kv-store";
import type { ErrorBoundaryProps } from "expo-router";
import { Component, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

import { PAIRING_KEY } from "@/features/connection/forgetDesktop";
import { hostKey, isFingerprint } from "@/features/connection/hostKeys";
import { hostWriteSync, leaseFor } from "@/features/connection/hostWrites";
import { themedStyles } from "@/ui/theme";

/**
 * Drops the paired host's cached workspace, so a catalog that broke a screen is not restored again.
 * Read from storage: the providers are gone with the screen that threw. The pairing, drafts and
 * unresolved sends stay.
 */
export function clearCachedWorkspace() {
  try {
    const host = (JSON.parse(Storage.getItemSync(PAIRING_KEY) ?? "null") as { fingerprint?: unknown } | null)?.fingerprint;
    if (isFingerprint(host))
      hostWriteSync(leaseFor(host), () => void Storage.removeItemSync(hostKey(host, "catalog")));
  } catch {
    // Only a cache: the next poll replaces it.
  }
}

/**
 * Catches a screen that throws, inside AppLock: the lock stays up and still answers, and what went wrong
 * is read only after unlocking. "Try again" starts the connection and the workspace over.
 */
export class WorkspaceCrashGuard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(reason: unknown) {
    return { error: reason instanceof Error ? reason : new Error(String(reason)) };
  }
  retry = async () => this.setState({ error: null });
  render() {
    const { error } = this.state;
    return error ? <CrashScreen message={error.message} retry={this.retry} /> : this.props.children;
  }
}

/**
 * In place of the whole app, lock included, when something outside WorkspaceCrashGuard throws. Nothing
 * has been unlocked here, so it never shows the error's own words: they can quote the workspace.
 */
export function WorkspaceErrorBoundary({ retry }: ErrorBoundaryProps) {
  return <CrashScreen retry={retry} />;
}

/** It stands outside the connection and workspace providers, so it uses none. */
function CrashScreen({ message, retry }: { message?: string; retry: () => Promise<void> }) {
  const styles = useStyles();
  return (
    <View style={styles.root}>
      <Text accessibilityRole="header" style={styles.title}>Something went wrong</Text>
      <Text style={styles.note}>
        Try again reloads your workspace from the host. Your pairing and drafts stay on this phone.
      </Text>
      {message ? <Text style={styles.note} numberOfLines={4}>{message}</Text> : null}
      <Pressable
        accessibilityRole="button"
        style={styles.button}
        onPress={() => {
          clearCachedWorkspace();
          void retry();
        }}
      >
        <Text style={styles.label}>Try again</Text>
      </Pressable>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  root: { flex: 1, justifyContent: "center", gap: 12, padding: 32, backgroundColor: colors.background },
  title: { color: colors.content, fontSize: 20, fontWeight: "600", textAlign: "center" },
  note: { color: colors.muted, fontSize: 15, lineHeight: 21, textAlign: "center" },
  button: { marginTop: 6, padding: 15, borderRadius: 32, backgroundColor: colors.inverseSurface },
  label: { color: colors.inverse, fontSize: 16, fontWeight: "600", textAlign: "center" },
}));
