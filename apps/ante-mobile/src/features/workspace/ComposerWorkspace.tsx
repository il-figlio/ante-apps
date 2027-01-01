import { Text, View } from "react-native";

import { Icon } from "@/ui/Icon";
import { themedStyles, useColors } from "@/ui/theme";

import type { Workspace } from "./WorkspaceMenu";

/** A new draft's working copy, as picked in the header. */
export function ComposerWorkspace({ value }: { value: Workspace }) {
  const styles = useStyles();
  const colors = useColors();
  const current = value.mode === "current";
  return (
    <View style={styles.line}>
      <Icon name={current ? "folder" : "branch"} size={14} color={colors.muted} />
      <Text style={styles.label} numberOfLines={1} ellipsizeMode="middle">
        {value.mode === "existing" ? value.worktree.name : current ? "Current checkout" : "New worktree"}
      </Text>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  line: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  label: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 13,
    fontWeight: "500",
  },
}));
