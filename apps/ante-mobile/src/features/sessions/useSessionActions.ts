import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import { ActionSheetIOS, Alert } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { failureAlert, type FailureWords } from "@/features/workspace/outcome";
import type { SessionSummary } from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { useScheme } from "@/ui/theme";

/** How long a deleted row takes to leave and the rows below to close up. */
export const REMOVE_MS = 240;

/** Tells a failed session action: the desktop's reason it was refused, or that it may still have happened. */
export const failed = (words: FailureWords) => (reason: unknown) => Alert.alert(...failureAlert(reason, words));

export const ARCHIVE_FAILED: FailureWords = {
  refused: "Could not archive the session",
  unconfirmed: "Archive not confirmed",
  unconfirmedMessage: "The session may have been archived. Check your desktop before trying again.",
};
export const RENAME_FAILED: FailureWords = {
  refused: "Could not rename the session",
  unconfirmed: "Rename not confirmed",
  unconfirmedMessage: "The session may have been renamed. Check your desktop before trying again.",
};

/**
 * What the desktop sidebar's menu does for a session, from a swipe or a long
 * press on a row of a session list: rename and archive (never delete), each asked first. Also
 * keeps one row's swipe actions out at a time. `canRename` and `canArchive`: what the host serves.
 */
export function useSessionActions(
  onDeleted: (session: SessionSummary) => void,
) {
  const scheme = useScheme();
  const { renameSession, archiveSession, supports } = useWorkspace();
  const canRename = supports("session.rename");
  const canArchive = supports("session.archive");

  const openRow = useRef<SwipeableMethods | null>(null);
  const swipeOpened = (row: SwipeableMethods) => {
    if (openRow.current !== row) openRow.current?.close();
    openRow.current = row;
  };
  const closeOpenRow = () => {
    openRow.current?.close();
    openRow.current = null;
  };

  // A deleted row fades out and the rows below slide up into its place. The
  // animations are on only while it goes, so switching projects, searching and
  // paging stay instant; the delete waits a render for them to be in place.
  const [removing, setRemoving] = useState<SessionSummary | null>(null);
  useEffect(() => {
    if (!removing) return;
    archiveSession(removing.id)
      .then(() => onDeleted(removing), failed(ARCHIVE_FAILED))
      .finally(() => setTimeout(() => setRemoving(null), REMOVE_MS));
    // Runs once per delete, with the rest as it was when it was asked for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [removing]);

  const rename = (session: SessionSummary) =>
    Alert.prompt(
      "Rename session",
      undefined,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Rename",
          isPreferred: true,
          onPress: (title?: string) => {
            const trimmed = title?.trim();
            if (trimmed && trimmed !== session.title)
              renameSession(session, trimmed).catch(failed(RENAME_FAILED));
          },
        },
      ],
      "plain-text",
      session.title,
    );
  const remove = (session: SessionSummary) =>
    Alert.alert(`Archive “${session.title}”?`, "It moves to the archive on your desktop.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Archive",
        onPress: () => setRemoving(session),
      },
    ]);
  const showActions = (session: SessionSummary) => {
    const actions = [
      ...(canRename ? [{ label: "Rename", run: rename }] : []),
      ...(canArchive ? [{ label: "Archive", run: remove }] : []),
    ];
    if (!actions.length) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: session.title,
        options: [...actions.map((action) => action.label), "Cancel"],
        cancelButtonIndex: actions.length,
        userInterfaceStyle: scheme,
      },
      (index) => actions[index]?.run(session),
    );
  };

  return { canRename, canArchive, removing, rename, remove, showActions, swipeOpened, closeOpenRow };
}
