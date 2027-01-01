import { useGlobalSearchParams } from "expo-router";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ChangesView } from "@/features/changes/ChangesView";
import { useProjectChanges } from "@/features/connection/useProjectChanges";
import { FilesView } from "@/features/files/FilesView";
import { ApprovalsScreen, AttentionScreen } from "@/features/operator/OperatorScreens";
import { useOperator } from "@/features/operator/OperatorProvider";
import { SheetLayout } from "@/features/sessions/SessionScreen";
import { Icon } from "@/ui/Icon";
import { themedStyles, useColors } from "@/ui/theme";

import type { InspectorTab, InspectorTarget } from "./duoLayout";
import { useDuoWorkspace } from "./DuoWorkspaceContext";
import { projectForRoute } from "./routing";
import type { Project } from "./types";
import { useWorkspace } from "./WorkspaceProvider";

const TABS: { id: InspectorTab; label: string }[] = [
  { id: "changes", label: "Changes" },
  { id: "files", label: "Files" },
  { id: "approvals", label: "Approvals" },
  { id: "attention", label: "Attention" },
];

/**
 * Ante Desktop-inspired right-hand Inspector Pane for unfolded iPhone Duo and wide
 * screens: inspect working-copy Changes, browse/search Files, decide Approvals, or
 * triage Attention side-by-side without covering the live conversation.
 */
export function WorkspaceInspector({
  tab,
  target,
}: {
  tab: InspectorTab;
  target: InspectorTarget | null;
}) {
  const styles = useStyles();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const duo = useDuoWorkspace();
  const operator = useOperator();
  const { projects, sessions, supports } = useWorkspace();
  const canReadChanges = supports("project.changes");
  const params = useGlobalSearchParams<{
    projectId?: string;
    sessionId?: string;
    worktreePath?: string;
  }>();
  const activeProject = projectForRoute(projects, target?.projectId ?? params.projectId);
  const session = params.sessionId && activeProject
    ? sessions.find((item) => item.projectId === activeProject.id && item.id === params.sessionId)
    : undefined;
  const worktreePath = target?.worktreePath || params.worktreePath || session?.worktreePath;
  const branch = (worktreePath === session?.worktreePath && session?.branch) ||
    (worktreePath ? worktreePath.split("/").pop() || worktreePath : activeProject?.branch);
  // Reset search, selection and pending panel state, not the conversation.
  const panelKey = JSON.stringify([activeProject?.id, worktreePath]);

  return (
    <View
      testID="workspace-inspector"
      style={[
        styles.container,
        {
          paddingTop: insets.top,
          paddingRight: insets.right,
        },
      ]}
    >
      <View style={styles.header}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tabs}
          keyboardShouldPersistTaps="handled"
        >
          {TABS.filter((item) => item.id !== "changes" || canReadChanges).map((item) => {
            const selected = tab === item.id;
            const badge = item.id === "attention" ? operator.unacked : 0;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityLabel={item.label}
                accessibilityState={{ selected }}
                onPress={() => duo.openInspector(item.id, target ?? undefined)}
                style={({ pressed }) => [
                  styles.tab,
                  selected && styles.tabSelected,
                  pressed && styles.pressed,
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.tabLabel, selected && styles.tabLabelSelected]}
                >
                  {item.label}
                </Text>
                {badge > 0 ? (
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>{badge > 99 ? "99+" : badge}</Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
        <View style={styles.headerActions}>
          {duo.canResizeInspector ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Resize inspector (${duo.inspectorSize})`}
              onPress={duo.cycleInspectorSize}
              style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
            >
              <Icon name="chevronUpDown" size={16} color={colors.muted} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close inspector"
            onPress={duo.closeInspector}
            style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
          >
            <Icon name="close" size={18} color={colors.muted} />
          </Pressable>
        </View>
      </View>

      <View style={styles.body}>
        {tab === "changes" ? (
          !canReadChanges ? (
            <InspectorEmptyProject title="Changes unavailable" body="This host doesn’t share its changes with this phone." />
          ) : activeProject ? (
            <InspectorChanges
              key={panelKey}
              project={activeProject}
              branch={branch}
              worktreePath={worktreePath}
              harness={target?.harness ?? session?.harness}
            />
          ) : (
            <InspectorEmptyProject
              body="Select a project on the left to inspect its uncommitted changes alongside your chat."
            />
          )
        ) : null}
        {tab === "files" ? (
          activeProject ? (
            <InspectorFiles
              key={panelKey}
              project={activeProject}
              branch={branch}
              worktreePath={worktreePath}
            />
          ) : (
            <InspectorEmptyProject
              body="Select a project on the left to browse and search its files alongside your chat."
            />
          )
        ) : null}
        {tab === "approvals" ? <ApprovalsScreen /> : null}
        {tab === "attention" ? <AttentionScreen /> : null}
      </View>
    </View>
  );
}

function InspectorEmptyProject({ title = "No active project", body }: { title?: string; body: string }) {
  const styles = useStyles();
  return (
    <ScrollView
      contentContainerStyle={styles.emptyWrap}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyBody}>{body}</Text>
    </ScrollView>
  );
}

function InspectorChanges({
  project,
  branch,
  worktreePath,
  harness,
}: {
  project: Project;
  branch?: string;
  worktreePath?: string;
  harness?: string;
}) {
  const styles = useStyles();
  const colors = useColors();
  const changes = useProjectChanges(project.id, true, worktreePath);
  const files = changes.result?.files ?? [];
  const label = changes.result?.branch || branch;

  return (
    <View style={styles.paneRoot}>
      <View style={styles.subheader}>
        <Icon name="branch" size={14} color={colors.muted} />
        <Text numberOfLines={1} style={styles.subheaderMeta}>
          {project.name}{label ? ` · ${label}` : ""}
        </Text>
        <Text style={styles.subheaderCount}>
          {files.length} {files.length === 1 ? "file" : "files"}
        </Text>
      </View>
      <View style={styles.body}>
        <SheetLayout top={0}>
          <ChangesView
            projectId={project.id}
            worktreePath={worktreePath}
            active
            files={files}
            loading={!changes.result && !changes.error}
            error={changes.error}
            onChanged={changes.reload}
            harness={harness}
          />
        </SheetLayout>
      </View>
    </View>
  );
}

function InspectorFiles({
  project,
  branch,
  worktreePath,
}: {
  project: Project;
  branch?: string;
  worktreePath?: string;
}) {
  const styles = useStyles();
  const colors = useColors();

  return (
    <View style={styles.paneRoot}>
      <View style={styles.subheader}>
        <Icon name="folder" size={14} color={colors.muted} />
        <Text numberOfLines={1} style={styles.subheaderMeta}>
          {project.name}{branch ? ` · ${branch}` : ""}
        </Text>
      </View>
      <View style={styles.body}>
        <SheetLayout top={0}>
          <FilesView
            projectId={project.id}
            worktreePath={worktreePath}
            active
          />
        </SheetLayout>
      </View>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  container: {
    flex: 1,
    backgroundColor: colors.drawer,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.stroke,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 10,
    paddingRight: 4,
    minHeight: 56,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.stroke,
    gap: 4,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
  },
  tabs: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingRight: 4,
  },
  tab: {
    minHeight: 36,
    paddingHorizontal: 10,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  tabSelected: {
    backgroundColor: colors.selection,
  },
  tabLabel: {
    color: colors.muted,
    fontSize: 13,
    fontWeight: "600",
  },
  tabLabelSelected: {
    color: colors.content,
  },
  pressed: {
    backgroundColor: colors.fill,
  },
  actionButton: {
    width: 40,
    height: 44,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accent,
  },
  badgeText: {
    color: colors.inverse,
    fontSize: 10,
    fontWeight: "700",
  },
  body: {
    flex: 1,
  },
  paneRoot: {
    flex: 1,
  },
  subheader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.stroke,
  },
  subheaderMeta: {
    flex: 1,
    color: colors.muted,
    fontSize: 12,
    fontWeight: "500",
  },
  subheaderCount: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
  },
  emptyWrap: {
    padding: 24,
    gap: 8,
  },
  emptyTitle: {
    color: colors.content,
    fontSize: 16,
    fontWeight: "600",
  },
  emptyBody: {
    color: colors.muted,
    fontSize: 14,
    lineHeight: 20,
  },
}));
