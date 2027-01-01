import { router } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, Text, View } from "react-native";

import { useProjectGit, type GitStatus } from "@/features/connection/useProjectGit";
import { PageBottomBlur, useSessionLayout } from "@/features/sessions/SessionScreen";
import { failureAlert } from "@/features/workspace/outcome";
import type { ChangedFile } from "@/features/workspace/types";
import { GradualBlur } from "@/ui/GradualBlur";
import { Icon, type IconName } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors } from "@/ui/theme";

import { ChangeList } from "./ChangeList";
import { CommitSheet } from "./CommitSheet";
import { keepDiff } from "./shownDiffs";

/** The commit button: the resting composer's height, so the pages' bottoms match. */
const BAR = 50;
/** How far the blur reaches past the bar. */
const BAR_FADE = 16;

/**
 * The project's uncommitted changes, after the desktop's changes panel and
 * diff view: each file with its status, the branch and totals being on the
 * line under the header. Tapping a file opens its
 * unified diff in a bottom sheet. The circle on a file stages or unstages it,
 * and staged files gather above the rest, as in the desktop's panel. A glass
 * button where the composer rests stages everything, or with something staged
 * opens the commit sheet, the desktop's commit box.
 */
export function ChangesView({
  projectId,
  worktreePath,
  active,
  fresh = false,
  files,
  loading,
  error,
  onChanged,
  harness,
}: {
  projectId: string;
  worktreePath?: string;
  /** Whether the page is showing, so the branch is only read when looked at. */
  active: boolean;
  /** A new worktree yet to be made: nothing to commit or push. */
  fresh?: boolean;
  files: ChangedFile[];
  loading?: boolean;
  error?: string | null;
  /** After a commit or push, to read the changes again. */
  onChanged: () => void;
  /** The composer's harness, which writes commit messages and pull requests. */
  harness?: string;
}) {
  const colors = useColors();
  const styles = useStyles();
  const { pageTop: top, bareBottom, dockBottom } = useSessionLayout();
  const [sheetOpen, setSheetOpen] = useState(false);
  const git = useProjectGit(
    projectId,
    !fresh && (active || sheetOpen),
    worktreePath,
    harness,
  );
  // Staging shown at once, ahead of the desktop's answer: each file's wanted
  // state, kept until the changes are read again after it is done.
  const [wanted, setWanted] = useState<Map<string, { staged: boolean; done: boolean }>>(new Map());
  const [shownFiles, setShownFiles] = useState(files);
  if (shownFiles !== files) {
    setShownFiles(files);
    setWanted((current) => new Map([...current].filter(([, entry]) => !entry.done)));
  }
  const [stagingAll, setStagingAll] = useState(false);

  const shown = files.map((file) => {
    const entry = wanted.get(file.relative);
    return entry
      ? { ...file, staged: entry.staged, unstaged: !entry.staged }
      : file;
  });
  // Partly staged files stay with the unstaged ones, their circle half filled.
  const staged = shown.filter((file) => file.staged && !file.unstaged);
  const unstaged = shown.filter((file) => !(file.staged && !file.unstaged));
  const bar = fresh ? null : barAction(files.length, staged.length, git.status);
  // The composer slides away with the chat page; the commit button takes its
  // place, else only the safe area and its blur are left below.
  const bottom = bar ? dockBottom + BAR + BAR_FADE : bareBottom;

  const changed = () => {
    git.reload();
    onChanged();
  };

  const stage = async (paths: string[], toStaged: boolean, all = false) => {
    const mark = (done: boolean) =>
      setWanted((current) => {
        const next = new Map(current);
        for (const path of paths) next.set(path, { staged: toStaged, done });
        return next;
      });
    mark(false);
    try {
      await git.run(
        all
          ? { action: toStaged ? "stageAll" : "unstageAll" }
          : { action: toStaged ? "stage" : "unstage", paths },
      );
      mark(true);
    } catch (reason) {
      setWanted((current) => new Map([...current].filter(([path]) => !paths.includes(path))));
      Alert.alert(...failureAlert(reason, toStaged
        ? {
            refused: "Couldn't stage",
            unconfirmed: "Staging not confirmed",
            unconfirmedMessage: "The files may have been staged. Check the changes before trying again.",
          }
        : {
            refused: "Couldn't unstage",
            unconfirmed: "Unstaging not confirmed",
            unconfirmedMessage: "The files may have been unstaged. Check the changes before trying again.",
          }));
    }
    onChanged();
  };

  const stageAll = async (toStaged: boolean) => {
    const paths = (toStaged ? unstaged : staged).map((file) => file.relative);
    if (paths.length === 0) return;
    setStagingAll(true);
    await stage(paths, toStaged, true);
    setStagingAll(false);
  };

  const open = (file: ChangedFile) =>
    router.push({ pathname: "/diff", params: { id: keepDiff(file) } });

  return (
    <>
      <ChangeList
        staged={staged}
        unstaged={unstaged}
        top={top}
        bottom={bottom}
        loading={loading}
        error={error}
        onOpen={open}
        staging={{
          toggle: (file) => void stage([file.relative], !(file.staged && !file.unstaged)),
          setAll: (value) => void stageAll(value),
        }}
      />
      {bar ? (
        <>
          <GradualBlur edge="bottom" height={bottom} color={colors.background} />
          <View style={[styles.bar, { bottom: dockBottom }]}>
            <LiquidView
              onPress={() => (bar.stage ? void stageAll(true) : setSheetOpen(true))}
              accessibilityLabel={bar.label}
              disabled={stagingAll}
              pressedScale={1.02}
              style={styles.barButton}
              innerStyle={styles.barInner}
            >
              {stagingAll ? (
                <ActivityIndicator color={colors.content} />
              ) : (
                <Icon name={bar.icon} size={18} />
              )}
              <Text style={styles.barLabel}>{bar.label}</Text>
            </LiquidView>
          </View>
        </>
      ) : (
        <PageBottomBlur />
      )}
      <CommitSheet
        key={git.scopeKey}
        draftKey={git.scopeKey}
        isPresented={sheetOpen}
        onDismiss={() => setSheetOpen(false)}
        status={git.status}
        error={git.error}
        staged={staged.length}
        changed={files.length}
        additions={staged.reduce((sum, f) => sum + f.additions, 0)}
        deletions={staged.reduce((sum, f) => sum + f.deletions, 0)}
        run={git.run}
        onChanged={changed}
      />
    </>
  );
}

/** What the bottom button offers: staging everything while nothing is, then
 *  committing what is, else its pull request. Publish, Sync and Create PR are
 *  the desktop's, so the phone offers none of them. None with nothing to do. */
export function barAction(
  changed: number,
  staged: number,
  status: GitStatus | null,
): { icon: IconName; label: string; stage?: boolean } | null {
  if (staged > 0) return { icon: "check", label: `Commit ${staged} ${staged === 1 ? "file" : "files"}` };
  if (changed > 0) return { icon: "add", label: "Stage All", stage: true };
  if (status?.pr) return { icon: "branch", label: `PR #${status.pr.number}` };
  return null;
}

const useStyles = themedStyles((colors) => ({
  bar: {
    position: "absolute",
    left: 0,
    right: 0,
  },
  // Inset like the resting composer pill.
  barButton: {
    marginHorizontal: 20,
  },
  // Nudged left, as the commit sheet's buttons, so icon and label look centred.
  barInner: {
    height: BAR,
    justifyContent: "center",
    gap: 8,
    paddingRight: 12,
  },
  barLabel: {
    color: colors.content,
    fontSize: 17,
    fontWeight: "600",
  },
}));
