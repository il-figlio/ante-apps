import { useEffect, useState } from "react";
import { FlatList, Text } from "react-native";

import { chunkNotices, readShippedNotices } from "@/features/about/about";
import { themedStyles } from "@/ui/theme";

// Settings > Open-source licences: the notices the build ships in `notices/NOTICES.txt`.
export default function LicencesScreen() {
  const styles = useStyles();
  const [chunks, setChunks] = useState<string[] | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void readShippedNotices().then((text) => live && setChunks(text ? chunkNotices(text) : null));
    return () => {
      live = false;
    };
  }, []);
  if (chunks === undefined) return <Text style={styles.note}>Loading…</Text>;
  if (chunks === null) return <Text style={styles.note}>This build does not include the licence notices.</Text>;
  return (
    <FlatList
      data={chunks}
      keyExtractor={(_, index) => String(index)}
      renderItem={({ item }) => <Text style={styles.text}>{item}</Text>}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.list}
      initialNumToRender={4}
      windowSize={5}
    />
  );
}

const useStyles = themedStyles((colors) => ({
  list: { padding: 20, gap: 12 },
  text: { color: colors.muted, fontSize: 13, lineHeight: 18 },
  note: { color: colors.muted, fontSize: 14, padding: 24 },
}));
