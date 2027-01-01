import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";

import { Markdown } from "@/features/sessions/Markdown";
import { SettingsPage } from "@/features/settings/SettingsUI";
import { themedStyles } from "@/ui/theme";

import {
  releaseFor,
  type Changelog,
  type ChangelogRelease,
} from "./whatsNew";

type Tab = "phone" | "desktop";
const TABS: { id: Tab; label: string }[] = [
  { id: "phone", label: "Ante" },
  { id: "desktop", label: "Your desktop" },
];

/** "7 Nov 2026" from "2026-11-07"; anything else as it is. */
export function formatReleaseDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = m ? names[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : iso;
}

/**
 * Settings > What's new: two tabs, this app's changelog with the running version highlighted, and what the
 * paired desktop runs (its version, from the catalog, with that release's notes when this app bundles them).
 */
export function WhatsNewView({
  running,
  phone,
  desktop,
  desktopVersion,
  onViewed,
}: {
  running: string | null;
  phone: Changelog;
  desktop: Changelog;
  desktopVersion: string | null;
  /** Called once when the page shows, to record the running version as seen. */
  onViewed?: () => void;
}) {
  const styles = useStyles();
  const [tab, setTab] = useState<Tab>("phone");
  useEffect(() => onViewed?.(), [onViewed]);
  return (
    <SettingsPage>
      <View accessibilityRole="tablist" style={styles.tabs}>
        {TABS.map((t) => (
          <Pressable
            key={t.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === t.id }}
            onPress={() => setTab(t.id)}
            style={[styles.tab, tab === t.id && styles.tabOn]}
          >
            <Text style={[styles.tabText, tab === t.id && styles.tabTextOn]}>{t.label}</Text>
          </Pressable>
        ))}
      </View>
      {tab === "phone" ? (
        <PhoneNotes changelog={phone} running={running} />
      ) : (
        <DesktopNotes changelog={desktop} version={desktopVersion} />
      )}
    </SettingsPage>
  );
}

export function PhoneNotes({ changelog, running }: { changelog: Changelog; running: string | null }) {
  const styles = useStyles();
  const releases = changelog.releases.filter((r) => !r.upstream);
  if (releases.length === 0) return <Text style={styles.note}>This build has no changelog.</Text>;
  return (
    <View>
      <Text style={styles.note}>{running ? `You are running Ante ${running}.` : "Ante release notes."}</Text>
      {releases.map((release) => (
        <Release key={release.version} release={release} running={release.version === running} />
      ))}
    </View>
  );
}

export function DesktopNotes({ changelog, version }: { changelog: Changelog; version: string | null }) {
  const styles = useStyles();
  if (!version) {
    return (
      <Text style={styles.note}>
        Your desktop has not shared its version. Update Ante Desktop, then reconnect, to see what it runs here.
      </Text>
    );
  }
  const release = releaseFor(changelog, version);
  return (
    <View>
      <Text style={styles.note}>{`Your desktop runs Ante Desktop ${version}.`}</Text>
      {release ? (
        <Release release={release} running />
      ) : (
        <Text style={styles.note}>{`This app does not include release notes for Ante Desktop ${version}.`}</Text>
      )}
    </View>
  );
}

function Release({ release, running }: { release: ChangelogRelease; running: boolean }) {
  const styles = useStyles();
  const date = release.date ? formatReleaseDate(release.date) : release.unreleased ? "Unreleased" : null;
  return (
    <View
      accessibilityLabel={`Version ${release.version}`}
      style={[styles.card, running && styles.cardRunning]}
    >
      <View style={styles.cardHead}>
        <Text style={styles.version}>{release.version}</Text>
        {date ? <Text style={styles.date}>{date}</Text> : null}
        {running ? <Text style={styles.running}>RUNNING</Text> : null}
      </View>
      {release.intro ? <Markdown text={release.intro} /> : null}
      {release.sections.map((section) => (
        <View key={section.title} style={styles.section}>
          <Text style={styles.sectionTitle}>{section.title}</Text>
          {section.items.map((item, i) => (
            <View key={i} style={styles.item}>
              <Text style={styles.bullet}>•</Text>
              <View style={styles.itemBody}>
                <Markdown text={item} />
              </View>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  tabs: {
    flexDirection: "row",
    alignSelf: "flex-start",
    padding: 3,
    borderRadius: 999,
    backgroundColor: colors.surface,
    marginBottom: 12,
  },
  tab: { paddingHorizontal: 16, paddingVertical: 7, borderRadius: 999 },
  tabOn: { backgroundColor: colors.accent },
  tabText: { color: colors.muted, fontSize: 14, fontWeight: "600" },
  tabTextOn: { color: colors.sheet },
  note: { color: colors.muted, fontSize: 14, lineHeight: 20, marginVertical: 8, marginHorizontal: 4 },
  card: { backgroundColor: colors.surface, borderRadius: 18, padding: 16, marginTop: 12, borderWidth: 1, borderColor: "transparent" },
  cardRunning: { borderColor: colors.accent },
  cardHead: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 },
  version: { color: colors.content, fontSize: 17, fontWeight: "700" },
  date: { color: colors.muted, fontSize: 13 },
  running: { color: colors.accent, fontSize: 11, fontWeight: "700", letterSpacing: 1 },
  section: { marginTop: 12 },
  sectionTitle: { color: colors.muted, fontSize: 13, fontWeight: "600", marginBottom: 6 },
  item: { flexDirection: "row", gap: 8, marginBottom: 6 },
  bullet: { color: colors.muted, fontSize: 15, lineHeight: 22 },
  itemBody: { flex: 1 },
}));
