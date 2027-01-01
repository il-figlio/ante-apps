import { router, useGlobalSearchParams } from "expo-router";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AnteMascot } from "@/features/mascots/AnteMascot";
import { ProjectMascot } from "@/features/mascots/ProjectMascot";
import { openChief } from "@/features/operator/OperatorEntry";
import { useOperator } from "@/features/operator/OperatorProvider";
import { Icon } from "@/ui/Icon";
import { themedStyles, useColors } from "@/ui/theme";

import { useDuoWorkspace } from "./DuoWorkspaceContext";
import { projectForRoute } from "./routing";
import { useWorkspace } from "./WorkspaceProvider";

/**
 * Compact Ante Desktop-inspired vertical icon rail shown when the user collapses
 * the sidebar or opens the right inspector on an unfolded iPhone Duo.
 */
export function WorkspaceRail() {
  const styles = useStyles();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { projects, antes, supports } = useWorkspace();
  const operator = useOperator();
  const duo = useDuoWorkspace();
  const params = useGlobalSearchParams<{ projectId?: string; anteId?: string }>();
  const selectedProject = projectForRoute(projects, params.projectId);

  return (
    <View
      testID="workspace-rail"
      style={[
        styles.rail,
        {
          paddingTop: insets.top + 8,
          paddingBottom: Math.max(insets.bottom, 12),
          paddingLeft: insets.left,
        },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Expand sidebar"
        onPress={() => {
          duo.setSidebarMode("expanded");
          if (duo.tier === "duo-split" && duo.inspectorTab) duo.closeInspector();
        }}
        style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
      >
        <Icon name="sidebar" size={20} color={colors.content} />
      </Pressable>

      <View style={styles.divider} />

      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {operator.availability.chief && operator.chief ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Ante Orchestrator"
            onPress={() => operator.chief && openChief(operator.chief)}
            style={({ pressed }) => [styles.item, pressed && styles.pressed]}
          >
            <AnteMascot
              ante={{
                id: operator.chief.id,
                color: colors.accent,
                identity: operator.chief.identity,
              }}
              size={24}
            />
          </Pressable>
        ) : null}

        {operator.availability.attention ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              operator.unacked
                ? `Attention inspector, ${operator.unacked} unacknowledged`
                : "Attention inspector"
            }
            accessibilityState={{ selected: duo.inspectorTab === "attention" }}
            onPress={() => duo.toggleInspector("attention")}
            style={({ pressed }) => [
              styles.item,
              duo.inspectorTab === "attention" && styles.selected,
              pressed && styles.pressed,
            ]}
          >
            <Icon
              name="notifications"
              size={20}
              color={duo.inspectorTab === "attention" ? colors.accent : colors.muted}
            />
            {operator.unacked > 0 ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>
                  {operator.unacked > 9 ? "9+" : operator.unacked}
                </Text>
              </View>
            ) : null}
          </Pressable>
        ) : null}

        {operator.availability.approvals ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Approvals inspector"
            accessibilityState={{ selected: duo.inspectorTab === "approvals" }}
            onPress={() => duo.toggleInspector("approvals")}
            style={({ pressed }) => [
              styles.item,
              duo.inspectorTab === "approvals" && styles.selected,
              pressed && styles.pressed,
            ]}
          >
            <Icon
              name="lock"
              size={20}
              color={duo.inspectorTab === "approvals" ? colors.accent : colors.muted}
            />
          </Pressable>
        ) : null}

        {supports("project.changes") ? <Pressable
          accessibilityRole="button"
          accessibilityLabel="Changes inspector"
          accessibilityState={{ selected: duo.inspectorTab === "changes" }}
          onPress={() => duo.toggleInspector("changes")}
          style={({ pressed }) => [
            styles.item,
            duo.inspectorTab === "changes" && styles.selected,
            pressed && styles.pressed,
          ]}
        >
          <Icon
            name="branch"
            size={20}
            color={duo.inspectorTab === "changes" ? colors.accent : colors.muted}
          />
        </Pressable> : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Files inspector"
          accessibilityState={{ selected: duo.inspectorTab === "files" }}
          onPress={() => duo.toggleInspector("files")}
          style={({ pressed }) => [
            styles.item,
            duo.inspectorTab === "files" && styles.selected,
            pressed && styles.pressed,
          ]}
        >
          <Icon
            name="folder"
            size={20}
            color={duo.inspectorTab === "files" ? colors.accent : colors.muted}
          />
        </Pressable>

        {projects.length > 0 ? <View style={styles.divider} /> : null}

        {projects.map((project) => {
          const active = selectedProject?.id === project.id;
          return (
            <Pressable
              key={project.id}
              accessibilityRole="button"
              accessibilityLabel={`Open project ${project.name}`}
              accessibilityState={{ selected: active }}
              onPress={() =>
                router.navigate({
                  pathname: "/project/[projectId]",
                  params: { projectId: project.id },
                })
              }
              style={({ pressed }) => [
                styles.item,
                active && styles.selected,
                pressed && styles.pressed,
              ]}
            >
              <ProjectMascot
                project={project.path}
                name={project.mascot}
                color={project.color}
                size={24}
              />
              {project.busy ? (
                <View style={[styles.statusDot, { backgroundColor: colors.accent }]} />
              ) : null}
            </Pressable>
          );
        })}

        {antes.length > 0 ? <View style={styles.divider} /> : null}

        {antes.map((ante) => {
          const active = params.anteId === ante.id;
          return (
            <Pressable
              key={ante.id}
              accessibilityRole="button"
              accessibilityLabel={`Open Ante ${ante.name}`}
              accessibilityState={{ selected: active }}
              onPress={() =>
                router.navigate({ pathname: "/ante/[anteId]", params: { anteId: ante.id } })
              }
              style={({ pressed }) => [
                styles.item,
                active && styles.selected,
                pressed && styles.pressed,
              ]}
            >
              <AnteMascot ante={ante} status={ante.status} size={24} />
              {ante.status !== "idle" ? (
                <View
                  style={[
                    styles.statusDot,
                    {
                      backgroundColor:
                        ante.status === "needs-you" ? colors.caution : colors.accent,
                    },
                  ]}
                />
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Settings"
        onPress={() => router.push("/settings")}
        style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
      >
        <Icon name="settings" size={20} color={colors.muted} />
      </Pressable>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  rail: {
    flex: 1,
    alignItems: "center",
    backgroundColor: colors.drawer,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: colors.stroke,
  },
  scroll: {
    alignItems: "center",
    gap: 6,
    paddingVertical: 8,
  },
  iconButton: {
    width: 44,
    height: 44,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  item: {
    width: 44,
    height: 44,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  selected: {
    backgroundColor: colors.selection,
  },
  pressed: {
    backgroundColor: colors.fill,
  },
  divider: {
    width: 28,
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.stroke,
    marginVertical: 6,
  },
  statusDot: {
    position: "absolute",
    right: 6,
    bottom: 6,
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  badge: {
    position: "absolute",
    top: 4,
    right: 4,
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
}));
