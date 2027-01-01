import { router } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Platform, Switch, Text, View } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { approvalHost } from "@/features/operator/approvalHost";
import { forgetOutcomeMessage, type ForgetResult } from "@/features/connection/forgetDesktop";
import { radii, themedStyles, useColors } from "@/ui/theme";
import {
  authenticateLock,
  currentLockMethod,
  isAppLockEnabled,
  lockMethodLabel,
  setAppLockEnabled,
  useAppLockEnabled,
  type LockMethod,
} from "./appLock";
import { SettingsRow } from "./SettingsUI";

/** The App lock switch and "Forget this desktop", as grouped cards for the settings page. */
export function SecuritySettings() {
  const colors = useColors();
  const styles = useStyles();
  const enabled = useAppLockEnabled();
  const connection = useConnection();
  const { box } = approvalHost(connection.catalog, connection.pairing?.desktop, connection.reported);
  const [method, setMethod] = useState<LockMethod | null>(null);
  useEffect(() => {
    void currentLockMethod().then(setMethod);
  }, []);
  const available = method !== "none";
  const label = lockMethodLabel(method ?? "passcode", Platform.OS);

  const toggle = async (on: boolean) => {
    const now = await currentLockMethod();
    setMethod(now);
    if (on && now === "none") {
      Alert.alert(
        "Set up a passcode first",
        "This phone has no Face ID, Touch ID or passcode set up, so there is nothing to lock Ante with. Set one up in the phone’s Settings, then turn this on.",
      );
      return;
    }
    // Both directions need the person who holds the phone: turning it on
    // proves the lock works before it can lock them out, and turning it off
    // stops someone else with the unlocked phone from removing it. Cancelling
    // leaves the setting as it was.
    if (now !== "none") {
      const result = await authenticateLock(on ? "Turn on the app lock" : "Turn off the app lock");
      if (result !== "passed") return;
    }
    try {
      setAppLockEnabled(on);
    } catch {
      // Nothing changed: the setting in memory and on screen is still the old one.
      Alert.alert(
        "Couldn’t change the app lock",
        `Ante couldn’t save the change, so the app lock is still ${isAppLockEnabled() ? "on" : "off"}. Try again.`,
      );
    }
  };
  // Says only what happened: an erase that did not finish is reported as such, with a retry.
  const report = (result: ForgetResult) => {
    const message = forgetOutcomeMessage(result);
    if (!message) return;
    Alert.alert(
      message.title,
      message.body,
      message.retry
        ? [
            { text: "Later", style: "cancel" },
            {
              text: "Try again",
              onPress: () =>
                void connection
                  .retryForget()
                  .then(report)
                  .catch((reason) => Alert.alert("Could not finish erasing", String(reason))),
            },
          ]
        : undefined,
    );
  };
  const forget = () =>
    Alert.alert(
      box ? "Forget this Box?" : "Forget this desktop?",
      `This phone leaves the ${box ? "Box" : "desktop"}, and erases its pairing, this phone’s identity and what it kept for this ${box ? "Box" : "desktop"}: workspace choices, cached chats, project backgrounds and reactions. App-wide settings such as theme, notifications and chat colours stay. To use it again, pair with a new code.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Forget",
          style: "destructive",
          onPress: () => {
            void connection
              .forget()
              .then((result) => {
                router.replace("/");
                report(result);
              })
              .catch((reason) => Alert.alert("Could not forget", String(reason)));
          },
        },
      ],
    );
  return (
    <>
      <Text style={styles.heading}>Security</Text>
      <View style={styles.card}>
        <SettingsRow
          icon="lock"
          label="App lock"
          onPress={() => void toggle(!enabled)}
          accessory={
            <Switch
              accessibilityLabel="App lock"
              value={enabled}
              onValueChange={(on) => void toggle(on)}
              trackColor={{ true: colors.accent }}
            />
          }
        />
      </View>
      <Text style={styles.note}>
        {!available
          ? "This phone has no Face ID, Touch ID or passcode set up. Set one up in Settings to use the app lock."
          : method === "passcode"
            ? `Off by default. When on, asks for ${label} when you open Ante, and after 5 minutes away.`
            : `Off by default. When on, asks for ${label} when you open Ante, and after 5 minutes away. If ${label} doesn’t work, the phone offers your passcode.`}
      </Text>
      <View style={[styles.card, styles.gap]}>
        <SettingsRow
          icon="computerOff"
          label={box ? "Forget this Box" : "Forget this desktop"}
          showChevron={false}
          destructive
          onPress={forget}
        />
      </View>
    </>
  );
}

const useStyles = themedStyles((colors) => ({
  heading: { color: colors.muted, fontSize: 15, marginTop: 24, marginBottom: 8, marginLeft: 16 },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.card,
    borderCurve: "continuous",
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  gap: { marginTop: 24 },
  note: { color: colors.muted, fontSize: 13, lineHeight: 18, marginTop: 8, marginHorizontal: 16 },
}));
