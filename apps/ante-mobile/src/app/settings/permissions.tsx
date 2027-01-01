import { Text, View } from "react-native";

import { SettingsPage } from "@/features/settings/SettingsUI";
import { useCapabilities } from "@/features/workspace/useCapabilities";
import { LATER, PHONE_CAN, PHONE_NEVER } from "@/features/workspace/phonePowers";
import { themedStyles } from "@/ui/theme";

// What this phone may do. Read-only: the desktop decides, and the phone only
// hides what it may not do.
export default function PermissionsScreen() {
  const styles = useStyles();
  const capabilities = useCapabilities();
  return (
    <SettingsPage>
      <Text style={styles.heading}>This phone can</Text>
      <List items={PHONE_CAN} />
      <Text style={styles.heading}>This phone never can</Text>
      <List items={PHONE_NEVER} />
      <Text style={styles.heading}>Your desktop also offers</Text>
      {capabilities.length ? (
        <List items={capabilities.map((name) => LATER[name] ?? name)} />
      ) : (
        <Text style={styles.note}>Nothing more yet. Update Ante Desktop to get more.</Text>
      )}
      <Text style={styles.note}>
        These are set by your desktop. Change them there, not here.
      </Text>
    </SettingsPage>
  );
}

function List({ items }: { items: readonly string[] }) {
  const styles = useStyles();
  return (
    <View style={styles.list}>
      {items.map((item) => (
        <Text key={item} style={styles.item}>
          {item}
        </Text>
      ))}
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  heading: {
    color: colors.muted,
    fontSize: 15,
    marginTop: 20,
    marginBottom: 8,
    marginLeft: 4,
  },
  list: { gap: 10, marginHorizontal: 4 },
  item: { color: colors.content, fontSize: 16, lineHeight: 22 },
  note: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 12,
    marginHorizontal: 4,
  },
}));
