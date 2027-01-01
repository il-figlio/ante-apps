import { ChoiceMenu } from "@/ui/ChoiceMenu";
import { Button, Host, HStack, Menu, Spacer } from "@expo/ui/swift-ui";
import { useNavigation } from "expo-router";
import { accessibilityLabel, contentShape, frame, shapes } from "@expo/ui/swift-ui/modifiers";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Platform, Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { useAppBlocked } from "@/features/connection/AppLock";
import { alertAiConsent } from "@/features/connection/aiConsentAlert";
import { PulsingDot, useOffline } from "@/features/connection/ConnectionNotice";
import { useSettledAfter } from "@/features/connection/modalSettle";
import { conversationErrorText } from "@/features/connection/linkError";
import { failureAlert, reasonText, SEND_FAILED, STOP_FAILED, wasRefused } from "@/features/workspace/outcome";
import { CommandIdentityError, NOT_SAVED } from "@/features/workspace/pendingCommands";
import type { Harness } from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { FileTypeIcon } from "@/features/files/FileTypeIcon";
import { Icon, type IconName } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors, useScheme } from "@/ui/theme";

import {
  isImage,
  MAX_ATTACHMENTS,
  merge,
  pasteImage,
  pickFiles,
  pickPhotos,
  watchClipboardImage,
  type Attachment,
} from "./attachments";
import { DictationBar, type DictationEnd } from "./DictationBar";
import { joinTexts, sendsAsBefore, startsOtherwise, useDraft, type KeptMessage } from "./drafts";
import { useMicAccess } from "./dictationPermission";
import { RecordSprite } from "./PixelVoice";
import { canDictate, insertDictation } from "./dictation";
import { TypingPostureFocus } from "./TypingPostureFocus";
import { ProviderLogo } from "./ProviderLogo";
import {
  BOTTOM_ROW, BUTTON, COLLAPSED, EDGE, INPUT_MAX, INPUT_MIN, INPUT_MIN_COMPACT,
  MARGIN_COLLAPSED, MARGIN_EXPANDED, RADIUS, composerStyles,
} from "./ComposerStyles";
import { COMPOSER_INPUT_ID } from "./SessionScreen";

export type SendReport = {
  onId: (id: string) => void;
  /** Sent again after its reply was lost: the ID it went out under then. */
  earlierId?: string | null;
};

export const COMPOSER_PLACEHOLDER = "Plan, ask, build…";
/** Mid-turn the desktop steers with the message or queues it, as its setting says. */
const BUSY_PLACEHOLDER = "Send a follow-up…";
/** Mid-turn on a host that refuses a message until the turn ends. */
const WAIT_PLACEHOLDER = "Write now, send when this turn ends…";
const OFFLINE_PLACEHOLDER = "Reconnecting to desktop…";

/** Expanded layout: context row on top, buttons and model along the bottom. */
const TOP_ROW = 46;
/** The card's top edge above the field when there is no context to show. */
const TOP_BARE = 12;
/** The attachments' strip, under the context row as on the desktop. */
const THUMB = 48;
const STRIP = THUMB + 10;
/** The message being replied to, as an outlined pill above the field. */
const REPLY_ROW = 44;
const MORPH = { duration: 280, easing: Easing.out(Easing.cubic) };
const DICTATION_FADE = { duration: 180, easing: Easing.out(Easing.cubic) };
/** Tells one try at sending from the next, across the composers of a draft. */
let attempts = 0;

/**
 * The prompt field. At rest it's a single glass pill: add, the field and the
 * mic. Focused (or holding a draft) it grows into a card with the project and
 * branch on top and the model along the bottom.
 * One progress value drives the morph, and the TextInput stays the same
 * element throughout so focus and the keyboard are never interrupted. A React
 * Native TextInput, so keyboard-controller can track it (it matches `nativeID`).
 * While the desktop can't be reached, or the session's latest error stands,
 * the field gives way to a line saying so and nothing can be sent; a draft
 * waits under it.
 */
export function Composer({
  context,
  branch,
  model,
  effort,
  harness,
  onSend,
  busy = false,
  onStop,
  onModelPress,
  workspace,
  notice,
  active = true,
  draftKey,
  startsWith,
  compact = false,
  questionShown = false,
}: {
  /** Only the visible route may focus its composer in response to folding. */
  active?: boolean;
  /** The conversation (or `project:<id>`) its draft is kept for; unset, the draft lasts as long as the field. */
  draftKey?: string;
  /** For a new session: all it would start with now, as one text to compare. */
  startsWith?: string;
  /** Where this runs: the project, or the Ante. */
  context: string;
  branch: string;
  model: string;
  /** The model's effort, shown dimmer after its name as on desktop. */
  effort?: string;
  harness?: Harness;
  /** `sent.onId` hears the command ID the message goes out under, once it has one. */
  onSend: (text: string, attachments: Attachment[], sent: SendReport) => void | Promise<void>;
  busy?: boolean;
  onStop?: () => Promise<void>;
  /** Opens the model sheet. */
  onModelPress?: () => void;
  /** Where it works, shown in place of the context and branch. */
  workspace?: ReactNode;
  /** The session's latest error, in place of the field until tapped away. */
  notice?: { text: string; dismiss: () => void } | null;
  /**
   * One line, as an Ante's chat has it: no model or context, and the pill
   * stays a pill until the draft outgrows it. Then the field takes its own
   * row above add and send.
   */
  compact?: boolean;
  /** A question card shows above it: every kept message waits behind one line, so the card stays on screen. */
  questionShown?: boolean;
}) {
  const scheme = useScheme();
  const colors = useColors();
  const styles = useStyles();
  const offline = useOffline();
  // Losing the desktop holds back only what needs it, Send and Stop; the
  // person can keep writing. An error waits until it's back.
  const blocked = !offline && !!notice;
  const input = useRef<TextInput>(null);
  const submitted = useRef(false);
  const { queuesFollowUps } = useWorkspace();
  // `quote`: an Ante's message being replied to, shown over the field until sent or cleared.
  const [{ text, files: attachments, quote: reply, sending, preparing, kept, droppedFiles }, draft] =
    useDraft(draftKey);
  const setText = (value: string) => draft.update(() => ({ text: value }));
  // Attachments are not kept when the app is closed: the draft says how many to add again, on the
  // screen showing it.
  useEffect(() => {
    if (!active || !droppedFiles) return;
    draft.update(() => ({ droppedFiles: 0 }));
    Alert.alert(
      "Attachments not kept",
      `${droppedFiles === 1 ? "1 attachment" : `${droppedFiles} attachments`} in your draft ${droppedFiles === 1 ? "was" : "were"} not kept after Ante was closed. Add ${droppedFiles === 1 ? "it" : "them"} again.`,
    );
  }, [active, draft, droppedFiles]);
  const [inputHeight, setInputHeight] = useState(INPUT_MIN);
  const [dictating, setDictating] = useState(false);
  // A copied screenshot or photo: the add menu offers to paste it, as
  // React Native's field pastes only text.
  const [clipboardImage, setClipboardImage] = useState(false);
  useEffect(() => watchClipboardImage(setClipboardImage), []);
  // Where dictated words go: the cursor, or the selection they replace, in the text as it was then.
  const selection = useRef({ start: 0, end: 0 });
  const dictatedInto = useRef("");
  const canSend = (text.trim().length > 0 || attachments.length > 0) && !sending;
  // The host would refuse it until the turn ends.
  const waits = busy && !queuesFollowUps;
  const sendHint = offline
    ? "Available once your desktop reconnects"
    : preparing > 0
      ? "Available once your attachment is ready"
      : waits
        ? "Available when this turn ends"
        : undefined;
  // A draft, in words or files, keeps the card open.
  const holdsFiles = attachments.length > 0 || preparing > 0;
  const hasText = text.length > 0 || holdsFiles;
  // A compact draft past the pill's one line, measured at the pill's width so
  // the wider row it moves to can't fold it straight back.
  const [wraps, setWraps] = useState(false);
  const opens = compact ? wraps || holdsFiles || !!reply : hasText || !!reply;

  // Focus lives on the UI thread rather than in React state. The keyboard
  // starts moving as the field focuses, and a React commit in that same frame
  // makes Reanimated skip the KeyboardStickyView animation on iOS (new arch),
  // so the composer jumps up before the keyboard arrives. Typing commits, but
  // by then the keyboard is up. See "Missing animations on iOS" in the
  // keyboard-controller KeyboardStickyView docs.
  // With Reduce Motion on, the morph and the dictation fade are instant
  // state changes: same end states, no movement.
  const reducedMotion = useReducedMotion();
  const morphTiming = useMemo(() => (reducedMotion ? { ...MORPH, duration: 0 } : MORPH), [reducedMotion]);
  const fadeTiming = useMemo(() => (reducedMotion ? { ...DICTATION_FADE, duration: 0 } : DICTATION_FADE), [reducedMotion]);
  const focused = useSharedValue(false);
  const progress = useSharedValue(0);
  const morph = (expand: boolean) => progress.set(withTiming(expand ? 1 : 0, morphTiming));
  useEffect(() => {
    if (opens) progress.set(withTiming(1, morphTiming));
    else if (compact || !focused.get()) progress.set(withTiming(0, morphTiming));
  }, [opens, compact, focused, progress, morphTiming]);

  // Picking a message to reply to is ready to type the reply.
  useEffect(() => {
    if (reply) input.current?.focus();
  }, [reply]);

  // Lets go of the keyboard as the screen starts to leave, or as another
  // covers it. A popped screen is unmounted without ever losing focus, and
  // the native back button pops before JS hears of it, so this goes on the
  // transition's start, while the field is still on screen. Left focused, the
  // keyboard outlives the chat: the list behind rides it up, and the next
  // chat's field can't take focus until it is left and entered again.
  const navigation = useNavigation();
  useEffect(() => {
    const letGo = () => input.current?.blur();
    const offStart = navigation.addListener(
      "transitionStart" as never,
      (event: { data?: { closing?: boolean } }) => {
        if (event.data?.closing) letGo();
      },
    );
    const offBlur = navigation.addListener("blur", letGo);
    return () => {
      offStart();
      offBlur();
    };
  }, [navigation]);

  // Lets go of the keyboard as the field gives way.
  useEffect(() => {
    if (blocked) input.current?.blur();
  }, [blocked]);

  const strip = holdsFiles ? STRIP : 0;
  const replyRow = reply ? REPLY_ROW : 0;
  // An Ante's chat has no project or branch to name; the card closes up.
  const topRow = !compact && (workspace || context || branch) ? TOP_ROW : TOP_BARE;
  // A compact card keeps the pill's inset, so the pill's line measures true.
  const marginExpanded = compact ? MARGIN_COLLAPSED : MARGIN_EXPANDED;
  const expandedHeight = topRow + replyRow + strip + inputHeight + BOTTOM_ROW;

  const containerStyle = useAnimatedStyle(() => ({
    height: interpolate(progress.get(), [0, 1], [COLLAPSED, expandedHeight]),
    marginHorizontal: interpolate(progress.get(), [0, 1], [MARGIN_COLLAPSED, marginExpanded]),
  }));
  // The field slides from between the pill's buttons to its own band in the card.
  const inputStyle = useAnimatedStyle(() => {
    const p = progress.get();
    return {
      left: interpolate(p, [0, 1], [EDGE + BUTTON + 8, 18]),
      right: interpolate(p, [0, 1], [EDGE + BUTTON + 8, 18]),
      top: interpolate(p, [0, 1], [EDGE - 1, topRow + replyRow + strip]),
      bottom: interpolate(p, [0, 1], [EDGE, BOTTOM_ROW]),
    };
  });
  // Dictation takes over the bottom row: its buttons, and the pill's field.
  const dictation = useSharedValue(0);
  // Android still hit-tests transparent views. These absolute rows overlap the
  // collapsed input, so only their children may receive touches once the card
  // has finished opening. Keep this on the UI thread with the morph (no focus
  // state/React commit that would interrupt the iOS keyboard animation).
  const expandedOnly = useAnimatedStyle(() => ({
    opacity:
      interpolate(progress.get(), [0.35, 1], [0, 1], "clamp") * (1 - dictation.get()),
    ...(Platform.OS === "android" ? {
      pointerEvents: progress.get() === 1 && dictation.get() === 0
        ? "box-none" as const
        : "none" as const,
    } : {}),
  }));
  useEffect(() => {
    dictation.set(withTiming(dictating ? 1 : 0, fadeTiming));
  }, [dictating, dictation, fadeTiming]);
  const undictated = useAnimatedStyle(() => ({
    opacity: 1 - dictation.get(),
    ...(Platform.OS === "android" ? {
      pointerEvents: dictation.get() === 0 && !blocked ? "auto" as const : "none" as const,
    } : {}),
  }));
  const fieldShown = useAnimatedStyle(() => ({
    opacity: 1 - dictation.get() * (1 - progress.get()),
  }));

  const { access: micAccess, refresh: refreshMic } = useMicAccess();
  // The keyboard's own dictation key, when the native engine can't run: the
  // field takes focus and the person taps the key. Its text is typed text.
  const keyboardFallback = (reason?: string) => {
    Alert.alert(
      "Use the keyboard to dictate",
      `${reason ? `${reason} ` : ""}Tap the microphone key on the keyboard to dictate instead.`,
    );
    setTimeout(() => input.current?.focus(), 0);
  };
  const dictate = () => {
    if (!canDictate()) {
      keyboardFallback("On-device dictation needs iOS 26 or later.");
      return;
    }
    // The keyboard makes way; a draft keeps the card open above the recording.
    input.current?.blur();
    dictatedInto.current = draft.get().text;
    setDictating(true);
  };
  // The words only go into the field; sending stays the person's tap on Send.
  // They may come after this screen has gone: they still go into its draft, saved at once.
  const endDictation = (words: string | null, end: DictationEnd = "finished") => {
    setDictating(false);
    refreshMic();
    if (end === "fallback") {
      keyboardFallback();
      return;
    }
    if (!words) return;
    const next = insertDictation(draft.get().text, words, selection.current, dictatedInto.current);
    selection.current = { start: next.cursor, end: next.cursor };
    setText(next.text);
    draft.flush();
  };

  const attach = async (pick: (room: number) => Promise<Attachment[]>) => {
    const room = MAX_ATTACHMENTS - draft.get().files.length;
    if (room <= 0) {
      Alert.alert("Attachment limit", `A message can carry up to ${MAX_ATTACHMENTS} files.`);
      return;
    }
    draft.update((current) => ({ preparing: current.preparing + 1 }));
    try {
      const picked = await pick(room);
      if (!picked.length) return;
      // With what is held now: files sent or removed meanwhile stay gone. Its size error lands in the catch.
      draft.update((current) => ({ files: merge(current.files, picked) }));
      // Ready to say what they're for.
      input.current?.focus();
    } catch (reason) {
      Alert.alert("Could not attach", reason instanceof Error ? reason.message : String(reason));
    } finally {
      draft.update((current) => ({ preparing: current.preparing - 1 }));
    }
  };

  // Clears and folds back to the pill at once; a message the desktop never takes
  // is kept apart, above the field. An Ante's chat keeps the keyboard up for
  // the next message, as a messaging app; a session's card lets go of it.
  const send = async () => {
    // The draft stays put until the desktop can take it.
    if (!canSend || blocked || sendHint) return;
    const files = attachments;
    try {
      // A message put back beside new files can hold more than one send may.
      if (files.length > MAX_ATTACHMENTS) throw new Error(`A message can carry up to ${MAX_ATTACHMENTS} files.`);
      merge([], files);
    } catch (reason) {
      Alert.alert("Attachment limit", reason instanceof Error ? reason.message : String(reason));
      return;
    }
    const message = text.trim();
    // The same message, kept, written again by hand: it goes as its card's "Send again" would, under its
    // first ID. A card that can't go again as it was stays, and this is a new message.
    const twin = draft.get().kept.find((entry) => sendsAsBefore(entry) && !startsOtherwise(entry, startsWith) && entry.text === message && entry.quote === reply &&
      entry.files.length === files.length && entry.files.every((file, index) => file === files[index]));
    draft.update((current) => ({ text: "", files: [], quote: null, kept: current.kept.filter((entry) => entry !== twin) }));
    morph(false);
    if (!compact) {
      focused.set(false);
      // iOS can commit an autocorrection during blur, after we cleared the draft.
      submitted.current = Platform.OS === "ios";
      input.current?.blur();
    }
    await deliver(message, files, reply, twin);
  };
  // Sent again exactly as it went: the same text, quote and files, so the same command ID.
  const sendAgain = (message: KeptMessage) => {
    if (draft.get().sending || blocked || offline || waits || startsOtherwise(message, startsWith)) return;
    draft.update((current) => ({ kept: current.kept.filter((entry) => entry !== message) }));
    void deliver(message.text, message.files, message.quote, message);
  };
  // Into the field, after what is there; a second quote goes in as text, so neither is lost.
  const putBack = (message: KeptMessage) =>
    draft.update((current) => {
      const ownQuote = !current.quote || current.quote === message.quote;
      return {
        kept: current.kept.filter((entry) => entry !== message),
        text: joinTexts(ownQuote || !message.quote ? message.text : quoted(message.quote) + message.text, current.text),
        quote: ownQuote ? (current.quote ?? message.quote) : current.quote,
        files: [...message.files, ...current.files],
      };
    });
  const deliver = async (message: string, files: Attachment[], quote: string | null, earlier?: KeptMessage) => {
    // Saved before it goes out: the app may be closed before the answer.
    const again = earlier?.outcome === "unconfirmed";
    const attempt = ++attempts;
    // Still this try's: what the desktop said of its ID (drafts.ts `settleKept`) may have replaced it.
    const mine = (current: { sending: { attempt?: number } | null }) => current.sending?.attempt === attempt;
    draft.update(() => ({ sending: { text: message, files, quote, id: again ? earlier.id : null, sent: again, attempt,
      // Under its first ID it is still the message for the settings it was written with.
      startsWith: again ? earlier.startsWith : startsWith } }));
    draft.flush();
    const onId = (id: string) => {
      const before = draft.get().sending;
      draft.update((current) => (mine(current) ? { sending: { ...current.sending!, id, sent: true } } : {}));
      // Without its ID in the saved draft, a message that arrived would show as not sent after a restart.
      if (draft.flush() || again) return;
      draft.update((current) => (mine(current) ? { sending: before } : {}));
      throw new CommandIdentityError(NOT_SAVED, "notSaved");
    };
    try {
      // The quote is part of the command identity. It is kept with the message being sent.
      await onSend((quote ? quoted(quote) : "") + message, files, { onId, ...(again ? { earlierId: earlier.id } : {}) });
      draft.update((current) => (mine(current) ? { sending: null } : {}));
      draft.flush();
    } catch (reason) {
      const sending = draft.get().sending;
      // Gone: the desktop has it.
      if (!sending || sending.attempt !== attempt) return;
      // A first request declined before delivery can go straight back into an empty field.
      // Preserve any newer draft and keep an uncertain retry on its original card.
      if (!earlier && !sending.sent && reason instanceof CommandIdentityError && reason.reason === "notAgreed") {
        const now = draft.get();
        if (now.text === "" && now.files.length === 0 && now.quote === null) {
          draft.update(() => ({ sending: null, text, files, quote }));
          draft.flush();
          alertAiConsent("Message not sent", reason);
          return;
        }
      }
      const refused = wasRefused(reason);
      const exact = !(reason instanceof CommandIdentityError && reason.reason === "notExact");
      // Once it may have arrived, only proof about its ID says it did not.
      const notSent = !sending.sent || (refused && (!again || (reason instanceof CommandIdentityError && reason.reason === "notRun")));
      // Sent again, it was found never to have run (drafts.ts `settleKept`) while this try waited.
      const why = again && !sending.sent ? "It never ran." : conversationErrorText(reasonText(reason));
      const card: KeptMessage = {
        text: message,
        quote,
        files,
        fileCount: files.length,
        id: notSent ? null : sending.id,
        outcome: notSent ? "notSent" : "unconfirmed",
        ...(refused && notSent ? { reason: why } : {}),
        ...(!notSent && !exact ? { stale: true as const } : {}),
        ...(sending.startsWith !== undefined ? { startsWith: sending.startsWith } : {}),
      };
      // One card for one command ID.
      draft.update((current) => ({
        sending: null,
        kept: [...current.kept.filter((entry) => card.id === null || entry.id !== card.id), card],
      }));
      draft.flush();
      if (notSent && alertAiConsent("Message not sent", reason)) return;
      if (!refused) return;
      if (notSent) Alert.alert(SEND_FAILED.refused, why);
      // Only this try was refused: what went before may have arrived, as its card says.
      else Alert.alert(SEND_FAILED.unconfirmed, `This try wasn't sent. ${why} The first one may have arrived. Check the conversation before you send it again.`);
    }
  };

  return (
    <>
    {kept.length ? (
      <KeptMessages messages={kept} inline={questionShown ? 0 : KEPT_SHOWN} canSend={!sending && !blocked && !offline && !waits} startsWith={startsWith}
        onSendAgain={sendAgain} onPutBack={putBack} />
    ) : null}
    <Animated.View style={containerStyle}>
      <TypingPostureFocus
        enabled={active && !blocked && !dictating && !sending}
        onEnterTypingPosture={() => input.current?.focus()}
      />
      <LiquidView fill row={false} borderRadius={RADIUS} style={StyleSheet.absoluteFill}>
        <View />
      </LiquidView>

      {topRow === TOP_ROW ? (
        <Animated.View style={[styles.contextRow, expandedOnly]}>
          <View style={styles.picker}>
            {workspace ?? (
              <Text style={styles.context} numberOfLines={1}>
                {context} <Text style={styles.branch}>{branch}</Text>
              </Text>
            )}
          </View>
        </Animated.View>
      ) : null}

      {reply ? (
        <Animated.View style={[styles.reply, { top: topRow - 2 }, expandedOnly]}>
          <Text style={styles.replyText} numberOfLines={1}>
            {reply.replace(/\s+/g, " ").trim()}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel reply"
            hitSlop={10}
            onPress={() => draft.update(() => ({ quote: null }))}
          >
            <Icon name="close" size={16} color={colors.muted} />
          </Pressable>
        </Animated.View>
      ) : null}

      {holdsFiles ? (
        <Animated.View style={[styles.strip, { top: topRow + replyRow }, expandedOnly]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.stripContent}
          >
            {attachments.map((attachment) => (
              <AttachmentChip
                key={attachment.id}
                attachment={attachment}
                onRemove={() =>
                  draft.update((current) => ({ files: current.files.filter((item) => item.id !== attachment.id) }))
                }
              />
            ))}
            {preparing > 0 ? (
              <View style={styles.fileChip} accessible accessibilityLiveRegion="polite">
                <Text style={styles.fileName}>Preparing attachment…</Text>
              </View>
            ) : null}
          </ScrollView>
        </Animated.View>
      ) : null}

      <Animated.View style={[styles.inputSlot, inputStyle, fieldShown]}>
        <TextInput
          ref={input}
          nativeID={COMPOSER_INPUT_ID}
          value={text}
          editable={!dictating && !blocked}
          onChangeText={(value) => {
            if (!submitted.current) setText(value);
          }}
          onSelectionChange={(event) => {
            selection.current = event.nativeEvent.selection;
          }}
          onFocus={() => {
            submitted.current = false;
            focused.set(true);
            if (!compact) morph(true);
          }}
          onBlur={() => {
            focused.set(false);
            if (!opens) morph(false);
          }}
          onContentSizeChange={(event) =>
            setInputHeight(
              Math.min(
                INPUT_MAX,
                Math.max(compact ? INPUT_MIN_COMPACT : INPUT_MIN, event.nativeEvent.contentSize.height + 12),
              ),
            )
          }
          placeholder={offline ? OFFLINE_PLACEHOLDER : waits ? WAIT_PLACEHOLDER : busy ? BUSY_PLACEHOLDER : COMPOSER_PLACEHOLDER}
          placeholderTextColor={colors.muted}
          multiline
          keyboardAppearance={scheme}
          cursorColor={colors.accent}
          selectionColor={colors.accent}
          style={[styles.input, blocked && styles.hidden]}
        />
        {blocked && notice ? (
          <Animated.View
            key="error"
            entering={FadeIn.duration(fadeTiming.duration)}
            exiting={FadeOut.duration(fadeTiming.duration)}
            style={StyleSheet.absoluteFill}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Couldn't continue: ${notice.text}`}
              accessibilityHint="Dismisses the error so you can write again"
              onPress={notice.dismiss}
              style={({ pressed }) => [styles.status, pressed && styles.pressed]}
            >
              <Text style={[styles.statusLabel, styles.errorLabel]} numberOfLines={1}>
                {notice.text}
              </Text>
              <Icon name="close" size={14} color={colors.muted} />
            </Pressable>
          </Animated.View>
        ) : null}
      </Animated.View>

      {/* Bottom row, shared by both layouts: the buttons stay put as the card grows. */}
      <Animated.View
        pointerEvents={blocked ? "none" : "auto"}
        style={[styles.button, styles.leading, undictated, blocked && styles.disabled]}
      >
        <AddMenu
          onPaste={clipboardImage ? () => void attach(pasteImage) : undefined}
          onPhotos={() => void attach(pickPhotos)}
          onFiles={() => void attach(pickFiles)}
        />
      </Animated.View>

      {compact ? (
        // Lays the draft out at the pill field's width, unseen, to tell when it wraps.
        <Text
          aria-hidden
          pointerEvents="none"
          style={[styles.input, styles.measure]}
          onTextLayout={(event) => setWraps(event.nativeEvent.lines.length > 1)}
        >
          {text || " "}
        </Text>
      ) : null}

      {compact ? null : (
      <Animated.View
        style={[styles.modelChip, expandedOnly]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Model: ${model || "Default model"}${effort ? `, ${effort} effort` : ""}`}
          accessibilityHint="Choose the model, account, effort and permissions"
          onPress={onModelPress}
          style={({ pressed }) => [styles.modelPill, pressed && styles.pressed]}
        >
          {harness ? <ProviderLogo harness={harness} size={16} color={colors.content} /> : null}
          <Text style={styles.model} numberOfLines={1}>
            {model || "Default model"}
            {effort ? <Text style={styles.effort}> {effort}</Text> : null}
          </Text>
          <Icon name="chevronDown" size={14} color={colors.muted} />
        </Pressable>
      </Animated.View>
      )}

      <Animated.View
        pointerEvents={blocked ? "none" : "auto"}
        style={[styles.button, styles.trailing, undictated, blocked && styles.disabled]}
      >
        {/* A draft mid-turn sends; without one, or on a host that would refuse it, the button stops the turn. */}
        {canSend && !(waits && onStop) ? (
          <RoundButton
            icon="send"
            label="Send"
            hint={sendHint}
            onPress={() => void send()}
            primary
            disabled={!!sendHint}
          />
        ) : busy && onStop ? (
          <RoundButton label="Stop" hint={canSend ? "You can send your message when this turn ends" : undefined} onPress={() => { void onStop().catch((reason: unknown) => Alert.alert(...failureAlert(reason, STOP_FAILED))); }} primary disabled={offline}>
            <View style={styles.stop} />
          </RoundButton>
        ) : (
          <RoundButton
            label={micAccess === "denied" ? "Dictate (microphone access needed)" : "Dictate"}
            onPress={dictate}
          >
            <RecordSprite state={micAccess === "denied" ? "permission" : "idle"} size={BUTTON} />
          </RoundButton>
        )}
        {offline && canSend ? (
          <View pointerEvents="none" style={styles.sendStatus}>
            <PulsingDot />
          </View>
        ) : null}
      </Animated.View>

      {dictating ? (
        <Animated.View
          entering={FadeIn.duration(fadeTiming.duration)}
          exiting={FadeOut.duration(fadeTiming.duration)}
          style={styles.dictation}
        >
          <DictationBar onClose={endDictation} />
        </Animated.View>
      ) : null}
    </Animated.View>
    </>
  );
}

/** A reply's quote over the message, as the desktop reads it. */
function quoted(quote: string) {
  const line = quote.replace(/\s+/g, " ").trim();
  return line ? `> ${line.length > 280 ? line.slice(0, 279) + "…" : line}\n\n` : "";
}

/** Kept messages shown above the field; the rest open in a list, so the field and a question stay on screen. */
const KEPT_SHOWN = 2;

/**
 * Messages the desktop didn't take, or didn't confirm, above the field: what
 * happened, and either send it again as it was or put it back into the field.
 * The newest first; past `inline` of them, a line opens the others in a list that scrolls.
 */
function KeptMessages({ messages, inline, canSend, startsWith, onSendAgain, onPutBack }: {
  messages: KeptMessage[];
  inline: number;
  canSend: boolean;
  startsWith?: string;
  onSendAgain: (message: KeptMessage) => void;
  onPutBack: (message: KeptMessage) => void;
}) {
  const styles = useStyles();
  const [listed, setListed] = useState(false);
  // Never over the app's lock or its cover, nor until it has gone, as the pairing sheet.
  const ready = useSettledAfter(useAppBlocked());
  const newest = messages.map((message, index) => ({ message, index })).reverse();
  const rest = newest.slice(inline);
  const what = rest.every(({ message }) => message.outcome === "notSent") ? "not sent" : "kept";
  const more = inline > 0
    ? `${rest.length} more ${what}`
    : `${rest.length} ${rest.length === 1 ? "message" : "messages"} ${what}`;
  return (
    <>
      {newest.slice(0, inline).map(card)}
      {rest.length ? (
        <Pressable accessibilityRole="button" accessibilityLabel={more} onPress={() => setListed(true)} style={styles.keptMore}>
          <Text style={styles.keptAction}>{more}</Text>
        </Pressable>
      ) : null}
      <Modal visible={listed && rest.length > 0 && ready} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setListed(false)}>
        <View style={styles.keptSheet}>
          <Pressable accessibilityRole="button" accessibilityLabel="Done" onPress={() => setListed(false)} style={styles.keptDone}>
            <Text style={styles.keptAction}>Done</Text>
          </Pressable>
          <ScrollView contentContainerStyle={styles.keptList}>{rest.map(card)}</ScrollView>
        </View>
      </Modal>
    </>
  );

  function card({ message, index }: { message: KeptMessage; index: number }) {
    const missing = message.fileCount - message.files.length;
    const what = message.damaged
      ? "Ante could not read all of it. This is the draft as it was stored."
      : message.outcome === "notSent"
      ? message.reason ?? "Nothing ran."
      : "It may have arrived. Check the conversation before you send it again.";
    // Why only "Put in message" is offered; missing attachments are said below.
    const otherwise = startsOtherwise(message, startsWith);
    const why = message.damaged || missing > 0 || (sendsAsBefore(message) && !otherwise)
      ? ""
      : otherwise
        ? " The settings for a new session are no longer the ones you wrote it with. Check them, then put it in the message."
      : message.merged
        ? " An earlier version of Ante put it into your draft."
        : message.stale
          ? " Ante can't send it again under its first ID."
          : " Ante doesn't know its ID, so it can't send it again as it was.";
    return (
      <View key={`${message.id ?? "kept"}:${index}`} style={styles.kept} accessibilityLiveRegion="polite">
        <Text style={styles.keptTitle}>{message.damaged ? "Damaged draft" : message.outcome === "notSent" ? SEND_FAILED.refused : SEND_FAILED.unconfirmed}</Text>
        <Text style={styles.keptText} numberOfLines={2}>
          {message.quote ? `“${message.quote.replace(/\s+/g, " ").trim()}” ` : ""}{message.text || (message.fileCount ? "Attachments only" : "")}
        </Text>
        <Text style={styles.keptHint}>
          {what}
          {why}
          {missing > 0 ? ` ${missing === 1 ? "Its attachment wasn't" : `${missing} of its attachments weren't`} kept after Ante was closed.` : ""}
        </Text>
        <View style={styles.keptActions}>
          {sendsAsBefore(message) && !otherwise ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send again"
              disabled={!canSend}
              onPress={() => onSendAgain(message)}
              style={!canSend ? styles.disabled : undefined}
            >
              <Text style={styles.keptAction}>Send again</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel="Put in message" onPress={() => onPutBack(message)}>
            <Text style={styles.keptAction}>Put in message</Text>
          </Pressable>
        </View>
      </View>
    );
  }
}

/**
 * The add button: a native menu to attach photos or files, or the
 * clipboard's image when it holds one. The menu lies
 * over the button, its label an invisible box of the button's size, as in
 * SessionFilterMenu.
 */
function AddMenu({
  onPaste,
  onPhotos,
  onFiles,
}: {
  onPaste?: () => void;
  onPhotos: () => void;
  onFiles: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  if (Platform.OS === "android") return (
    <ChoiceMenu label="Add photos or files" actions={[
      ...(onPaste ? [{ label: "Paste Image", icon: "copy" as const, onPress: onPaste }] : []),
      { label: "Photo Library", icon: "image", onPress: onPhotos },
      { label: "Files", icon: "folder", onPress: onFiles },
    ]}>
      <View style={styles.round}><Icon name="add" size={18} color={colors.content} /></View>
    </ChoiceMenu>
  );
  return (
    <View>
      <View style={styles.round}>
        <Icon name="add" size={18} color={colors.content} />
      </View>
      <Host style={StyleSheet.absoluteFill}>
        <Menu
          modifiers={[accessibilityLabel("Add photos or files")]}
          label={
            <HStack
              modifiers={[
                frame({ width: BUTTON, height: BUTTON }),
                contentShape(shapes.circle()),
              ]}
            >
              <Spacer />
            </HStack>
          }
        >
          {onPaste ? (
            <Button label="Paste Image" systemImage="doc.on.clipboard" onPress={onPaste} />
          ) : null}
          <Button label="Photo Library" systemImage="photo.on.rectangle" onPress={onPhotos} />
          <Button label="Files" systemImage="folder" onPress={onFiles} />
        </Menu>
      </Host>
    </View>
  );
}

/** A held attachment: a photo's thumbnail, or a file's icon and name. */
function AttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: Attachment;
  onRemove: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const image = isImage(attachment);
  return (
    <View style={image ? styles.thumb : styles.fileChip}>
      {image ? (
        <Image source={{ uri: attachment.uri }} style={styles.thumbImage} resizeMode="cover" />
      ) : (
        <>
          <FileTypeIcon name={attachment.name} isDir={false} size={20} />
          <Text style={styles.fileName} numberOfLines={1}>
            {attachment.name}
          </Text>
        </>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Remove ${attachment.name}`}
        hitSlop={8}
        onPress={onRemove}
        style={({ pressed }) => [styles.remove, pressed && styles.pressed]}
      >
        <Icon name="close" size={10} color={colors.content} />
      </Pressable>
    </View>
  );
}

function RoundButton({
  icon,
  label,
  hint,
  onPress,
  primary = false,
  disabled = false,
  children,
}: {
  icon?: IconName;
  label: string;
  hint?: string;
  onPress?: () => void;
  primary?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const colors = useColors();
  const styles = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        styles.round,
        primary && styles.roundPrimary,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      {children ??
        (icon ? (
          <Icon name={icon} size={18} color={primary ? colors.inverse : colors.content} />
        ) : null)}
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  ...composerStyles(colors),
  stop: {
    width: 12,
    height: 12,
    borderRadius: 3,
    backgroundColor: colors.inverse,
  },
  contextRow: {
    position: "absolute",
    top: 12,
    left: 14,
    right: 14,
    flexDirection: "row",
  },
  picker: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 6,
  },
  inputSlot: {
    position: "absolute",
  },
  reply: {
    position: "absolute",
    left: 12,
    right: 12,
    height: REPLY_ROW - 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingLeft: 16,
    paddingRight: 14,
    borderRadius: (REPLY_ROW - 8) / 2,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderColor: colors.stroke,
  },
  replyText: {
    flex: 1,
    color: colors.muted,
    fontSize: 15,
  },
  strip: {
    position: "absolute",
    left: 0,
    right: 0,
    height: STRIP,
  },
  stripContent: {
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
  },
  thumb: {
    width: THUMB,
    height: THUMB,
  },
  thumbImage: {
    width: THUMB,
    height: THUMB,
    borderRadius: 10,
    backgroundColor: colors.fill,
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: THUMB,
    maxWidth: 180,
    paddingLeft: 10,
    paddingRight: 14,
    borderRadius: 10,
    backgroundColor: colors.fill,
  },
  fileName: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 13,
  },
  // Over the chip's top-right corner, as the desktop's.
  remove: {
    position: "absolute",
    top: -5,
    right: -5,
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.surfaceRaised,
  },
  measure: {
    position: "absolute",
    top: 0,
    left: EDGE + BUTTON + 8,
    right: EDGE + BUTTON + 8,
    flex: 0,
    opacity: 0,
  },
  button: {
    position: "absolute",
    bottom: EDGE,
  },
  leading: {
    left: EDGE,
  },
  trailing: {
    right: EDGE,
  },
  // Over the bottom row, edge to edge between the pill's ends.
  dictation: {
    position: "absolute",
    left: EDGE,
    right: EDGE,
    bottom: EDGE,
    height: BUTTON,
  },
  modelChip: {
    position: "absolute",
    bottom: EDGE,
    left: EDGE + BUTTON + 8,
    right: EDGE + BUTTON + 8,
    flexDirection: "row",
  },
  // Shaped like the round buttons beside it: their height, tint and full rounding.
  modelPill: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: BUTTON,
    paddingHorizontal: 12,
    borderRadius: BUTTON / 2,
    backgroundColor: colors.fill,
  },
  model: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 15,
    fontWeight: "500",
  },
  effort: {
    color: colors.muted,
    fontWeight: "400",
  },
  // In the field's place while nothing can be sent.
  status: {
    ...StyleSheet.absoluteFill,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  statusLabel: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: 15,
  },
  errorLabel: {
    flex: 1,
    color: colors.deletions,
  },
  hidden: {
    opacity: 0,
  },
  sendStatus: {
    position: "absolute",
    top: 0,
    right: 0,
  },
  // As the usage limit card over the composer.
  kept: {
    marginHorizontal: 12,
    marginBottom: 8,
    padding: 14,
    borderRadius: 18,
    backgroundColor: colors.fill,
    gap: 4,
  },
  keptTitle: { color: colors.content, fontSize: 14, fontWeight: "600" },
  keptText: { color: colors.content, fontSize: 13 },
  keptHint: { color: colors.muted, fontSize: 12 },
  keptActions: { flexDirection: "row", flexWrap: "wrap", gap: 24, paddingTop: 4 },
  keptAction: { color: colors.content, fontSize: 14, fontWeight: "600", paddingVertical: 6 },
  keptMore: { marginHorizontal: 26, marginBottom: 8, alignSelf: "flex-start" },
  keptSheet: { flex: 1, backgroundColor: colors.background, paddingTop: 12 },
  keptDone: { alignSelf: "flex-end", paddingHorizontal: 20, paddingBottom: 4 },
  keptList: { paddingBottom: 40 },
}));
