import { router, useGlobalSearchParams } from "expo-router";
import { useMemo } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AnteMascot } from "@/features/mascots/AnteMascot";
import { ProjectMascot } from "@/features/mascots/ProjectMascot";
import { openChief } from "@/features/operator/OperatorEntry";
import { useOperator } from "@/features/operator/OperatorProvider";
import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { Icon } from "@/ui/Icon";
import { themedStyles, useColors } from "@/ui/theme";

import { useDuoWorkspace } from "./DuoWorkspaceContext";
import { busyWords } from "./executionStage";
import { relativeTime } from "./relativeTime";
import { projectForRoute } from "./routing";
import { useWorkspace } from "./WorkspaceProvider";

const RECENT_LIMIT = 20;
export type SessionFilter = "all" | "active" | "waiting";

/**
 * Ante Desktop-inspired workspace sidebar for unfolded iPhone Duo and wide displays.
 * Reuses the workspace catalog; opening or filtering never starts a second watch.
 */
export function WorkspaceSidebar({ filter, setFilter }: {
  filter: SessionFilter;
  setFilter: (filter: SessionFilter) => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { projects, sessions, antes, supports } = useWorkspace();
  const operator = useOperator();
  const duo = useDuoWorkspace();
  const params = useGlobalSearchParams<{ projectId?: string; sessionId?: string; anteId?: string }>();
  const selected = projectForRoute(projects, params.projectId);

  const visibleSessions = useMemo(
    () =>
      sessions
        .filter((session) => projects.some((project) => project.id === session.projectId))
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [sessions, projects],
  );

  const activeCount = visibleSessions.filter((session) => session.busy).length;
  const waitingCount = visibleSessions.filter((session) => session.waiting).length;

  const recent = useMemo(() => {
    const narrowed =
      filter === "active"
        ? visibleSessions.filter((session) => session.busy)
        : filter === "waiting"
          ? visibleSessions.filter((session) => session.waiting)
          : visibleSessions;
    return narrowed.slice(0, RECENT_LIMIT);
  }, [visibleSessions, filter]);

  const showOperatorStrip =
    operator.availability.chief ||
    operator.availability.attention ||
    operator.availability.approvals;

  return (
    <View
      testID="workspace-sidebar"
      style={[styles.sidebar, { paddingTop: insets.top, paddingLeft: insets.left }]}
    >
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.heading}>Projects</Text>
        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Files inspector"
            accessibilityState={{ selected: duo.inspectorTab === "files" }}
            onPress={() => duo.toggleInspector("files")}
            style={({ pressed }) => [
              styles.button,
              duo.inspectorTab === "files" && styles.selected,
              pressed && styles.pressed,
            ]}
          >
            <Icon
              name="folder"
              size={18}
              color={duo.inspectorTab === "files" ? colors.accent : colors.muted}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Toggle inspector"
            accessibilityState={{ selected: duo.inspectorTab !== null }}
            onPress={() => duo.toggleInspector(duo.inspectorTab ?? (supports("project.changes") ? "changes" : "files"))}
            style={({ pressed }) => [
              styles.button,
              duo.inspectorTab !== null && styles.selected,
              pressed && styles.pressed,
            ]}
          >
            <Icon
              name="layers"
              size={18}
              color={duo.inspectorTab !== null ? colors.accent : colors.muted}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Collapse sidebar"
            onPress={() => duo.setSidebarMode("rail")}
            style={({ pressed }) => [styles.button, pressed && styles.pressed]}
          >
            <Icon name="sidebar" size={18} color={colors.muted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Settings"
            onPress={() => router.push("/settings")}
            style={({ pressed }) => [styles.button, pressed && styles.pressed]}
          >
            <Icon name="settings" size={18} color={colors.muted} />
          </Pressable>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[styles.list, { paddingBottom: insets.bottom + 16 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {showOperatorStrip ? (
          <View style={styles.operatorStrip}>
            {operator.availability.chief && operator.chief ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Ante Orchestrator"
                onPress={() => operator.chief && openChief(operator.chief)}
                style={({ pressed }) => [styles.operatorPill, pressed && styles.pressed]}
              >
                <AnteMascot
                  ante={{
                    id: operator.chief.id,
                    color: colors.accent,
                    identity: operator.chief.identity,
                  }}
                  size={16}
                />
                <Text numberOfLines={1} style={styles.operatorLabel}>Orchestrator</Text>
              </Pressable>
            ) : null}
            {operator.availability.attention ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  operator.unacked
                    ? `Attention, ${operator.unacked} unacknowledged`
                    : "Attention"
                }
                accessibilityState={{ selected: duo.inspectorTab === "attention" }}
                onPress={() => duo.toggleInspector("attention")}
                style={({ pressed }) => [
                  styles.operatorPill,
                  duo.inspectorTab === "attention" && styles.selected,
                  pressed && styles.pressed,
                ]}
              >
                <Icon name="notifications" size={15} color={colors.content} />
                <Text numberOfLines={1} style={styles.operatorLabel}>Attention</Text>
                {operator.unacked > 0 ? (
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>
                      {operator.unacked > 99 ? "99+" : operator.unacked}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            ) : null}
            {operator.availability.approvals ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Approvals"
                accessibilityState={{ selected: duo.inspectorTab === "approvals" }}
                onPress={() => duo.toggleInspector("approvals")}
                style={({ pressed }) => [
                  styles.operatorPill,
                  duo.inspectorTab === "approvals" && styles.selected,
                  pressed && styles.pressed,
                ]}
              >
                <Icon name="lock" size={15} color={colors.content} />
                <Text numberOfLines={1} style={styles.operatorLabel}>Approvals</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {projects.map((project) => (
          <Pressable
            key={project.id}
            accessibilityRole="button"
            accessibilityLabel={`Open project ${project.name}`}
            accessibilityState={{ selected: selected?.id === project.id }}
            onPress={() => router.navigate({
              pathname: "/project/[projectId]",
              params: { projectId: project.id },
            })}
            style={({ pressed }) => [styles.row, selected?.id === project.id && styles.selected, pressed && styles.pressed]}
          >
            <ProjectMascot project={project.path} name={project.mascot} color={project.color} size={22} />
            <View style={styles.projectInfo}>
              <Text numberOfLines={1} style={styles.title}>{project.name}</Text>
              {project.branch ? (
                <Text numberOfLines={1} style={styles.meta}>{project.branch}</Text>
              ) : null}
            </View>
            {project.busy ? (
              <View style={[styles.dot, { backgroundColor: colors.accent }]} />
            ) : null}
            <Icon name="compose" size={16} color={colors.muted} />
          </Pressable>
        ))}
        {!projects.length ? <Text style={styles.empty}>No projects selected.</Text> : null}

        {antes.length ? <Text accessibilityRole="header" style={styles.section}>Antes</Text> : null}
        {antes.map((ante) => (
          <Pressable
            key={ante.id}
            accessibilityRole="button"
            accessibilityLabel={`Open Ante ${ante.name}`}
            accessibilityState={{ selected: params.anteId === ante.id }}
            onPress={() => router.navigate({ pathname: "/ante/[anteId]", params: { anteId: ante.id } })}
            style={({ pressed }) => [styles.row, params.anteId === ante.id && styles.selected, pressed && styles.pressed]}
          >
            <AnteMascot ante={ante} status={ante.status} size={22} />
            <Text numberOfLines={1} style={styles.title}>{ante.name}</Text>
            {ante.status && ante.status !== "idle" ? (
              <View
                style={[
                  styles.dot,
                  { backgroundColor: ante.status === "needs-you" ? colors.caution : colors.accent },
                ]}
              />
            ) : null}
          </Pressable>
        ))}

        <View style={styles.sessionsHeader}>
          <Text accessibilityRole="header" style={styles.sectionInline}>Recent sessions</Text>
        </View>
        {visibleSessions.length > 0 ? (
          <View style={styles.filters}>
            <FilterChip
              label="All"
              selected={filter === "all"}
              onPress={() => setFilter("all")}
            />
            <FilterChip
              label={activeCount > 0 ? `Active ${activeCount}` : "Active"}
              selected={filter === "active"}
              onPress={() => setFilter("active")}
            />
            <FilterChip
              label={waitingCount > 0 ? `Needs you ${waitingCount}` : "Needs you"}
              selected={filter === "waiting"}
              onPress={() => setFilter("waiting")}
            />
          </View>
        ) : null}

        {recent.map((session) => (
          <Pressable
            key={session.id}
            accessibilityRole="button"
            accessibilityLabel={`Open session ${session.title || "Untitled session"}`}
            accessibilityState={{ selected: params.sessionId === session.id }}
            onPress={() => {
              if (params.sessionId === session.id) return;
              router.navigate({
                pathname: "/project/[projectId]/session/[sessionId]",
                params: { projectId: session.projectId, sessionId: session.id },
              });
            }}
            style={({ pressed }) => [styles.row, params.sessionId === session.id && styles.selected, pressed && styles.pressed]}
          >
            <ProviderLogo harness={session.harness} size={18} color={colors.muted} />
            <View style={styles.session}>
              <Text numberOfLines={2} style={styles.sessionTitle}>{session.title || "Untitled session"}</Text>
              <Text numberOfLines={1} style={styles.meta}>
                {projects.find((project) => project.id === session.projectId)?.name}
                {" · "}{session.waiting ? "Needs attention" : session.busy ? busyWords(session.stage) : relativeTime(session.updatedAt)}
              </Text>
            </View>
            {session.busy || session.waiting ? (
              <View style={[styles.dot, { backgroundColor: session.waiting ? colors.caution : colors.accent }]} />
            ) : null}
          </Pressable>
        ))}
        {!recent.length ? (
          <Text style={styles.empty}>
            {filter === "all" ? "No recent sessions." : "No matching sessions."}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

function FilterChip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  const styles = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Filter sessions: ${label}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        selected && styles.chipSelected,
        pressed && styles.pressed,
      ]}
    >
      <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{label}</Text>
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  sidebar: { flex: 1, backgroundColor: colors.drawer, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.stroke },
  header: { flexDirection: "row", alignItems: "center", paddingLeft: 18, paddingRight: 6, paddingTop: 14, minHeight: 58 },
  headerActions: { flexDirection: "row", alignItems: "center" },
  heading: { flex: 1, color: colors.muted, fontSize: 12, fontWeight: "600" },
  button: { width: 40, height: 40, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  list: { paddingHorizontal: 10 },
  operatorStrip: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginHorizontal: 4, marginBottom: 10 },
  operatorPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 9,
    backgroundColor: colors.surface,
  },
  operatorLabel: { color: colors.content, fontSize: 12, fontWeight: "600" },
  badge: {
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accent,
  },
  badgeText: { color: colors.inverse, fontSize: 10, fontWeight: "700" },
  section: { color: colors.muted, fontSize: 12, fontWeight: "600", marginTop: 20, marginBottom: 8, marginHorizontal: 10 },
  sessionsHeader: { marginTop: 20, marginBottom: 8, marginHorizontal: 10 },
  sectionInline: { color: colors.muted, fontSize: 12, fontWeight: "600" },
  filters: { flexDirection: "row", gap: 6, marginHorizontal: 6, marginBottom: 8 },
  chip: {
    minHeight: 30,
    paddingHorizontal: 9,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.surface,
  },
  chipSelected: { backgroundColor: colors.selection },
  chipText: { color: colors.muted, fontSize: 11, fontWeight: "600" },
  chipTextSelected: { color: colors.content },
  row: { minHeight: 48, padding: 10, flexDirection: "row", alignItems: "center", gap: 10, borderRadius: 10, marginBottom: 2 },
  selected: { backgroundColor: colors.selection },
  pressed: { backgroundColor: colors.fill },
  projectInfo: { flex: 1, gap: 2 },
  title: { color: colors.content, fontSize: 15, fontWeight: "500" },
  session: { flex: 1, gap: 4 },
  sessionTitle: { color: colors.content, fontSize: 14, lineHeight: 19 },
  meta: { color: colors.muted, fontSize: 11 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  empty: { color: colors.muted, fontSize: 13, marginHorizontal: 10, marginVertical: 12 },
}));
