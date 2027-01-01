import { Fragment, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";

import { FileTypeIcon } from "@/features/files/FileTypeIcon";
import type { ChangedFile } from "@/features/workspace/types";
import { Icon, type IconName } from "@/ui/Icon";
import { withAlpha, themedStyles, useColors } from "@/ui/theme";

import { formatCount, CODE_FONT, splitPath, STATUS_LETTER, useDiffTheme } from "./diffTheme";

/** The grid every row shares: an inset from the cards' edges, a leading slot
 *  for the branch icon or a file's check circle, and the gap after it, so their
 *  text starts in one column. Section titles start on the leading edge. */
const INSET = 16;
const LEAD = 22;
const LEAD_GAP = 10;
/** A file's type icon before its name. */
const TYPE_ICON = 14;

/** The same rows in both flows. Staging controls exist only with live handlers. */
export function ChangeList({
  staged = [],
  unstaged,
  onOpen,
  staging,
  top = 0,
  bottom = 0,
  loading,
  error,
}: {
  staged?: ChangedFile[];
  unstaged: ChangedFile[];
  onOpen: (file: ChangedFile) => void;
  staging?: { toggle: (file: ChangedFile) => void; setAll: (value: boolean) => void };
  top?: number;
  bottom?: number;
  loading?: boolean;
  error?: string | null;
}) {
  const styles = useStyles();
  const [collapsed, setCollapsed] = useState<Set<"staged" | "changes">>(new Set());
  const toggleSection = (section: "staged" | "changes") =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(section)) next.add(section);
      return next;
    });

  const list = (section: ChangedFile[]) =>
    section.map((file, index) => (
      <Fragment key={file.relative}>
        {index > 0 ? <View style={[styles.divider, !staging && styles.readOnlyDivider]} /> : null}
        <FileChange
          file={file}
          onPress={() => onOpen(file)}
          onToggle={staging ? () => staging.toggle(file) : undefined}
        />
      </Fragment>
    ));

  return (
    <ScrollView
      contentContainerStyle={[styles.content, { paddingTop: top, paddingBottom: bottom }]}
      showsVerticalScrollIndicator={false}
    >
      {staged.length === 0 && unstaged.length === 0 ? (
        // Nothing to list: the Changes card, folded and at zero, rather than a note.
        <View style={styles.sections}>
          <Section title="Changes" count={0} loading={loading && !error} />
          {error ? <Text style={styles.empty}>{error}</Text> : null}
        </View>
      ) : (
        <View style={styles.sections}>
          {staged.length > 0 ? (
            <Section
              key="staged"
              title="Staged Changes"
              count={staged.length}
              open={!collapsed.has("staged")}
              onToggle={() => toggleSection("staged")}
              action={staging && { icon: "minus", label: "Unstage All", onPress: () => staging.setAll(false) }}
            >
              {list(staged)}
            </Section>
          ) : null}
          {unstaged.length > 0 ? (
            <Section
              key="changes"
              title="Changes"
              count={unstaged.length}
              open={!collapsed.has("changes")}
              onToggle={() => toggleSection("changes")}
              action={staging && { icon: "add", label: "Stage All", onPress: () => staging.setAll(true) }}
            >
              {list(unstaged)}
            </Section>
          ) : null}
        </View>
      )}
    </ScrollView>
  );
}

/** A section as a card: its header, after the desktop's, with its title and
 *  count, staging or unstaging all of it, and a chevron; tapping the header
 *  folds the files away to leave just the header. */
function Section({
  title,
  count,
  open = false,
  onToggle,
  action,
  loading = false,
  children,
}: {
  title: string;
  count: number;
  /** Without these, as with no changes, the card stays folded and does nothing. */
  open?: boolean;
  onToggle?: () => void;
  action?: { icon: IconName; label: string; onPress: () => void };
  /** Shows a spinner for the count while the changes are first read. */
  loading?: boolean;
  children?: ReactNode;
}) {
  const colors = useColors();
  const styles = useStyles();
  const empty = count === 0;
  return (
    <View style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open, disabled: !onToggle }}
        disabled={!onToggle}
        onPress={onToggle}
        style={({ pressed }) => [styles.section, pressed && styles.fileRowPressed]}
      >
        <View style={styles.sectionHeading}>
          <Text style={styles.sectionTitle} numberOfLines={1}>
            {title}
          </Text>
          {loading ? (
            <ActivityIndicator size="small" color={colors.muted} />
          ) : (
            <View style={[styles.badge, empty && styles.badgeEmpty]}>
              <Text style={[styles.badgeLabel, empty && styles.badgeLabelEmpty]}>{formatCount(count)}</Text>
            </View>
          )}
        </View>
        {action ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={action.label}
            onPress={action.onPress}
            hitSlop={8}
            style={({ pressed }) => [styles.sectionAction, pressed && styles.sectionPressed]}
          >
            <Icon name={action.icon} size={18} color={colors.muted} />
          </Pressable>
        ) : null}
        <View style={styles.chevron}>
          <Icon
            name={open ? "chevronDown" : "chevronRight"}
            size={16}
            color={onToggle ? colors.muted : colors.faint}
          />
        </View>
      </Pressable>
      {open ? (
        <Animated.View entering={FadeIn.duration(180)}>
          <View style={styles.cardDivider} />
          {children}
        </Animated.View>
      ) : null}
    </View>
  );
}

function FileChange({
  file,
  onPress,
  onToggle,
}: {
  file: ChangedFile;
  onPress: () => void;
  onToggle?: () => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  const { name, dir } = splitPath(file.relative);
  const staged = !!file.staged && !file.unstaged;
  const partly = !!file.staged && !!file.unstaged;
  const diff = useDiffTheme();
  // As on desktop, a deleted file has no diff to open.
  const openable = file.lines.length > 0;

  return (
    // Laid out like the SessionCard in the drawer.
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={onToggle ? undefined :
        `${file.relative}, ${file.status}, added ${formatCount(file.additions)}, removed ${formatCount(file.deletions)}`}
      disabled={!openable}
      onPress={onPress}
      style={({ pressed }) => [styles.fileRow, pressed && styles.fileRowPressed]}
    >
      {onToggle ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel={staged ? `Unstage ${name}` : `Stage ${name}`}
          accessibilityState={{ checked: staged ? true : partly ? "mixed" : false }}
          onPress={onToggle}
          hitSlop={{ top: 12, bottom: 12, left: 14, right: 8 }}
          style={[styles.check, staged && styles.checkOn, partly && styles.checkPartly]}
        >
          {staged ? (
            <Icon name="check" size={13} color={colors.inverse} />
          ) : partly ? (
            <Icon name="minus" size={13} color={colors.content} />
          ) : null}
        </Pressable>
      ) : null}
      <View style={styles.fileText}>
        <View style={styles.cardLine}>
          {/* The explorer's file-type icon, as on the Files page and desktop. */}
          <View style={styles.typeIcon}>
            <FileTypeIcon name={name} isDir={false} size={TYPE_ICON} />
          </View>
          <Text style={styles.fileName} numberOfLines={1}>
            {name}
          </Text>
          {file.additions > 0 ? (
            <Text style={[styles.count, { color: diff.add.fg }]}>+{formatCount(file.additions)}</Text>
          ) : null}
          {file.deletions > 0 ? (
            <Text style={[styles.count, { color: diff.del.fg }]}>-{formatCount(file.deletions)}</Text>
          ) : null}
        </View>
        <View style={styles.cardLine}>
          <View style={styles.dirRow}>
            <View style={styles.typeIcon}>
              <Icon name="folder" size={12} color={colors.faint} />
            </View>
            <Text style={styles.dir} numberOfLines={1}>
              {dir || "/"}
            </Text>
          </View>
          <Text style={[styles.status, { color: diff.status[file.status] }]}>
            {STATUS_LETTER[file.status]}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  sections: {
    gap: 12,
    paddingTop: 4,
  },
  // Cards over the page: a light wash, as the sheets' cards.
  // Rounded as the Files page's native card.
  card: {
    borderRadius: 26,
    borderCurve: "continuous",
    backgroundColor: withAlpha(colors.content, 0.05),
    overflow: "hidden",
  },
  cardDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.stroke,
  },
  // A square slot, so either chevron sits centred on the header's middle.
  chevron: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  section: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 48,
    paddingHorizontal: INSET,
  },
  sectionHeading: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sectionTitle: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: 13,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  badge: {
    minWidth: 24,
    height: 20,
    paddingHorizontal: 7,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accent,
  },
  // At zero the count goes grey, as there is nothing in it to call out.
  badgeEmpty: {
    backgroundColor: colors.surfaceRaised,
  },
  badgeLabelEmpty: {
    color: colors.muted,
  },
  badgeLabel: {
    color: "#ffffff",
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  sectionAction: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionPressed: {
    opacity: 0.5,
  },
  check: {
    width: LEAD,
    height: LEAD,
    borderRadius: LEAD / 2,
    borderWidth: 1.5,
    borderColor: colors.faint,
    alignItems: "center",
    justifyContent: "center",
  },
  checkOn: {
    borderColor: colors.inverseSurface,
    backgroundColor: colors.inverseSurface,
  },
  checkPartly: {
    borderColor: colors.muted,
  },
  // The cards' margin from the screen edges; the Files card matches it.
  content: {
    paddingHorizontal: 10,
  },
  // Inset to the text column, as iOS lists inset their separators.
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: INSET + LEAD + LEAD_GAP,
    marginRight: INSET,
    marginVertical: 2,
    backgroundColor: colors.stroke,
  },
  readOnlyDivider: { marginLeft: INSET },
  empty: {
    paddingHorizontal: INSET,
    color: colors.muted,
    fontSize: 15,
  },
  // Square: the card's rounding clips its first and last rows.
  fileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: LEAD_GAP,
    paddingHorizontal: INSET,
    paddingVertical: 12,
  },
  fileText: {
    flex: 1,
    gap: 4,
  },
  cardLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  // The folder sits in the same slot as the file icon above it, so the
  // path starts under the name.
  dirRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  typeIcon: {
    width: TYPE_ICON,
    alignItems: "center",
  },
  fileRowPressed: {
    backgroundColor: withAlpha(colors.content, 0.05),
  },
  fileName: {
    flex: 1,
    color: colors.content,
    fontSize: 15,
    fontWeight: "600",
  },
  dir: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: 12,
  },
  count: {
    fontSize: 13,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  status: {
    width: 16,
    textAlign: "right",
    fontFamily: CODE_FONT,
    fontSize: 12,
    fontWeight: "600",
  },
}));
