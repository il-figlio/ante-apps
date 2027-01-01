import { createContext, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, Image, Modal, Pressable, Text, View } from "react-native";

import {
  authenticateLock,
  isAppLockEnabled,
  lockAvailable,
  lockResultMessage,
  type LockResult,
} from "@/features/settings/appLock";
import { ANTE_MARK } from "@/ui/brand";
import { themedStyles, useColors } from "@/ui/theme";
import { needsUnlock } from "./lockPolicy";
import { appCover, takeTimeAway } from "./nativeLink";

const LockedContext = createContext(false);
/** True while the lock screen is up; screens that must not show over it check this. */
export const useAppLocked = () => use(LockedContext);

/** True while the lock screen or the privacy cover is up. */
const BlockedContext = createContext(false);
/**
 * A card that presents its own Modal over the app waits for this to be false
 * (and then a moment, see useSettledAfter): the cover goes up whenever the
 * app is not active, and a link that opens the app arrives with it.
 */
export const useAppBlocked = () => use(BlockedContext);

/**
 * Locks the app behind Face ID or the passcode: on a cold start, and on
 * returning after more than five minutes in the background. While the app is
 * inactive or in the background an opaque cover hides the content, so the app
 * switcher shows no transcript. The children stay mounted underneath, so a
 * short absence loses no state.
 */
export function AppLock({ children }: { children: ReactNode }) {
  const styles = useStyles();
  const colors = useColors();
  // Locked from the first frame when the lock is on; no-op devices unlock below.
  const [locked, setLocked] = useState(() => isAppLockEnabled());
  const [covered, setCovered] = useState(() => AppState.currentState !== "active");
  const [failed, setFailed] = useState<LockResult | null>(null);
  const [returns, setReturns] = useState(0);
  const backgroundedAt = useRef<number | null>(null);
  const asking = useRef(false);

  const unlock = useCallback(async () => {
    if (asking.current) return;
    asking.current = true;
    setFailed(null);
    try {
      if (!isAppLockEnabled() || !(await lockAvailable())) {
        setLocked(false);
        return;
      }
      const result = await authenticateLock("Unlock Ante");
      if (result === "passed") setLocked(false);
      else setFailed(result);
    } finally {
      asking.current = false;
    }
  }, []);

  useEffect(() => {
    if (locked && AppState.currentState === "active") void unlock();
    // Only on the cold start; later locks ask from the AppState handler.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        // The cover comes off with the decision, never before it, in one update.
        setReturns((count) => count + 1);
        setCovered(false);
        const away = needsUnlock(backgroundedAt.current, Date.now(), takeTimeAway());
        backgroundedAt.current = null;
        if (away && isAppLockEnabled()) {
          setLocked(true);
          void unlock();
        }
      } else {
        setCovered(true);
        // `inactive` is what Face ID's own prompt causes; only a real
        // background starts the clock.
        if (state === "background" && backgroundedAt.current === null)
          backgroundedAt.current = Date.now();
      }
    });
    return () => subscription.remove();
  }, [unlock]);

  // Turning the lock off while locked can't happen, but be safe.
  const showLock = locked && isAppLockEnabled();
  const note = failed ? lockResultMessage(failed) : null;
  // On iOS a native window: a Modal does not stay over the native-stack modals, so opening a link
  // took it down, and it could not be raised over a screen already presented.
  useEffect(() => {
    const subscription = appCover?.onUnlock(() => void unlock());
    return () => subscription?.remove();
  }, [unlock]);
  const cover = useMemo(() => ({
    visible: showLock || covered,
    armed: true,
    locked: showLock && !covered,
    title: "Ante is locked",
    note,
    action: "Unlock",
    background: colors.background,
    content: colors.content,
    muted: colors.muted,
  }), [showLock, covered, note, colors]);
  const latest = useRef(cover);
  // The window outlives this component. A screen that throws is caught inside the lock, which stays up.
  // Only when the lock itself goes does the plain error screen replace the whole app, and then nothing
  // would answer Unlock; that screen shows no workspace or error text, and "Try again" starts locked.
  // Before the effect below, which puts the cover back if React only re-runs both.
  useLayoutEffect(() => () => void appCover?.set({ ...latest.current, visible: false, armed: false }), []);
  useLayoutEffect(() => {
    latest.current = cover;
    void appCover?.set(cover);
  }, [cover]);
  // iOS put the cover up itself. If JS heard of leaving and returning together, nothing above changed and
  // nothing would take it down, so each return says again what should show.
  useLayoutEffect(() => {
    if (returns) void appCover?.set(latest.current);
  }, [returns]);
  return (
    <LockedContext value={showLock}>
      <BlockedContext value={showLock || covered}>
      {children}
      {appCover ? null : (
      <Modal
        visible={showLock || covered}
        animationType="none"
        presentationStyle="overFullScreen"
        statusBarTranslucent
        onRequestClose={() => {}}
      >
        <View style={styles.cover}>
          <Image
            source={ANTE_MARK}
            style={styles.mark}
            tintColor={colors.content}
            accessibilityIgnoresInvertColors
          />
          {showLock && !covered ? (
            <>
              <Text style={styles.title}>Ante is locked</Text>
              {note ? <Text style={styles.note}>{note}</Text> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Unlock"
                onPress={() => void unlock()}
                style={styles.button}
              >
                <Text style={styles.buttonLabel}>Unlock</Text>
              </Pressable>
            </>
          ) : null}
        </View>
      </Modal>
      )}
      </BlockedContext>
    </LockedContext>
  );
}

const useStyles = themedStyles((colors) => ({
  cover: {
    flex: 1,
    backgroundColor: colors.background,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  },
  mark: { width: 56, height: 56 },
  title: { color: colors.content, fontSize: 20, fontWeight: "600" },
  note: { color: colors.muted, fontSize: 14 },
  button: {
    backgroundColor: colors.inverseSurface,
    borderRadius: 32,
    paddingVertical: 15,
    paddingHorizontal: 36,
  },
  buttonLabel: { color: colors.inverse, fontSize: 16, fontWeight: "600" },
}));
