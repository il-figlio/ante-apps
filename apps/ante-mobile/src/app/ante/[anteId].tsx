import { UsageLimitCard } from "@/features/sessions/UsageLimitCard";
import {
  Redirect,
  router,
  Stack,
  useIsFocused,
  useLocalSearchParams,
} from "expo-router";
import { useEffect, useMemo, useRef } from "react";
import { Text } from "react-native";
import { ConnectionNotice } from "@/features/connection/ConnectionNotice";
import { UnknownOutcomeNotice } from "@/features/workspace/UnknownOutcomeNotice";
import { hasNativeTranscript } from "@/features/connection/nativeLink";

import { chiefAsAnte } from "@/features/operator/chiefAnte";
import { useOperator } from "@/features/operator/OperatorProvider";
import { AnteMascot } from "@/features/mascots/AnteMascot";
import { useAnteModel } from "@/features/models/useAnteModel";
import { useDrawerActions, useDrawerSwipe } from "@/ui/ScenePager";
import { Timed } from "@/ui/Timed";
import { useConnection } from "@/features/connection/ConnectionProvider";
import { rememberPlace } from "@/features/workspace/lastPlace";
import { markAnteSeen, markAnteUnread } from "@/features/workspace/anteSeen";
import { Composer } from "@/features/sessions/Composer";
import { useDraft } from "@/features/sessions/drafts";
import { AnteChoose, AnteMessageActions } from "@/features/sessions/AnteCards";
import { useAnteAccent } from "@/features/workspace/anteAccent";
import { AccentOverride, ACCENTS, mix, themedStyles, useAccent, useScheme } from "@/ui/theme";
import { LiquidView } from "@/ui/LiquidView";
import { useNativeHeaderHeight } from "@/ui/useNativeHeaderHeight";
import type { Ante } from "@/features/workspace/types";
import { QuestionCard } from "@/features/sessions/QuestionCard";
import { EmptySession } from "@/features/sessions/EmptySession";
import {
  HEADER_HEIGHT,
  SessionContent,
  SessionFrame,
  SessionScreen,
} from "@/features/sessions/SessionScreen";
import { useAnteOnlyLayout } from "@/features/settings/anteOnly";
import { Transcript } from "@/features/sessions/Transcript";
import { NativeTranscript } from "@/features/sessions/NativeTranscript";
import type { TranscriptAgent } from "@/features/sessions/TranscriptTurn";
import {
  anteConversationId,
  useConversation,
  useConversationTurns,
  useWorkspace,
} from "@/features/workspace/WorkspaceProvider";

// An Ante has one long-lived conversation, so its screen is that conversation.
// Antes only, it is pushed over the list as a session is over its project:
// under the stack's native header, with back on the left and its ⋯ on the
// right as native items, and a frame of its own for its composer, so the
// whole screen slides in and out with the push.
export default function AnteRoute() {
  const [anteOnly] = useAnteOnlyLayout();
  return anteOnly ? <PushedAnte /> : <AnteScreen anteOnly={false} />;
}

function PushedAnte() {
  const headerHeight = useNativeHeaderHeight();
  return (
    <SessionFrame nativeHeaderHeight={headerHeight}>
      <AnteScreen anteOnly />
    </SessionFrame>
  );
}

function AnteScreen({ anteOnly }: { anteOnly: boolean }) {
  const { anteId, conversationId: chiefConversation } = useLocalSearchParams<{
    anteId: string;
    conversationId?: string;
  }>();
  const { antes, sendMessage, stop } = useWorkspace();
  useDrawerSwipe(!anteOnly);
  // The chief may not be among the phone's chosen Antes: its own info stands in.
  const { chief } = useOperator();
  const ante =
    antes.find((m) => m.id === anteId) ?? (chief?.id === anteId ? chiefAsAnte(chief) : undefined);
  const conversationId = ante
    ? chief?.id === ante.id && chiefConversation === chief.conversationId
      ? chief.conversationId
      : anteConversationId(ante.id)
    : null;
  const conversation = useConversation(conversationId);
  // Where the app opens next time.
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const placeId = ante?.id;
  useEffect(() => {
    if (placeId) rememberPlace(desktop, { kind: "ante", id: placeId });
  }, [desktop, placeId]);
  // Its replies are seen as they arrive while its chat is in front, unless
  // it was just marked unread: that holds until the chat is left.
  const focused = useIsFocused();
  const keptUnread = useRef(false);
  useEffect(() => {
    if (!focused) keptUnread.current = false;
    else if (ante && !keptUnread.current) markAnteSeen(desktop, ante);
  }, [focused, desktop, ante]);
  // An Ante's message being replied to, quoted over the next one sent. Kept
  // with the draft, so it comes back with it.
  const [, draft] = useDraft(ante ? anteConversationId(ante.id) : undefined);
  const drawer = useDrawerActions();
  const messageActions = useMemo(
    () => ({
      reply: (text: string) => draft.update(() => ({ quote: text })),
      // As Messages: the chat reads as new again, and the list comes up.
      markUnread: () => {
        if (!ante) return;
        keptUnread.current = true;
        markAnteUnread(desktop, ante);
        // Antes only, the list is the one back.
        if (anteOnly) router.back();
        else drawer.open();
      },
    }),
    [desktop, ante, drawer, anteOnly, draft],
  );
  // Stable, so the memoized turns keep their rows across polls.
  const name = ante?.name ?? "";
  const mascot = ante?.mascot ?? "";
  const color = ante?.color ?? "";
  const agentId = ante?.id;
  const identityKey = JSON.stringify(ante?.identity ?? null);
  const agent = useMemo(
    () => ({ name, mascot, color, id: agentId, identity: JSON.parse(identityKey) as unknown }),
    [name, mascot, color, agentId, identityKey],
  );
  const { model, harness, effort, access } = useAnteModel(ante);
  // The colour picked for this Ante's chat, over the app's accent.
  const anteAccent = useAnteAccent(ante?.id);
  const scheme = useScheme();
  // Antes only, a chat with no colour picked, here or for the app, is drawn
  // in the Ante's own: as is in the dark, deepened in the light to hold its
  // contrast on the pale background.
  const appAccent = useAccent();
  const ownAccent =
    anteOnly && appAccent === "theme" && /^#[0-9a-f]{6}$/i.test(color)
      ? scheme === "light"
        ? mix(color, "#000000", 0.22)
        : color
      : null;
  const chatAccent = anteAccent === "theme" ? ownAccent : ACCENTS[anteAccent][scheme];
  // A suggested reply goes as a message, with the mode shown as it is picked.
  const choose = useMemo(
    () => conversationId
      ? { conversationId, send: (text: string, card: string, onId: (id: string) => void) => sendMessage(conversationId, text, [], { shownMode: access, onId, card }) }
      : null,
    [conversationId, sendMessage, access],
  );
  if (!ante || !conversationId) return <Redirect href="/" />;

  const transcript = (
    <AccentOverride value={chatAccent}>
      <AnteChoose value={choose}>
        <AnteMessageActions value={messageActions}>
          {hasNativeTranscript
            ? <NativeTranscript key={ante.id} conversationId={conversationId} agent={agent} />
            : <AnteTranscript key={ante.id} conversationId={conversationId} agent={agent} />}
        </AnteMessageActions>
      </AnteChoose>
    </AccentOverride>
  );

  return (
    <Timed id="ante screen">
    <SessionScreen
      pill={{
        icon: <AnteMascot ante={ante} status={headerStatus(ante)} size={28} />,
        label: ante.name,
        // Its profile, reset and delete are managed on the desktop.
        onPress: undefined,
      }}
      // Settings on the right, as on a project.
      action={{ icon: "settings", label: "Settings", onPress: () => router.push("/settings") }}
      composer={
        <AccentOverride value={chatAccent}>
          {conversation.question ? (
            <QuestionCard conversationId={conversationId} prompt={conversation.question} />
          ) : null}
          {conversationId && conversation.usageLimit ? (
            <UsageLimitCard key={`usage:${conversationId}`} conversationId={conversationId} state={conversation.usageLimit} />
          ) : null}
          <Composer
            key={ante.id}
            draftKey={anteConversationId(ante.id)}
            questionShown={!!conversation.question}
            // One line: the header names the Ante, and its model lives in settings.
            active={focused}
            compact
            context=""
            branch=""
            model={model}
            effort={effort}
            harness={harness}
            onModelPress={() =>
              router.push({
                pathname: "/models",
                params: { projectId: "", sessionId: conversationId },
              })
            }
            busy={conversation.busy}
            onStop={stop && (() => stop(conversationId))}
            onSend={(text, attachments, sent) =>
              sendMessage(conversationId, text, attachments, { shownMode: access, ...sent })}
          />
        </AccentOverride>
      }
    >
      <ConnectionNotice error={conversation.error}>
        <UnknownOutcomeNotice outcomeKey={conversationId} />
      </ConnectionNotice>
      {anteOnly ? (
        <>
          {/* The stack's native header: back from the stack, the Ante's
              pill for a title, and its ⋯ as a native menu. */}
          <Stack.Screen
            options={{
              headerTitle: () => (
                <AnteTitle ante={ante} />
              ),
            }}
          />
          <Stack.Toolbar placement="right">
            <Stack.Toolbar.Button
              icon="gearshape"
              accessibilityLabel="Settings"
              onPress={() => router.push("/settings")}
            />
          </Stack.Toolbar>
          <SessionContent>{transcript}</SessionContent>
        </>
      ) : (
        // A suggested reply it offers is sent as the user's message.
        transcript
      )}
    </SessionScreen>
    </Timed>
  );
}

/** An Ante's header mascot holds still while it works: its chat shows that,
 *  beside the "Thinking…" line. The bulb still asks for you. */
function headerStatus(ante: Ante) {
  return ante.status === "working" ? "idle" : ante.status;
}

/** A pushed Ante's title: its mascot and name in a glass pill, which opens
 *  its profile. */
function AnteTitle({ ante, onPress }: { ante: Ante; onPress?: () => void }) {
  const styles = useTitleStyles();
  return (
    <LiquidView
      borderRadius={HEADER_HEIGHT / 2}
      style={styles.frame}
      innerStyle={styles.pill}
      onPress={onPress}
      accessibilityLabel={onPress ? ante.name : undefined}
      pressedScale={onPress ? 1.04 : undefined}
    >
      <AnteMascot ante={ante} status={headerStatus(ante)} size={28} />
      <Text style={styles.label} numberOfLines={1}>
        {ante.name}
      </Text>
    </LiquidView>
  );
}

const useTitleStyles = themedStyles((colors) => ({
  // Kept narrow so a long name truncates rather than spanning the header.
  frame: {
    maxWidth: 220,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    height: HEADER_HEIGHT,
    paddingLeft: 12,
    paddingRight: 18,
  },
  label: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 17,
    fontWeight: "600",
  },
}));

/** The Ante's turns, read here so a streaming reply re-renders only the transcript. */
function AnteTranscript({
  conversationId,
  agent,
}: {
  conversationId: string;
  agent: TranscriptAgent;
}) {
  const { turns, hasOlder, loadOlder } = useConversationTurns(conversationId);
  return turns.length > 0 ? (
    <Transcript turns={turns} agent={agent} hasOlder={hasOlder} loadOlder={loadOlder} />
  ) : (
    <EmptySession ante={agent} draftKey={conversationId} />
  );
}
