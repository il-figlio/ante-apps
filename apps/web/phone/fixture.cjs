"use strict";
// These are the only app modules permitted in the browser bundle.
const views = new Set([
  "app/changes",
  "app/diff",
  "features/background/AsciiField",
  "features/background/logoField",
  "features/changes/ChangeList",
  "features/changes/ChangesView",
  "features/changes/DiffContent",
  "features/changes/DiffScreen",
  "features/changes/diffTheme",
  "features/changes/shownDiffs",
  "features/files/CodeView",
  "features/files/FileSearchBar",
  "features/files/FileTypeIcon",
  "features/files/codeScreen",
  "features/mascots/ProjectMascot",
  "features/mascots/antePixels",
  "features/mascots/projectMascots",
  "features/mascots/useFrameToggle",
  "features/sessions/Composer",
  "features/sessions/ComposerStyles",
  "features/sessions/EmptySession",
  "features/sessions/Markdown",
  "features/sessions/PixelVoice",
  "features/sessions/ProviderLogo",
  "features/sessions/SessionCard",
  "features/sessions/SessionFilterMenu",
  "features/sessions/SessionToolbar",
  "features/sessions/SessionsPage",
  "features/sessions/TerminalSpinner",
  "features/sessions/TranscriptTurn",
  "features/sessions/codeFence",
  "features/sessions/markdownParser",
  "features/sessions/providerSvgs",
  "features/sessions/transcriptFormat",
  "features/sessions/wordReveal",
  "features/workspace/ComposerWorkspace",
  "features/workspace/ProjectPages",
  "features/workspace/WorkspaceDrawer",
  "features/workspace/WorkspaceMenu",
  "features/workspace/projectHeader",
  "features/workspace/relativeTime",
  "features/workspace/routing",
  "ui/AnimationsPaused",
  "ui/CircleButton",
  "ui/Icon",
  "ui/LiquidView",
  "ui/SegmentedSwitch",
  "ui/brand",
  "ui/theme",
]);

// Replace device APIs, navigation and workspace I/O before resolving app modules.
// Shims never fall through to the parent app or to real paired services.
const shims = {
  "@expo/ui/swift-ui": `
    export const BottomSheet = () => null,
      Button = () => null,
      Group = () => null,
      HStack = () => null,
      Host = ({ children, style }) => <View style={style}>{children}</View>,
      Image = () => null,
      Label = () => null,
      List = () => null,
      Menu = ({ modifiers }) => {
        const label = modifiers.find((x) => typeof x === "string");
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={label}
            style={{ flex: 1 }}
            onPress={() => window.sim.unavailable(label)}
          />
        );
      },
      NavigationDestination = () => null,
      NavigationLink = () => null,
      NavigationStack = () => null,
      Picker = () => null,
      ProgressView = () => null,
      Section = () => null,
      Spacer = () => null,
      Text = () => null,
      VStack = () => null;
    import { Pressable, View } from "react-native";
  `,
  "@expo/ui/swift-ui/modifiers": `
    export const shapes = { circle: () => null, rectangle: () => null },
      accessibilityLabel = (x) => x,
      buttonStyle = () => null,
      containerBackground = () => null,
      contentShape = () => null,
      disabled = () => null,
      font = () => null,
      foregroundStyle = () => null,
      frame = () => null,
      lineLimit = () => null,
      listSectionSpacing = () => null,
      listStyle = () => null,
      monospacedDigit = () => null,
      navigationBarTitleDisplayMode = () => null,
      navigationTitle = () => null,
      pickerStyle = () => null,
      presentationDetents = () => null,
      presentationDragIndicator = () => null,
      scrollContentBackground = () => null,
      tag = () => null,
      truncationMode = () => null;
  `,
  expo: `
    export const requireNativeView = () => {
      throw Error("Outside visual fixture");
    };
  `,
  "expo-blur": 'export { View as BlurView } from "react-native";',
  "expo-clipboard": `
    export const setStringAsync = () => {
      throw Error("Not part of this offline view");
    };
  `,
  "expo-glass-effect": `
    export function GlassView() {
      throw Error("native disabled");
    }
    export const isLiquidGlassAvailable = () => false;
  `,
  "expo-haptics": `
    export const ImpactFeedbackStyle = { Light: 1 },
      impactAsync = () => {},
      selectionAsync = () => {};
  `,
  "expo-linear-gradient": 'export { View as LinearGradient } from "react-native";',
  "expo-router": `
    import { View, Text, Pressable } from "react-native";
    import { Icon } from "@/ui/Icon";
    import { useColors } from "@/ui/theme";
    export const useNavigation = () => ({ addListener: () => () => {} }),
      router = { push: (to) => window.sim.push(to), back: () => window.sim.back() };
    const passthrough = ({ children }) => children;
    function Toolbar({ children, placement }) {
      const c = useColors();
      return (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: placement === "right" ? c.surface : "transparent",
            borderRadius: 22,
          }}
        >
          {children}
        </View>
      );
    }
    Toolbar.View = passthrough;
    Toolbar.Button = ({ accessibilityLabel, children, onPress }) => {
      const c = useColors();
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          onPress={onPress}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <svg width="22" height="22" viewBox="0 0 24 24">
            <path
              d="M3 7h8M7 3v8M5 21 19 3M15 17h6"
              stroke={c.content}
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
          {children}
        </Pressable>
      );
    };
    Toolbar.Badge = ({ children }) => (
      <View
        style={{
          position: "absolute",
          top: -3,
          right: 0,
          backgroundColor: "#ff3b30",
          borderRadius: 10,
          width: 19,
          height: 19,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: "white", fontSize: 12, fontWeight: "600" }}>{children}</Text>
      </View>
    );
    Toolbar.Menu = () => (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Session actions"
        onPress={() => window.sim.unavailable("Session actions")}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="more" />
      </Pressable>
    );
    Toolbar.MenuAction = () => null;
    export const Stack = { Toolbar };
    export const usePathname = () => "/project/relay",
      useGlobalSearchParams = () => ({ projectId: "relay" }),
      useLocalSearchParams = () => window.sim.params,
      Redirect = () => null;
    Stack.Screen = ({ options }) => {
      const c = useColors();
      return (
        <View
          style={{
            height: 44,
            marginTop: window.insets.top,
            marginHorizontal: 12,
            marginBottom: 8,
            flexDirection: "row",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: 44,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 22,
              backgroundColor: c.surface,
            }}
          >
            {options.headerLeft?.()}
          </View>
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            {options.headerTitle?.()}
          </View>
          <View
            style={{
              width: 44,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 22,
              backgroundColor: options.headerRight ? c.surface : "transparent",
            }}
          >
            {options.headerRight?.()}
          </View>
        </View>
      );
    };
  `,
  "expo-router/react-navigation": "export const useHeaderHeight = () => 0;",
  "expo-sqlite/kv-store": `
    export default {
      getItemSync: () => null,
      setItem: () => {
        throw Error("Outside visual fixture");
      },
    };
  `,
  "features/background/FadingBackground": "export const FadingBackground = () => null;",
  "features/changes/CommitSheet": "export const CommitSheet = () => null;",
  "features/connection/AppLock": "export const useAppBlocked = () => false;",
  "features/connection/ConnectionNotice": `
    export const useOffline = () => false,
      PulsingDot = () => null;
  `,
  "features/connection/ConnectionProvider":
    "export const useConnection = () => ({ pairing: null });",
  "features/connection/aiConsentAlert": `
    export const alertAiConsent = () => {
      throw Error("Outside visual fixture");
    };
  `,
  "features/connection/linkError": `
    export const conversationErrorText = () => {
      throw Error("Outside visual fixture");
    };
  `,
  "features/connection/modalSettle": "export const useSettledAfter = () => true;",
  "features/connection/nativeLink": "export const hasLogoField = false;",
  "features/connection/useProjectChanges": `
    export const useProjectChanges = () => ({
      result: { files: [window.sim.file], branch: window.sim.row.branch },
      reload: () => {
        throw Error("Not part of this offline view");
      },
    });
  `,
  "features/connection/useProjectGit": `
    export const useProjectGit = () => ({
      scopeKey: "sample",
      status: null,
      error: null,
      reload: () => {
        throw Error("Not part of this offline view");
      },
      run: () => {
        throw Error("Not part of this offline view");
      },
    });
  `,
  "features/mascots/AnteMascot": "export const AnteMascot = () => null;",
  "features/mascots/PixelMascot": "export const PixelMascot = () => null;",
  "features/operator/OperatorEntry": "export const OperatorEntry = () => null;",
  "features/sessions/AnteCards": `
    export const AnteChoices = () => null,
      DocumentCard = () => null;
  `,
  "features/sessions/DictationBar": "export const DictationBar = () => null;",
  "features/sessions/LaunchedSessionCard": "export const LaunchedSessions = () => null;",
  "features/sessions/SessionScreen": `
    export const COMPOSER_INPUT_ID = "composer-input",
      COMPOSER_FADE = 16,
      useSessionLayout = () => window.layout,
      useKeyboardLift = () => ({});
    export const PageBottomBlur = () => null,
      SheetLayout = ({ children }) => children,
      HEADER_HEIGHT = 44,
      HEADER_GAP = 0;
  `,
  "features/sessions/TurnMetricsSheet": "export const TurnMetricsSheet = () => null;",
  "features/sessions/TypingPostureFocus": "export const TypingPostureFocus = () => null;",
  "features/sessions/attachments": `
    export const MAX_ATTACHMENTS = 0,
      watchClipboardImage = () => {},
      isImage = () => false,
      merge = () => {},
      pickFiles = () => {
        throw Error("Outside visual fixture");
      },
      pickPhotos = () => {
        throw Error("Outside visual fixture");
      },
      pasteImage = () => {
        throw Error("Outside visual fixture");
      };
  `,
  "features/sessions/dictation": `
    export const canDictate = () => false,
      insertDictation = () => {
        throw Error("Outside visual fixture");
      };
  `,
  "features/sessions/dictationPermission":
    'export const useMicAccess = () => ({ access: "unknown" });',
  "features/sessions/drafts": `
    import { useSyncExternalStore } from "react";
    const all = new Map();
    function draft(id) {
      if (!all.has(id)) {
        const listeners = new Set();
        let data = {
          text: "",
          files: [],
          quote: null,
          sending: null,
          preparing: 0,
          kept: [],
          droppedFiles: 0,
        };
        const subscribe = (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        };
        all.set(id, {
          subscribe,
          get: () => data,
          flush: () => true,
          update: (fn) => {
            data = { ...data, ...fn(data) };
            listeners.forEach((fn) => fn());
          },
        });
      }
      return all.get(id);
    }
    export function useDraft(id) {
      const ref = draft(id);
      return [useSyncExternalStore(ref.subscribe, ref.get), ref];
    }
    export const useHasKept = () => false,
      joinTexts = () => "",
      sendsAsBefore = () => false,
      startsOtherwise = () => false;
  `,
  "features/sessions/openTranscriptLink": `
    export const isExternalLink = () => false,
      openTranscriptLink = () => {
        throw Error("Outside visual fixture");
      };
  `,
  "features/sessions/sessionError": `
    export const sessionErrorContent = () => {
      throw Error("Outside visual fixture");
    };
  `,
  "features/sessions/useArrivals": `
    export const ARRIVE_MS = 0,
      useArrivals = (sessions) => ({ sessions, arriving: new Set(), moving: false });
  `,
  "features/sessions/useSessionActions": `
    export const ARCHIVE_FAILED = "",
      RENAME_FAILED = "",
      failed = () => {
        throw Error("Outside visual fixture");
      },
      useSessionActions = () => ({ canRename: false, canArchive: false, closeOpenRow: () => {} }),
      REMOVE_MS = 0;
  `,
  "features/sessions/useSessionPages": `
    export const useSessionPages = () => ({}),
      visibleSessions = (pages, rows, q) => rows.filter((x) => x.title.toLowerCase().includes(q));
  `,
  "features/settings/toolCalls": "export const useCollapsedToolCalls = () => [true];",
  "features/workspace/DuoWorkspaceContext":
    "export const useDuoWorkspace = () => ({ expanded: false });",
  "features/workspace/WorkspaceProvider": `
    export const useWorkspace = () => ({
      projects: window.sim.projects,
      antes: [],
      sessions: window.sim.sessions,
      edited: new Set(),
      rememberSession: () => {},
      supports: (key) => key === "project.changes",
      queuesFollowUps: true,
    });
  `,
  "features/workspace/anteSeen": "export const useUnreadAntes = () => new Set();",
  "features/workspace/executionStage": 'export const busyWords = () => "";',
  "features/workspace/outcome": `
    export const failureAlert = () => {},
      reasonText = () => {},
      SEND_FAILED = "",
      STOP_FAILED = "",
      wasRefused = () => false;
  `,
  "features/workspace/pendingCommands": `
    export class CommandIdentityError {}
    export const NOT_SAVED = "";
  `,
  "features/workspace/projectPick": "export const pickProject = () => false;",
  nativewind: "export const cssInterop = null;",
  "react-native-gesture-handler": 'export { View as GestureHandlerRootView } from "react-native";',
  "react-native-gesture-handler/ReanimatedSwipeable": "export default ({ children }) => children;",
  "react-native-keyboard-controller": `
    import { useSyncExternalStore } from "react";
    import { useDraft } from "@/features/sessions/drafts";
    import { COMPOSER_INPUT_ID } from "@/features/sessions/SessionScreen";
    const focused = () => document.activeElement?.id === COMPOSER_INPUT_ID;
    function observe(change) {
      document.addEventListener("focusin", change);
      document.addEventListener("focusout", change);
      return () => {
        document.removeEventListener("focusin", change);
        document.removeEventListener("focusout", change);
      };
    }
    export function useReanimatedKeyboardAnimation() {
      const editing = useSyncExternalStore(observe, focused);
      const [draft] = useDraft("project:" + window.sim.projects[0].id);
      const open = editing || draft.text.length > 0;
      return { progress: { get: () => Number(open) } };
    }
  `,
  "react-native-reanimated": `
    import { View, Text, FlatList } from "react-native";
    import { useRef, useReducer } from "react";
    export default { View, Text, FlatList };
    const fade = { duration: () => fade, delay: () => fade, easing: () => fade };
    export const Easing = { out: () => {} },
      FadeIn = fade,
      FadeOut = fade,
      LinearTransition = fade,
      interpolate = (x, [a, b], [c, d]) =>
        c + Math.min(1, Math.max(0, (x - a) / (b - a))) * (d - c),
      useAnimatedStyle = (fn) => {
        const s = fn();
        return s.opacity === 0 ? { ...s, pointerEvents: "none" } : s;
      },
      useSharedValue = (x) => {
        const [, redraw] = useReducer((n) => n + 1, 0);
        const ref = useRef();
        if (!ref.current)
          ref.current = {
            get: () => x,
            set: (value) => {
              if (value !== x) {
                x = value;
                redraw();
              }
            },
          };
        return ref.current;
      },
      useReducedMotion = () => true,
      withSpring = (x) => x,
      withTiming = (x) => x;
    export const useAnimatedRef = () => useRef(null),
      useAnimatedScrollHandler = (h) => (e) => {
        h.onScroll(e.nativeEvent);
      },
      scrollTo = (ref, x, y) => ref.current?.scrollToOffset({ offset: y, animated: false });
  `,
  "react-native-safe-area-context": `
    export function useSafeAreaInsets() {
      return window.insets;
    }
  `,
  "react-native-svg": `
    import React from "react";
    export default "svg";
    export const Circle = "circle",
      Path = "path",
      parse = (s) => s;
    export const SvgAst = ({ ast, override: o }) => {
      if (!ast) return null;
      const xml = ast
        .replace(
          /<svg([^>]*)>/,
          (_, a) =>
            '<svg xmlns="http://www.w3.org/2000/svg" ' +
            a.replaceAll(/(?:width|height|xmlns)="[^"]*"/g, "") +
            ' width="' +
            o.width +
            '" height="' +
            o.height +
            '">',
        )
        .replaceAll("currentColor", o.color || "#777");
      return (
        <img
          alt=""
          width={o.width}
          height={o.height}
          src={"data:image/svg+xml," + encodeURIComponent(xml)}
        />
      );
    };
    export const Svg = "svg",
      G = "g",
      Line = "line",
      Rect = "rect";
    export const SvgXml = ({ xml, width, height }) => (
      <img
        alt=""
        width={width}
        height={height}
        src={"data:image/svg+xml," + encodeURIComponent(xml)}
      />
    );
  `,
  "ui/ChoiceMenu": "export const ChoiceMenu = () => null;",
  "ui/Collapsible": "export const Collapsible = ({ children, open }) => (open ? children : null);",
  "ui/ContentPane": "export const useContentWidth = () => innerWidth;",
  "ui/DitherLoading": "export const useWarmDitherLoading = () => {};",
  "ui/GradualBlur": "export const GradualBlur = () => null;",
  "ui/SceneFade": "export const isModalRoute = () => false;",
  "ui/ScenePager": `
    export const useScenePager = (index) => ({ get: () => index });
    export const useDrawerActions = () => ({
        close: () => window.sim.closeDrawer(),
        closeThen: (callback) => {
          window.sim.closeDrawer();
          callback();
        },
      }),
      useDrawerOpen = () => true;
  `,
  "ui/Shimmer": "export const Shimmer = ({ children }) => children;",
};

module.exports = { views, shims };
