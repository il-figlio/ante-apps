import { useEffect, useMemo, useState } from "react";
import { Keyboard, PanResponder, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

import { FileSearchBar, SEARCH_BAR } from "@/features/files/FileSearchBar";
import { EmptySessionContent } from "@/features/sessions/EmptySession";
import { SessionCard } from "@/features/sessions/SessionCard";
import { ProjectPages, ProjectSwitch } from "@/features/workspace/ProjectPages";
import type { ProjectView } from "@/features/workspace/projectHeader";
import type { Project } from "@/features/workspace/types";
import { useContentWidth } from "@/ui/ContentPane";
import { Icon } from "@/ui/Icon";
import { themedStyles, useColors } from "@/ui/theme";

import { order, practiceProject, sessions, type ThreadId } from "./practice";
import { PracticeComposer } from "./PracticeComposer";
import { practiceSummary, topicFor } from "./practiceModel";

const project: Project = {
  id: "relay", name: practiceProject, path: "relay", branch: "main", color: "#EA5518",
  machine: "Offline demo", additions: 0, deletions: 0,
};

type Props = {
  view: ProjectView;
  setView: (view: ProjectView) => void;
  selected: ThreadId | null;
  open: (id: ThreadId) => void;
  prompt: string;
  setPrompt: (value: string) => void;
  search: string;
  setSearch: (value: string) => void;
  compact: boolean;
};

// This screen precedes the paired navigator. Keep the pager entirely local.
export function PracticeProject({
  view, setView, selected, open, prompt, setPrompt, search, setSearch, compact,
}: Props) {
  const s = useStyles();
  const c = useColors();
  const width = useContentWidth();
  const [now] = useState(Date.now);
  const [unmatched, setUnmatched] = useState(false);
  const inList = view === "sessions";
  const page = inList ? 1 : 0;
  const progress = useSharedValue(page);
  useEffect(() => {
    progress.set(withTiming(page, { duration: 220 }));
  }, [progress, page]);
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: -progress.get() * width }] }));
  const pages = { view, setView, progress, slide };
  const swipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, { dx, dy }) =>
      Math.abs(dx) > 24 && Math.abs(dx) > 2 * Math.abs(dy) && (inList ? dx > 0 : dx < 0),
    onPanResponderRelease: (_, { dx, dy }) => {
      if (Math.abs(dx) < 48 || Math.abs(dx) <= 2 * Math.abs(dy)) return;
      setView(dx > 0 ? "chat" : "sessions");
    },
  }), [inList, setView]);
  const query = search.trim().toLowerCase();
  const matches = order.filter(id => {
    const item = sessions[id];
    return [item.title, item.branch, item.ticket].some(value => value.toLowerCase().includes(query));
  });
  function submit() {
    const found = topicFor(prompt);
    if (found) {
      setUnmatched(false);
      setPrompt("");
      open(found);
    } else {
      Keyboard.dismiss();
      setUnmatched(true);
    }
  }

  const list = (
    <View style={s.fill} accessibilityElementsHidden={!inList}
      importantForAccessibility={inList ? "auto" : "no-hide-descendants"}>
      <ScrollView style={s.fill} contentContainerStyle={s.list} keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets>
        {matches.map((id, index) => (
          <View key={id}>
            {index > 0 && <View style={s.divider} />}
            <SessionCard detailed session={practiceSummary(id, now)} active={selected === id} onPress={() => open(id)} />
          </View>
        ))}
        {!matches.length && <Text style={s.muted}>No matching sessions.</Text>}
      </ScrollView>
      <FileSearchBar value={search} onChange={setSearch} placeholder="Search sessions" />
    </View>
  );

  const chat = (
    <View style={s.fill} accessibilityElementsHidden={inList}
      importantForAccessibility={inList ? "no-hide-descendants" : "auto"}>
      {!compact && <EmptySessionContent project={project} kept={!!prompt.trim()} />}
      {unmatched && <Text accessibilityRole="alert" style={s.hint}>
        Choose one of the three examples or use #418, #427 or #431.
      </Text>}
      {!compact && (
        <View style={s.examples}>
          {order.map(id => (
            <Pressable key={id} accessibilityRole="button" accessibilityLabel={`Open ${sessions[id].ticket}`}
              onPress={() => open(id)} style={({ pressed }) => [s.example, pressed && s.pressed]}>
              <Text style={s.topic}>{sessions[id].ticket} · {{ retry: "Retries", views: "Links", search: "Search" }[id]}</Text>
            </Pressable>
          ))}
        </View>
      )}
      <PracticeComposer branch={project.branch} value={prompt}
        onChange={value => { setPrompt(value); setUnmatched(false); }} onSubmit={submit} />
    </View>
  );
  return (
    <View testID="example-project" style={s.fill} {...swipe.panHandlers}>
      <View style={s.switch}><ProjectSwitch pages={pages} /></View>
      {!compact && <View style={s.context}>
        <Icon name="folder" size={14} color={c.muted} />
        <Text numberOfLines={1} style={s.name}>{project.name} · {project.branch}</Text>
      </View>}
      <ProjectPages pages={pages} chat={chat} sessions={list} />
    </View>
  );
}

const useStyles = themedStyles(c => ({
  fill: { flex: 1, minHeight: 0 },
  switch: { alignItems: "center", paddingVertical: 3 },
  context: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingBottom: 8 },
  name: { fontWeight: "500", fontSize: 13, color: c.content, flexShrink: 1 },
  list: { paddingHorizontal: 10, paddingBottom: SEARCH_BAR + 20 },
  divider: { height: StyleSheet.hairlineWidth, marginHorizontal: 14, backgroundColor: c.stroke },
  muted: { paddingHorizontal: 14, paddingTop: 10, color: c.muted, fontSize: 15 },
  examples: { flexDirection: "row", flexWrap: "wrap", paddingHorizontal: 10, justifyContent: "center", marginBottom: 6 },
  example: { minHeight: 44, paddingHorizontal: 8, justifyContent: "center", alignItems: "center" },
  topic: { color: c.accent, fontSize: 14, fontWeight: "500" },
  pressed: { opacity: 0.6 },
  hint: { color: c.content, marginHorizontal: 18, fontSize: 14, lineHeight: 19, paddingBottom: 6 },
}));
