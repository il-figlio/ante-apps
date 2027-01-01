import { router, useLocalSearchParams, useNavigationContainerRef } from "expo-router";
import { Fragment, useState } from "react";
import { Alert, Image, Linking, StyleSheet, Switch, Text, View } from "react-native";

import { useOperator } from "@/features/operator/OperatorProvider";
import { useConnection } from "@/features/connection/ConnectionProvider";
import { usePrivacyPolicy } from "@/features/connection/PrivacyPolicy";
import { displayHostName } from "@/features/connection/invitation";
import { pairingHelp } from "@/features/connection/linkError";
import { ANTES_ENABLED } from "@/features/connection/selection";
import { useNotificationsBlocked } from "@/features/notifications/SessionNotifications";
import { useAppearancePreference } from "@/features/settings/appearance";
import { accessMode } from "@/features/models/access";
import {
  useDefaultModel,
  useDefaultRuntimeMode,
} from "@/features/settings/defaultModel";
import {
  NOTIFICATION_CATEGORIES,
  useNotificationPreferences,
  type NotificationCategory,
} from "@/features/settings/notifications";
import { useOpenSessionAfterStarting } from "@/features/settings/newSessions";
import { useChangeLayout, useAnteOnlyLayout } from "@/features/settings/anteOnly";
import { PixelNewBadge } from "@/features/whatsNew/PixelNewBadge";
import { useWhatsNewBadge } from "@/features/whatsNew/whatsNew";
import { SecuritySettings } from "@/features/settings/SecuritySettings";
import { SettingsPage, SettingsRow } from "@/features/settings/SettingsUI";
import { hasCapability } from "@/features/workspace/capabilities";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Icon, type IconName } from "@/ui/Icon";
import { radii, themedStyles, THEMES, useColors, useTheme } from "@/ui/theme";

const CATEGORY_ICONS: Record<NotificationCategory, IconName> = {
  agentInput: "lock",
  agentFinished: "checkCircle",
  anteMessages: "chat",
};

export default function SettingsScreen() {
  const colors = useColors();
  const styles = useStyles();
  // The project open under settings, whose chat background it sets.
  const { projectId } = useLocalSearchParams<{ projectId?: string }>();
  const project = projectForRoute(useWorkspace().projects, projectId);
  const [appearance] = useAppearancePreference();
  const theme = THEMES[useTheme()].label;
  const whatsNew = useWhatsNewBadge();
  const defaultModel = useDefaultModel();
  const defaultAccess = useDefaultRuntimeMode();
  const notifications = useNotificationPreferences();
  const [openAfterStarting, setOpenAfterStarting] = useOpenSessionAfterStarting();
  const blocked = useNotificationsBlocked();
  const [anteOnly] = useAnteOnlyLayout();
  const navigation = useNavigationContainerRef();
  const switchLayout = useChangeLayout();
  // The layouts go about the app differently, so settings closes, and the
  // app starts again from the top in the new one under the loading cover:
  // the list of Antes, or back where the user last was.
  // Once saved, the switch shows the pick at once, as the sheet slides away with it.
  const [picked, setPicked] = useState<boolean | null>(null);
  const { openPrivacyPolicy, privacyPolicy } = usePrivacyPolicy();
  const changeLayout = (next: boolean) => {
    const saved = switchLayout(next, {
      close: () => router.back(),
      reset: () => navigation.reset({ index: 0, routes: [{ name: "index" }] }),
    });
    if (saved) setPicked(next);
  };
  // Both pages act on the project open under settings.
  const params = project ? { projectId: project.id } : {};
  const connection = useConnection();
  const boxAuth = hasCapability(connection.catalog, "boxAuth");
  const name = displayHostName(connection.pairing?.desktop.name ?? "");
  const isBox = boxAuth || name === "Ante Box";
  const product = isBox ? "Ante Box" : "Ante Desktop";
  const operator = useOperator();
  const selected = connection.selection;
  const disconnect = () =>
    Alert.alert(
      `Disconnect ${product}?`,
      isBox
        ? "You can pair again with a new code. Your workspace choices, cached chats, project backgrounds and reactions stay on this phone. To erase them, cancel and use Forget this desktop instead. If the Box can’t be reached, remove this phone there too."
        : "You can pair again by scanning a new code. Your workspace choices, cached chats, project backgrounds and reactions stay on this phone. To erase them, cancel and use Forget this desktop instead. If the desktop can’t be reached, remove this phone there too.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: () => {
            void connection
              .disconnect()
              .then(() => router.replace("/"))
              .catch((reason) =>
                Alert.alert("Could not disconnect", reason instanceof Error ? reason.message : String(reason)),
              );
          },
        },
      ],
    );
  return (
    <SettingsPage>
      <View style={styles.desktop}>
        {connection.connected ? (
          <Image
            source={isBox ? require("../../../assets/images/ante-box.png") : require("../../../assets/images/icon.png")}
            style={styles.productIcon}
            accessible={false}
          />
        ) : (
          <Icon name="computerOff" size={22} color={colors.muted} />
        )}
        <View style={styles.desktopText}>
          <Text style={styles.desktopName} numberOfLines={1}>
            {name}
          </Text>
          <Text style={styles.desktopStatus}>
            {connection.connected
              ? name === product ? "Connected" : `Connected to ${product}`
              : `${product} unavailable. Your saved workspace stays here.`}
          </Text>
        </View>
      </View>

      <Text style={styles.heading}>Notifications</Text>
      <View style={styles.card}>
        {NOTIFICATION_CATEGORIES.map((category, index) => (
          <Fragment key={category.id}>
            {index > 0 ? <View style={styles.divider} /> : null}
            <SettingsRow
              icon={CATEGORY_ICONS[category.id]}
              label={category.label}
              onPress={() =>
                notifications.setEnabled(
                  category.id,
                  !notifications.enabled(category.id),
                )
              }
              accessory={
                <Switch
                  value={notifications.enabled(category.id)}
                  onValueChange={(on) =>
                    notifications.setEnabled(category.id, on)
                  }
                  trackColor={{ true: colors.accent }}
                />
              }
            />
          </Fragment>
        ))}
      </View>
      {blocked ? (
        <Text style={styles.note} onPress={() => void Linking.openSettings()}>
          Notifications are off for this app in system settings.{" "}
          <Text style={{ color: colors.accent }}>Open Settings</Text>
        </Text>
      ) : null}

      <Text style={styles.heading}>Preferences</Text>
      <View style={styles.card}>
        <SettingsRow
          icon="appearance"
          label="Appearance"
          value={appearance === "system" ? theme : `${theme}, ${appearance}`}
          onPress={() =>
            router.push({ pathname: "/settings/appearance", params })
          }
        />
        <View style={styles.divider} />
        <SettingsRow
          icon="robot"
          label="Providers"
          value={boxAuth ? "Inference" : defaultModel?.name ?? `${product} default`}
          onPress={() =>
            router.push({ pathname: "/settings/providers", params })
          }
        />
        <View style={styles.divider} />
        <SettingsRow
          icon="lock"
          label="Permissions"
          value={
            defaultAccess ? accessMode(defaultAccess).label : `${product} default`
          }
          onPress={() =>
            router.push({ pathname: "/settings/permissions", params })
          }
        />
        <View style={styles.divider} />
        <SettingsRow
          icon="sparkle"
          label="What's new"
          value={whatsNew.running ?? undefined}
          badge={whatsNew.show ? <PixelNewBadge /> : undefined}
          onPress={() => router.push("/settings/whats-new")}
        />
        <View style={styles.divider} />
        <SettingsRow
          icon="file"
          label="Open-source licences"
          onPress={() => router.push("/settings/licences")}
        />
      </View>

      <Text style={styles.heading}>New sessions</Text>
      <View style={styles.card}>
        <SettingsRow
          icon="chat"
          label="Open after starting"
          onPress={() => setOpenAfterStarting(!openAfterStarting)}
          accessory={
            <Switch
              accessibilityLabel="Open sessions after starting"
              value={openAfterStarting}
              onValueChange={setOpenAfterStarting}
              trackColor={{ true: colors.accent }}
            />
          }
        />
      </View>
      <Text style={styles.note}>
        Turn off to stay on the new session screen and start more sessions.
      </Text>

      {ANTES_ENABLED ? (
        <>
          <Text style={styles.heading}>Layout</Text>
          <View style={styles.card}>
            <SettingsRow
              icon="chat"
              label="Antes only"
              onPress={() => changeLayout(!(picked ?? anteOnly))}
              accessory={
                <Switch
                  accessibilityLabel="Antes only"
                  value={picked ?? anteOnly}
                  onValueChange={changeLayout}
                  trackColor={{ true: colors.accent }}
                />
              }
            />
          </View>
          <Text style={styles.note}>
            A list of your Antes and their chats, with no sidebar or projects.
          </Text>
        </>
      ) : null}

      <Text style={styles.heading}>Workspace</Text>
      <View style={styles.card}>
        <SettingsRow
          icon="folder"
          label={ANTES_ENABLED ? "Projects and Antes" : "Projects"}
          value={String(
            (selected?.projectIds.length ?? 0) +
              (ANTES_ENABLED ? (selected?.anteIds.length ?? 0) : 0),
          )}
          onPress={() => router.push("/settings/workspace")}
        />
        <View style={styles.divider} />
        <SettingsRow
          icon="computer"
          label="Reconnect"
          showChevron={false}
          onPress={() => void connection.refresh()}
        />
      </View>

      <SecuritySettings />

      {privacyPolicy}
      <Text style={styles.heading}>Privacy</Text>
      <View style={styles.card}>
        <SettingsRow
          icon="sparkle"
          label="AI data sharing"
          value={connection.aiConsent === "agreed" ? "On" : "Off"}
          onPress={() => router.push("/settings/ai-sharing")}
        />
        <View style={styles.divider} />
        <SettingsRow icon="file" label="Privacy policy" onPress={openPrivacyPolicy} />
      </View>

      {operator.availability.approvals ? (
        <View style={styles.card}>
          <SettingsRow
            icon="list"
            label="Activity"
            onPress={() => router.push("/settings/activity")}
          />
        </View>
      ) : null}

      <View style={[styles.card, styles.lastCard]}>
        <SettingsRow
          icon="computerOff"
          label={`Disconnect ${product}`}
          showChevron={false}
          destructive
          onPress={disconnect}
        />
      </View>

      {connection.error ? (
        <Text style={styles.error}>{connection.pairing && !connection.connected ? pairingHelp(connection.error) : connection.error}</Text>
      ) : null}
    </SettingsPage>
  );
}

const useStyles = themedStyles((colors) => ({
  productIcon: { width: 36, height: 36, borderRadius: 9 },
  desktop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    padding: 16,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    backgroundColor: colors.surface,
  },
  desktopText: {
    flex: 1,
    gap: 2,
  },
  desktopName: {
    color: colors.content,
    fontSize: 17,
    fontWeight: "600",
  },
  desktopStatus: {
    color: colors.muted,
    fontSize: 14,
    lineHeight: 20,
  },
  // Grouped as iOS settings are: a muted heading over a rounded card.
  heading: {
    color: colors.muted,
    fontSize: 15,
    marginTop: 24,
    marginBottom: 8,
    marginLeft: 16,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.card,
    borderCurve: "continuous",
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  // Inset to the rows' labels, past their icons.
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 40,
    backgroundColor: colors.stroke,
  },
  note: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 8,
    marginHorizontal: 16,
  },
  lastCard: {
    marginTop: 24,
  },
  error: {
    color: colors.deletions,
    fontSize: 14,
    lineHeight: 21,
    marginTop: 16,
  },
}));
