import { router } from "expo-router";
import { AiConsentError } from "@/features/connection/aiConsent";
import { useConnection } from "@/features/connection/ConnectionProvider";
import { alertAiConsent } from "@/features/connection/aiConsentAlert";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState, Pressable, Text, View } from "react-native";

import { startRefreshLoop } from "@/features/connection/refreshLoop";
import { authenticateStrict } from "@/features/settings/appLock";
import { SettingsPage } from "@/features/settings/SettingsUI";
import { relativeTime } from "@/features/workspace/relativeTime";
import { Icon, type IconName } from "@/ui/Icon";
import { radii, themedStyles, useColors } from "@/ui/theme";

import { KIND_LABEL, targetOf } from "./attention";
import type { ApprovalHost } from "./approvalHost";
import { approvalNotice, decideErrorMessage, decideWithAuth, pending, showsApprove, showsDecideButtons, type Decision } from "./approvals";
import { entryMode, TAILSCALE_MESSAGE } from "./entry";
import { useOperator } from "./OperatorProvider";
import {
  isTailscaleError,
  type Approval,
  type AttentionItem,
  type AttentionKind,
  type AuditEntry,
} from "./operatorClient";

const KIND_ICON: Record<AttentionKind, IconName> = {
  "needs-you": "notifications",
  finished: "check",
  error: "info",
  info: "info",
  approval: "lock",
};

function Gate({ need, children }: { need: "attention" | "approvals"; children: React.ReactNode }) {
  const operator = useOperator();
  const styles = useStyles();
  const mode = entryMode(operator.availability, operator.tailscale);
  if (mode === "hidden" || !operator.availability[need])
    return <Text style={styles.empty}>Not available with this desktop</Text>;
  if (mode === "tailscale") return <Text style={styles.empty}>{TAILSCALE_MESSAGE}</Text>;
  return <>{children}</>;
}

export function openAttention(item: AttentionItem) {
  const target = targetOf(item);
  if (target.kind === "approvals") router.push("/approvals");
  else if (target.kind === "session")
    router.push({ pathname: "/session", params: { projectId: target.projectId, sessionId: target.sessionId } });
  else if (target.kind === "ante") router.push({ pathname: "/ante/[anteId]", params: { anteId: target.anteId } });
}

/** Attention: newest first; tap opens what it links to; each can be acknowledged. */
export function AttentionScreen() {
  const operator = useOperator();
  const styles = useStyles();
  const colors = useColors();
  return (
    <SettingsPage>
      <Gate need="attention">
        {operator.items.length === 0 ? <Text style={styles.empty}>Nothing needs you.</Text> : null}
        {operator.hasMore ? <Text style={styles.empty}>Older items are on your Mac.</Text> : null}
        <View style={styles.list}>
          {operator.items.map((item) => {
            const acked = item.ackedAt !== undefined;
            const linked = targetOf(item).kind !== "none";
            return (
              <View key={item.id} style={[styles.item, acked && styles.acked]}>
                <Pressable
                  accessibilityRole={linked ? "button" : "text"}
                  accessibilityLabel={`${KIND_LABEL[item.kind]}: ${item.title}`}
                  onPress={linked ? () => openAttention(item) : undefined}
                  style={styles.itemMain}
                >
                  <Icon name={KIND_ICON[item.kind]} size={22} color={item.kind === "error" ? colors.deletions : colors.content} />
                  <View style={styles.flex}>
                    <Text style={styles.title} numberOfLines={2}>{item.title}</Text>
                    {item.detail ? <Text style={styles.detail} numberOfLines={3}>{item.detail}</Text> : null}
                    <Text style={styles.meta}>{KIND_LABEL[item.kind]} · {relativeTime(item.createdAt)}</Text>
                  </View>
                </Pressable>
                {acked ? null : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Acknowledge"
                    hitSlop={8}
                    onPress={() => void operator.ack(item.id).catch(() => {})}
                    style={styles.ackButton}
                  >
                    <Icon name="check" size={18} color={colors.accent} />
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>
      </Gate>
    </SettingsPage>
  );
}

/** Approvals: pending items, decided on the phone only when the desktop allows it, after Face ID. */
export function ApprovalsScreen() {
  const operator = useOperator();
  const { aiConsent } = useConnection();
  const styles = useStyles();
  const client = operator.client;
  const [items, setItems] = useState<Approval[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the latest list is shown: a slow older one could bring back a request already decided.
  const loads = useRef(0);
  const load = useCallback(async () => {
    // No operator method is sent while the desktop says the phone is not on Tailscale.
    if (!client || !operator.availability.approvals || operator.tailscale) return;
    const mine = ++loads.current;
    try {
      const listed = pending(await client.approvalsList("pending"));
      if (loads.current !== mine) return;
      setItems(listed);
      setError(null);
    } catch (reason) {
      if (loads.current !== mine) return;
      setError(isTailscaleError(reason) ? TAILSCALE_MESSAGE : String(reason instanceof Error ? reason.message : reason));
    }
  }, [client, operator.availability.approvals, operator.tailscale]);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  useEffect(() => startRefreshLoop(() => loadRef.current(), AppState), [client]);
  const decide = async (approval: Approval, decision: Decision) => {
    if (!client || busy) return;
    setBusy(approval.id);
    try {
      // Before Face ID: no point in asking for a request that can’t go out.
      if (decision !== "deny" && aiConsent !== "agreed") throw new AiConsentError();
      const outcome = await decideWithAuth(approval, decision, operator.host, {
        authenticate: authenticateStrict,
        checkHost: operator.checkHost,
        decide: (id, d, digest) => client.approvalsDecide(id, d, digest),
      });
      if (outcome === "refused")
        Alert.alert(
          "Not approved",
          operator.host.box
            ? "This Box can’t show requests in full now. Update it to approve here."
            : "Ante Desktop can’t show requests in full now. Update it to approve here.",
        );
      if (outcome === "unavailable")
        Alert.alert(
          "Can't check it's you",
          operator.host.box
            ? "Turn on Face ID or a passcode on this phone to decide this."
            : "Turn on Face ID or a passcode on this phone to approve here, or decide this on your Mac.",
        );
      await load();
    } catch (reason) {
      if (!alertAiConsent("Not approved", reason)) Alert.alert("Could not decide", decideErrorMessage(reason));
      await load();
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsPage>
      <Gate need="approvals">
        {error ? <Text style={styles.empty}>{error}</Text> : null}
        {!error && items.length === 0 ? (
          <Text style={styles.empty}>
            {operator.host.box
              ? "No approvals waiting."
              : "No approvals waiting for this phone. Requests from work started on your Mac or another phone are decided there."}
          </Text>
        ) : null}
        <View style={styles.list}>
          {items.map((approval) => (
            <ApprovalRow key={approval.id} approval={approval} host={operator.host} busy={busy === approval.id} onDecide={decide} />
          ))}
        </View>
      </Gate>
    </SettingsPage>
  );
}

export function ApprovalRow({
  approval,
  host,
  busy = false,
  onDecide,
  anteName,
}: {
  approval: Approval;
  host: ApprovalHost;
  busy?: boolean;
  onDecide: (approval: Approval, decision: Decision) => void;
  anteName?: string;
}) {
  const styles = useStyles();
  const colors = useColors();
  const notice = approvalNotice(approval, host);
  return (
    <View style={styles.approval}>
      <Text style={styles.title}>{approval.summary}</Text>
      {approval.content?.rows.map((row, index) => (
        <View key={`${row.label}-${index}`} style={styles.contentRow}>
          <Text style={styles.contentLabel}>{row.label}</Text>
          <Text style={styles.contentText}>{row.text}</Text>
        </View>
      ))}
      <Text style={styles.meta}>
        From {approval.origin} · {anteName ?? "Ante"} · {relativeTime(approval.requestedAt)}
      </Text>
      {showsDecideButtons(approval) ? (
        <View style={styles.buttons}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Deny"
            disabled={busy}
            onPress={() => onDecide(approval, "deny")}
            style={[styles.button, { backgroundColor: colors.surfaceRaised }]}
          >
            <Text style={[styles.buttonText, { color: colors.deletions }]}>Deny</Text>
          </Pressable>
          {showsApprove(approval, host) ? <Pressable
            accessibilityRole="button"
            accessibilityLabel="Approve"
            disabled={busy}
            onPress={() => onDecide(approval, "approve")}
            style={[styles.button, { backgroundColor: colors.accent }]}
          >
            <Text style={[styles.buttonText, { color: colors.inverse }]}>Approve</Text>
          </Pressable> : null}
        </View>
      ) : null}
      {notice ? (
        <View>
          <Text style={styles.macOnly}>{notice.title}</Text>
          <Text style={styles.meta}>{notice.reason}</Text>
        </View>
      ) : null}
    </View>
  );
}

/** Activity: the audit log, read-only. */
export function ActivityScreen() {
  const operator = useOperator();
  const styles = useStyles();
  const client = operator.client;
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!client || !operator.availability.approvals || operator.tailscale) return;
    let live = true;
    client
      .auditList()
      .then((list) => live && setItems(list))
      .catch((reason) => live && setError(isTailscaleError(reason) ? TAILSCALE_MESSAGE : String(reason?.message ?? reason)));
    return () => {
      live = false;
    };
  }, [client, operator.availability.approvals, operator.tailscale]);
  return (
    <SettingsPage>
      <Gate need="approvals">
        {error ? <Text style={styles.empty}>{error}</Text> : null}
        {!error && items.length === 0 ? <Text style={styles.empty}>No activity yet.</Text> : null}
        <View style={styles.list}>
          {items.map((entry) => (
            <View key={entry.id} style={styles.approval}>
              <Text style={styles.title}>{entry.action}</Text>
              <Text style={styles.meta}>
                {entry.outcome} · {entry.origin} · {relativeTime(entry.at)}
                {entry.note ? ` · ${entry.note}` : ""}
              </Text>
            </View>
          ))}
        </View>
      </Gate>
    </SettingsPage>
  );
}

const useStyles = themedStyles((colors) => ({
  list: { gap: 10 },
  flex: { flex: 1, gap: 2 },
  empty: { color: colors.muted, fontSize: 16, textAlign: "center", marginTop: 40, marginHorizontal: 24 },
  item: { flexDirection: "row", alignItems: "center", borderRadius: radii.card, backgroundColor: colors.surface },
  acked: { opacity: 0.55 },
  itemMain: { flex: 1, flexDirection: "row", gap: 12, padding: 14, alignItems: "flex-start" },
  ackButton: { padding: 14 },
  title: { color: colors.content, fontSize: 16, fontWeight: "600" },
  detail: { color: colors.muted, fontSize: 14 },
  meta: { color: colors.muted, fontSize: 13 },
  approval: { gap: 6, padding: 14, borderRadius: radii.card, backgroundColor: colors.surface },
  buttons: { flexDirection: "row", gap: 10, marginTop: 4 },
  button: { flex: 1, alignItems: "center", paddingVertical: 10, borderRadius: radii.row },
  buttonText: { fontSize: 16, fontWeight: "600" },
  contentRow: { gap: 2 },
  contentLabel: { color: colors.muted, fontSize: 12 },
  contentText: { color: colors.content, fontSize: 14 },
  macOnly: { color: colors.content, fontSize: 15, fontWeight: "600" },
}));
