import { HeaderHeightContext } from "expo-router/react-navigation";
import { useState } from "react";
import { View } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";

import { ChangeList } from "@/features/changes/ChangeList";
import { DiffContent, DiffTitle, WrapButton } from "@/features/changes/DiffContent";
import { CodeHeaderTitle, HeaderButton } from "@/features/files/codeScreen";
import type { ChangedFile } from "@/features/workspace/types";
import { ContentPane } from "@/ui/ContentPane";
import { themedStyles } from "@/ui/theme";

const NO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

/** The preview owns navigation and the safe area. No routes or shared wrap preference. */
export function PracticeFiles({
  files,
  branch,
  file,
  onFile,
  onBack,
}: {
  files: ChangedFile[];
  branch: string;
  file: ChangedFile | null;
  onFile: (file: ChangedFile) => void;
  onBack: () => void;
}) {
  const styles = useStyles();
  const [wrap, setWrap] = useState(false);
  return (
    <View style={styles.sheet}>
      <View style={styles.header}>
        <View style={styles.action}>
          <HeaderButton icon="close" label="Close" onPress={onBack} />
        </View>
        <View style={styles.title}>
          {file ? <DiffTitle file={file} /> : <CodeHeaderTitle name="Changes">{branch}</CodeHeaderTitle>}
        </View>
        <View style={styles.action}>
          {file ? <WrapButton wrap={wrap} toggleWrap={() => setWrap(value => !value)} /> : null}
        </View>
      </View>
      {file ? (
        // CodeView normally scrolls under a transparent stack header. Here it
        // starts below the header and both columns are already in the safe area.
        <ContentPane>
          <HeaderHeightContext value={0}>
            <SafeAreaInsetsContext value={NO_INSETS}>
              <DiffContent file={file} wrap={wrap} />
            </SafeAreaInsetsContext>
          </HeaderHeightContext>
        </ContentPane>
      ) : (
        <ChangeList unstaged={files} onOpen={onFile} bottom={12} />
      )}
    </View>
  );
}

const useStyles = themedStyles(colors => ({
  sheet: { flex: 1, backgroundColor: colors.sheet },
  header: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 52,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  action: { width: 44, alignItems: "center", justifyContent: "center" },
  title: { flex: 1, minWidth: 0, alignItems: "center" },
}));
