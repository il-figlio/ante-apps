import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { createContext, use } from "react";
import { Alert, Pressable, Text, View } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { failureAlert, SEND_FAILED, wasRefused } from "@/features/workspace/outcome";
import type { TurnItem } from "@/features/workspace/types";
import { Icon } from "@/ui/Icon";
import { themedStyles, useColors, withAlpha } from "@/ui/theme";

import { heldReply, holdReply, releaseReply, replyKey, useHeldReply } from "./replyLocks";

type DocumentItem = Extract<TurnItem, { type: "document" }>;

/** Sends a suggested reply on its card as the user's message in its conversation, telling its command ID; set by an Ante's chat. */
export const AnteChoose = createContext<{
  conversationId: string;
  send: (text: string, card: string, onId: (id: string) => void) => Promise<void>;
} | null>(null);

/** What a long-pressed message in an Ante's chat can do beyond copying. */
export const AnteMessageActions = createContext<{
  reply: (text: string) => void;
  markUnread: () => void;
} | null>(null);

/**
 * Picking a suggested reply on a card (`card`, its own ID), with a failed send told rather than lost.
 * Once one is picked, another tap on the same card sends nothing more (replyLocks.ts). Resolves
 * whether the reply picked is the card's: false once it is known not to have been sent, or when
 * another one was picked first.
 */
export function useAnteChoose() {
  const choice = use(AnteChoose);
  const desktop = useConnection().pairing?.desktop.fingerprint;
  if (!choice) return null;
  return (text: string, card: string): Promise<boolean> => {
    const key = replyKey(desktop, choice.conversationId, card);
    const held = heldReply(key);
    if (held) return Promise.resolve(held.option.trim() === text.trim());
    const mine = holdReply(key, text);
    void Haptics.selectionAsync();
    return choice.send(text, card, (id) => (mine.commandId = id)).then(
      () => true,
      (reason: unknown) => {
        Alert.alert(...failureAlert(reason, { ...SEND_FAILED, refused: "Couldn’t send" }));
        const refused = wasRefused(reason);
        // Only a refusal frees the card: a reply that may have arrived must not go twice.
        if (refused) releaseReply(key, mine);
        return !refused;
      },
    );
  };
}

/** A document an Ante wrote opens in a sheet, as a file does. */
export function openDocument(documentId: string, title?: string) {
  router.push({
    pathname: "/document",
    params: { documentId, ...(title ? { title } : {}) },
  });
}

/**
 * An Ante's suggested replies, as the desktop's: a card each with a ring. A tap
 * sends it; once a reply follows, the one sent is checked and the rest step
 * back.
 */
export function AnteChoices({ card, options, chosen }: { card: string; options: string[]; chosen?: string }) {
  const styles = useStyles();
  const colors = useColors();
  const choose = useAnteChoose();
  const choice = use(AnteChoose);
  const desktop = useConnection().pairing?.desktop.fingerprint;
  // Answered at the tap, so a second tap can't send another before the reply comes back from the
  // desktop. A refused one, or one found never to have run, can be picked again.
  const sent = useHeldReply(choice ? replyKey(desktop, choice.conversationId, card) : null);
  const reply = chosen ?? sent;
  const answered = reply != null;
  return (
    <View style={styles.list}>
      {options.map((option, index) => {
        const checked = answered && option.trim() === reply.trim();
        return (
          <Pressable
            key={index}
            accessibilityRole="button"
            accessibilityLabel={option}
            accessibilityState={{ checked, disabled: answered || !choose }}
            disabled={answered || !choose}
            onPress={() => void choose?.(option, card)}
            style={({ pressed }) => [
              styles.choice,
              checked && styles.checked,
              answered && !checked && styles.dimmed,
              pressed && styles.pressed,
            ]}
          >
            {checked ? (
              <View style={styles.tick}>
                <Icon name="check" size={11} color="#062e22" />
              </View>
            ) : (
              <View style={[styles.ring, { borderColor: withAlpha(colors.content, 0.35) }]} />
            )}
            <Text style={styles.label}>{option}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** ArtifactCard: the document's mark and title; a tap opens the reader. */
export function DocumentCard({ document }: { document: DocumentItem }) {
  const styles = useStyles();
  const colors = useColors();
  const visual = document.kind === "html" || document.kind === "visual";
  return (
    <View style={styles.list}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open ${visual ? "visual" : "document"} ${document.title}`}
        onPress={() => openDocument(document.documentId, document.title)}
        style={({ pressed }) => [styles.document, pressed && styles.pressed]}
      >
        <Icon
          name={visual ? "metrics" : "note"}
          size={16}
          color={withAlpha(colors.content, 0.55)}
        />
        <Text style={styles.title} numberOfLines={1}>
          {document.title}
        </Text>
      </Pressable>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  list: {
    alignItems: "flex-start",
    gap: 6,
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 8,
  },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    maxWidth: "80%",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: withAlpha(colors.content, 0.1),
    paddingVertical: 6,
    paddingLeft: 10,
    paddingRight: 12,
  },
  checked: {
    borderColor: withAlpha(colors.content, 0.2),
  },
  dimmed: {
    opacity: 0.45,
  },
  pressed: {
    backgroundColor: withAlpha(colors.content, 0.05),
  },
  ring: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1.5,
  },
  tick: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: "#34d399",
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 14,
    lineHeight: 20,
  },
  document: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    maxWidth: "100%",
    minHeight: 38,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.stroke,
    backgroundColor: withAlpha(colors.content, 0.03),
    paddingLeft: 12,
    paddingRight: 14,
    paddingVertical: 8,
  },
  title: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 14,
    lineHeight: 20,
  },
}));
