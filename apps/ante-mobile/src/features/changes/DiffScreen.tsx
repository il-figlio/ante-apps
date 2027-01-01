import { router, Stack } from "expo-router";
import { ScrollView, Text } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import {
  HeaderBlur,
  HeaderButton,
  useWrapPreference,
} from "@/features/files/codeScreen";
import type { ChangedFile } from "@/features/workspace/types";
import { themedStyles, useColors } from "@/ui/theme";

import { DiffContent, DiffTitle, WrapButton } from "./DiffContent";

/**
 * One file's unified diff, styled after the desktop UnifiedDiffView, in the
 * desktop's syntax colours when it could highlight the file: a native modal
 * whose transparent header the diff scrolls under. As in the file screen, the
 * line numbers and signs stay put while the code pans sideways, or long lines
 * wrap. It shows the diff as it was when opened.
 */
export function DiffScreen({ file }: { file: ChangedFile | undefined }) {
  const colors = useColors();
  const styles = useStyles();
  const [wrap, toggleWrap] = useWrapPreference();

  return (
    // A modal is its own native view hierarchy, so its gestures need their own root.
    <GestureHandlerRootView style={styles.root}>
      <Stack.Screen
        options={{
          headerTitle: () => <DiffTitle file={file} />,
          headerLeft: () => (
            <HeaderButton icon="close" label="Close" onPress={() => router.back()} />
          ),
          headerRight: () => <WrapButton wrap={wrap} toggleWrap={toggleWrap} />,
        }}
      />
      {file ? (
        <DiffContent file={file} wrap={wrap} />
      ) : (
        // Opened again after the app restarted, say, with the diff gone.
        <ScrollView style={styles.root} contentInsetAdjustmentBehavior="automatic">
          <Text style={styles.note}>This diff is no longer available. Open it again from Changes.</Text>
        </ScrollView>
      )}
      <HeaderBlur color={colors.sheet} />
    </GestureHandlerRootView>
  );
}

const useStyles = themedStyles((colors) => ({
  root: {
    flex: 1,
  },
  note: {
    paddingHorizontal: 20,
    paddingTop: 12,
    color: colors.muted,
    fontSize: 15,
  },
}));
