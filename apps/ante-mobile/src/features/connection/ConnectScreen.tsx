import { CameraView, useCameraPermissions } from "expo-camera";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeInDown,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors, withAlpha, type Palette } from "@/ui/theme";
import { AsciiField } from "@/features/background/AsciiField";
import { MascotRain } from "@/features/mascots/MascotRain";
import { PracticeWorkspace } from "@/features/practice/PracticeWorkspace";
import { usePrivacyPolicy } from "./PrivacyPolicy";
import { useConnection } from "./ConnectionProvider";
import { MODAL_SETTLE_MS } from "./modalSettle";
import { InstallCommand } from "./InstallCommand";
import { MaterializeMark } from "./MaterializeMark";
import { PairingLinkSheet } from "./PairingLinkSheet";
import {
  cameraDeniedNotice,
  cameraPermissionStep,
  type CameraNotice,
} from "./cameraPermission";
import { requestPairing } from "./pairingRequest";

const EASE = Easing.out(Easing.cubic);

type Entry = "welcome" | "connect" | "practice";

export function ConnectScreen() {
  const connection = useConnection();
  // A live connection transition unmounts practice, clearing the whole session.
  const start = connection.working || connection.error || connection.boxRetryHost ? "connect" : "welcome";
  // A retry hint expiring is not a connection change. Preserve offline drafts.
  return <EntryScreen key={connection.working ? "busy" : "idle"} start={start} />;
}

function EntryScreen({ start }: { start: "connect" | "welcome" }) {
  const [route, setEntry] = useState<Entry | null>(null);
  const entry = route ?? start;
  const colors = useColors();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { height, fontScale } = useWindowDimensions();
  const compact = height - insets.top - insets.bottom < 610 || fontScale > 1.25;

  if (entry === "practice") {
    return <PracticeWorkspace onExit={() => setEntry("welcome")} onConnect={() => setEntry("connect")} />;
  }
  if (entry === "connect") {
    return <ConnectionOptions onBack={() => setEntry("welcome")} onPractice={() => setEntry("practice")} />;
  }

  return (
    <View style={[
      styles.root,
      { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
    ]}>
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 12 }]}>
        <Animated.View
          style={styles.brand}
          entering={FadeIn.duration(450).easing(EASE)}
        >
          <AsciiField />
          <MaterializeMark size={compact ? 94 : 150} />
          <MascotRain />
        </Animated.View>
        <Animated.View entering={FadeInDown.duration(450).easing(EASE)} style={styles.welcome}>
          <Text accessibilityRole="header" style={styles.wordmark}>Ante Mobile</Text>
          <Text style={styles.summary}>Pick up work from your Mac or Box.</Text>
          <LiquidView
            onPress={() => setEntry("connect")}
            accessibilityLabel="Connect to Ante"
            tintColor={colors.inverseSurface}
            style={styles.button}
            innerStyle={styles.buttonSurface}
          >
            <Text style={styles.primaryLabel}>Connect to Ante</Text>
          </LiquidView>
          <LookAround onPress={() => setEntry("practice")} />
          <PrivacyLink />
        </Animated.View>
      </ScrollView>
    </View>
  );
}

function PrivacyLink({ disabled = false }: { disabled?: boolean }) {
  const styles = useStyles();
  const { openPrivacyPolicy, privacyPolicy } = usePrivacyPolicy();
  return (
    <>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel="Privacy policy"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={openPrivacyPolicy}
        style={[styles.privacyLink, disabled && { opacity: 0.5 }]}
      >
        <Text style={styles.privacyLinkText}>Privacy policy</Text>
      </Pressable>
      {privacyPolicy}
    </>
  );
}

function LookAround({ onPress, disabled = false }: { onPress: () => void; disabled?: boolean }) {
  const styles = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Look around first"
      accessibilityHint="Run example code, review changes and undo a patch offline"
      disabled={disabled}
      onPress={onPress}
      style={styles.look}
    >
      <Text style={styles.lookText}>Look around first</Text>
    </Pressable>
  );
}

// An invitation works even when the owner is using the same phone to reach the Mac.
// Keep the artwork inside the scroll area and leave room for the connection actions.
function ConnectionOptions({ onPractice, onBack }: { onPractice: () => void; onBack: () => void }) {
  const colors = useColors();
  const connectionStyles = useConnectionStyles();
  const styles = useStyles();
  const connection = useConnection();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState<"desktop" | "box" | null>(null);
  // Several frames can arrive before the camera unmounts. Review only the first.
  const acceptingScan = useRef(false);
  const closeScanner = () => {
    acceptingScan.current = false;
    setScanning(null);
  };
  const [pasting, setPasting] = useState<"desktop" | "sandbox" | null>(null);
  const [cameraNotice, setCameraNotice] = useState<CameraNotice | null>(null);
  const [askingCamera, setAskingCamera] = useState(false);
  // Keep navigation on this screen until the sheet hands off to live review.
  const [settling, setSettling] = useState(false);
  const reviewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (reviewTimer.current !== null) clearTimeout(reviewTimer.current);
  }, []);
  const afterDismiss = (review: () => void) => {
    setSettling(true);
    reviewTimer.current = setTimeout(() => {
      reviewTimer.current = null;
      setSettling(false);
      review();
    }, MODAL_SETTLE_MS);
  };
  const busy = connection.working || askingCamera || settling;
  useEffect(() => {
    if (Platform.OS !== "android" || busy || scanning || pasting) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => { onBack(); return true; });
    return () => sub.remove();
  }, [busy, scanning, pasting, onBack]);

  const scan = async (target: "desktop" | "box") => {
    if (busy) return;
    // Settings is the only way out of a permanent denial; a request would
    // resolve at once with the same answer and no prompt.
    if (cameraPermissionStep(permission) === "settings") {
      setCameraNotice(cameraDeniedNotice(permission!));
      return;
    }
    const asked = !permission?.granted;
    setAskingCamera(true);
    try {
      const result = asked ? await requestPermission() : permission!;
      if (result.granted) {
        setCameraNotice(null);
        if (asked) await new Promise((resolve) => setTimeout(resolve, MODAL_SETTLE_MS));
        acceptingScan.current = true;
        setScanning(target);
      } else setCameraNotice(cameraDeniedNotice(result));
    } catch {
      setCameraNotice({ message: "Camera unavailable. Try again, paste an invitation or enter a Box code.", openSettings: false });
    } finally {
      setAskingCamera(false);
    }
  };
  const error = connection.error;
  return (
    <View style={[
      styles.root,
      { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
    ]}>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 12 }]}
      >
        <Pressable accessibilityRole="button" accessibilityLabel="Back to welcome" disabled={busy} onPress={onBack} style={styles.back}>
          <Text style={styles.boxLabel}>Back</Text>
        </Pressable>
        <Animated.View
          pointerEvents="box-none"
          style={styles.intro}
          entering={FadeInDown.duration(700).delay(150).easing(EASE)}
        >
          <Text accessibilityRole="header" style={styles.title}>Connect to Ante</Text>
          <Text style={styles.subtitle}>
            On your Mac, open Ante Desktop and go to Settings → Connections → Pair phone.
          </Text>
        </Animated.View>
        <Animated.View
          pointerEvents="box-none"
          style={styles.actions}
          entering={FadeInDown.duration(700).delay(300).easing(EASE)}
        >
          {connection.working ? (
            <ActivityIndicator color={colors.content} style={styles.working} />
          ) : null}
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {cameraNotice ? (
            <View>
              <Text style={styles.error}>{cameraNotice.message}</Text>
              {cameraNotice.openSettings ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Open Settings"
                  onPress={() => void Linking.openSettings()}
                  hitSlop={8}
                >
                  <Text style={styles.settingsLink}>Open Settings</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          <View>
            {/* Glass in the theme's inverse: white on dark, black on light. */}
            <LiquidView
              onPress={() => setPasting("desktop")}
              disabled={busy}
              accessibilityLabel="Paste Desktop invitation"
              pressedScale={1.03}
              tintColor={colors.inverseSurface}
              style={styles.button}
              innerStyle={styles.buttonSurface}
            >
              <Text style={styles.primaryLabel}>Paste Desktop invitation</Text>
            </LiquidView>
          </View>
          <View>
            <LiquidView
              onPress={() => void scan("desktop")}
              disabled={busy}
              accessibilityLabel="Scan Desktop QR"
              pressedScale={1.03}
              style={styles.button}
              innerStyle={styles.buttonSurface}
            >
              <Text style={styles.secondaryLabel}>Scan Desktop QR</Text>
            </LiquidView>
          </View>
          <View style={styles.box}>
            <Text accessibilityRole="header" style={styles.boxTitle}>Ante Box</Text>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => setPasting("sandbox")}
              style={styles.boxAction}
            >
              <Text style={styles.boxLabel}>Enter Box name and code</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void scan("box")}
              style={styles.boxAction}
            >
              <Text style={styles.boxLabel}>Scan Box QR</Text>
            </Pressable>
          </View>
          <LookAround onPress={onPractice} disabled={busy} />
          <PrivacyLink disabled={busy} />
          <InstallCommand />
        </Animated.View>
      </ScrollView>
      <PairingLinkSheet
        isPresented={pasting !== null}
        sandbox={pasting === "sandbox"}
        retryHost={connection.boxRetryHost}
        onDismiss={() => setPasting(null)}
        onReview={(link) => {
          setPasting(null);
          // After the sheet is gone: a second modal can't present over it.
          // Never pair here: the owner must approve the named host first.
          const origin = pasting === "sandbox" ? "typed" : "pasted";
          afterDismiss(() => requestPairing(link, origin));
        }}
      />
      <Modal
        visible={scanning !== null}
        animationType="slide"
        onRequestClose={closeScanner}
      >
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={closeScanner}
          style={{
            flex: 1, backgroundColor: colors.background, paddingTop: insets.top, paddingBottom: insets.bottom,
            paddingLeft: insets.left, paddingRight: insets.right,
          }}
        >
          <Pressable accessibilityRole="button" onPress={closeScanner} style={styles.cancelScan}>
            <Text style={styles.boxLabel}>Cancel</Text>
          </Pressable>
          {scanning ? (
            <CameraView
              style={{ flex: 1 }}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => {
                if (!acceptingScan.current) return;
                closeScanner();
                afterDismiss(() => requestPairing(data, "scanner"));
              }}
            />
          ) : null}
          <ScrollView style={styles.instructions} contentContainerStyle={styles.guide}>
            <Text style={[connectionStyles.subtitle, { textAlign: "center" }]}>
              {scanning === "box"
                ? "Scan the pairing QR on your trusted Box console. If your Box uses Tailscale, connect this phone to the same network first."
                : "Scan the code in Ante Desktop → Settings → Connections."}
            </Text>
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  root: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    flexGrow: 1,
    justifyContent: "center",
    width: "100%",
    maxWidth: 520,
    alignSelf: "center",
    paddingHorizontal: 24,
  },
  back: { minHeight: 44, minWidth: 48, justifyContent: "center", alignSelf: "flex-start" },
  welcome: { alignItems: "stretch", width: "100%", maxWidth: 380, alignSelf: "center" },
  wordmark: { fontSize: 36, lineHeight: 43, color: colors.content, fontWeight: "700", letterSpacing: -1, textAlign: "center" },
  summary: { alignSelf: "center", marginTop: 9, marginBottom: 36, maxWidth: 320, fontSize: 17, lineHeight: 24, color: withAlpha(colors.content, 0.73), textAlign: "center" },
  privacyLink: {
    minHeight: 44,
    minWidth: 44,
    alignSelf: "center",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  privacyLinkText: {
    color: colors.content,
    fontSize: 14,
    textAlign: "center",
    textDecorationLine: "underline",
  },
  look: { minHeight: 52, justifyContent: "center", alignItems: "center", marginTop: 5, paddingHorizontal: 18 },
  lookText: { color: withAlpha(colors.content, 0.79), fontWeight: "500", fontSize: 16, lineHeight: 22, textAlign: "center" },
  // At the head, over the field.
  brand: {
    alignItems: "center",
    overflow: "hidden",
    marginHorizontal: -24,
    marginBottom: 12,
  },
  intro: {
    alignItems: "center",
    paddingBottom: 20,
  },
  title: {
    color: colors.content,
    fontSize: 32,
    lineHeight: 38,
    fontWeight: "700",
    textAlign: "center",
  },
  subtitle: {
    marginTop: 8,
    maxWidth: 360,
    color: withAlpha(colors.content, 0.78),
    fontSize: 16,
    lineHeight: 23,
    textAlign: "center",
  },
  actions: { gap: 12 },
  box: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: withAlpha(colors.content, 0.18),
    paddingTop: 16,
    marginTop: 8,
  },
  boxTitle: { color: colors.content, textAlign: "center", fontSize: 16, fontWeight: "600" },
  boxAction: { minHeight: 44, justifyContent: "center", alignItems: "center" },
  cancelScan: { alignSelf: "flex-start", minHeight: 48, justifyContent: "center", paddingHorizontal: 20 },
  instructions: { flexGrow: 0, maxHeight: "36%" },
  guide: { paddingHorizontal: 22, paddingVertical: 14 },
  boxLabel: { color: colors.content, fontSize: 16, fontWeight: "600", textAlign: "center" },
  working: {
    marginBottom: 4,
  },
  error: {
    color: colors.deletions,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 4,
  },
  settingsLink: { color: colors.content, textDecorationLine: "underline", fontSize: 15, fontWeight: "600", paddingBottom: 6 },
  primaryLabel: { color: colors.inverse, fontSize: 16, fontWeight: "600", textAlign: "center", flexShrink: 1 },
  // Both buttons: full width, a pill's height.
  button: {
    alignSelf: "stretch",
  },
  buttonSurface: {
    minHeight: 54,
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 16,
    justifyContent: "center",
  },
  secondaryLabel: { color: colors.content, fontSize: 16, fontWeight: "600", textAlign: "center", flexShrink: 1 },
}));

/** The connection screens' shared styles, in a palette's colours. */
export const connectionStyleSheet = (colors: Palette) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
      paddingHorizontal: 28,
    },
    title: {
      color: colors.content,
      fontSize: 34,
      lineHeight: 40,
      fontWeight: "600",
    },
    subtitle: { color: colors.muted, fontSize: 16, lineHeight: 24 },
    primary: {
      backgroundColor: colors.inverseSurface,
      borderRadius: 32,
      padding: 17,
      alignItems: "center",
    },
    primaryLabel: { color: colors.inverse, fontSize: 16, fontWeight: "600" },
    secondary: {
      color: colors.accent,
      textAlign: "center",
      padding: 14,
      fontSize: 16,
    },
    error: {
      color: colors.deletions,
      fontSize: 14,
      lineHeight: 21,
      marginBottom: 16,
    },
  });

export const useConnectionStyles = themedStyles(connectionStyleSheet);
