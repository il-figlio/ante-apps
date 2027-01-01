import { Redirect, router } from "expo-router";
import { useConnection } from "@/features/connection/ConnectionProvider";
import { readLastPlace } from "@/features/workspace/lastPlace";
import { Pressable, Text, View } from "react-native";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { SessionScreen } from "@/features/sessions/SessionScreen";
import { useConnectionStyles } from "@/features/connection/ConnectScreen";
import { useAnteOnlyLayout } from "@/features/settings/anteOnly";
import { AnteHome } from "@/features/workspace/AnteHome";
export default function Index() {
  const [anteOnly] = useAnteOnlyLayout();
  // Antes only: the list of them, each chat pushed over it.
  if (anteOnly)
    return <AnteHome />;
  return <WorkspaceIndex />;
}

function WorkspaceIndex() {
  const styles = useConnectionStyles();
  const { projects, antes } = useWorkspace();
  // Back where the user last was, while it is still on the phone.
  const last = readLastPlace(useConnection().pairing?.desktop.fingerprint);
  if (last?.kind === "project" && projects.some((project) => project.id === last.id))
    return (
      <Redirect href={{ pathname: "/project/[projectId]", params: { projectId: last.id } }} />
    );
  if (last?.kind === "ante" && antes.some((ante) => ante.id === last.id))
    return <Redirect href={{ pathname: "/ante/[anteId]", params: { anteId: last.id } }} />;
  if (projects[0])
    return (
      <Redirect
        href={{
          pathname: "/project/[projectId]",
          params: { projectId: projects[0].id },
        }}
      />
    );
  if (antes[0])
    return (
      <Redirect
        href={{ pathname: "/ante/[anteId]", params: { anteId: antes[0].id } }}
      />
    );
  return (
    <SessionScreen title="Workspace">
      <View style={[styles.screen, { justifyContent: "center", gap: 24 }]}>
        <Text style={styles.title}>Make yourself at home.</Text>
        <Text style={styles.subtitle}>
          Choose the projects and Antes you want on your phone.
        </Text>
        <Pressable
          accessibilityRole="button"
          style={styles.primary}
          onPress={() => router.push("/settings/workspace")}
        >
          <Text style={styles.primaryLabel}>Choose workspace</Text>
        </Pressable>
      </View>
    </SessionScreen>
  );
}
