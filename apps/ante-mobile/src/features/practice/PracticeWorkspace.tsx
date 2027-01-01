import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BackHandler, Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView,
  StyleSheet, Text, useWindowDimensions, View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";

import { TranscriptTurn } from "@/features/sessions/TranscriptTurn";
import type { ProjectView } from "@/features/workspace/projectHeader";
import type { ChangedFile } from "@/features/workspace/types";
import { ContentPane } from "@/ui/ContentPane";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors } from "@/ui/theme";

import { initialPractice, order, practiceProject, sessions, type Thread, type ThreadId } from "./practice";
import { practiceFiles, practiceTurns } from "./practiceModel";
import { PracticeFiles } from "./PracticeFiles";
import { Action, Reproduction } from "./PracticePreview";
import { PracticeProject } from "./PracticeProject";

type Props = { onExit: () => void; onConnect: () => void };
type Leave = "exit" | "connect";
type Files = { file: ChangedFile | null };

// An in-memory project. No pairing, persistent drafts or host actions are mounted.
export function PracticeWorkspace({ onExit, onConnect }: Props) {
  const s = useStyles();
  const { top, right, bottom, left } = useSafeAreaInsets();
  const { width, height, fontScale } = useWindowDimensions();
  const [project, setProject] = useState(initialPractice);
  const [view, setPage] = useState<ProjectView>("sessions");
  const [selected, setSelected] = useState<ThreadId | null>(null);
  const [leaving, setLeaving] = useState<Leave | null>(null);
  const [sheet, setSheet] = useState<Files | null>(null);
  const [prompt, setPrompt] = useState("");
  const [search, setSearch] = useState("");
  const [measured, setMeasured] = useState(height - top - bottom);
  const wide = width - left - right >= 740 && height > 520 && fontScale <= 1.35;
  const compact = Math.min(measured, height - top - bottom) < 340;
  const hasDraft = !!prompt.trim() || order.some(id => !!project[id].input.trim());
  const close = (action: Leave) => action === "connect" ? onConnect() : onExit();
  function leave(action: Leave) {
    Keyboard.dismiss();
    if (hasDraft) setLeaving(action);
    else close(action);
  }
  const page = useCallback((next: ProjectView) => {
    Keyboard.dismiss();
    setPage(next);
    if (next === "chat") setSelected(null);
  }, []);
  function select(id: ThreadId | null) {
    Keyboard.dismiss();
    setSheet(null);
    setPage("sessions");
    setSelected(id);
  }
  function update(id: ThreadId, fields: Partial<Thread>) {
    setProject(previous => {
      const current = previous[id];
      if (fields.run && (current.input !== fields.run.input || current.scenario !== fields.run.scenario
        || current.patched !== fields.run.patched)) return previous;
      return { ...previous, [id]: { ...current, ...fields } };
    });
  }
  const up = useCallback(() => {
    setSheet(previous => previous?.file ? { file: null } : null);
  }, []);

  useEffect(() => {
    if (Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (leaving) setLeaving(null);
      else if (sheet) up();
      else if (selected) setSelected(null);
      else if (view === "chat") page("sessions");
      else if (hasDraft) setLeaving("exit");
      else onExit();
      return true;
    });
    return () => sub.remove();
  }, [leaving, sheet, up, selected, view, page, hasDraft, onExit]);

  if (leaving) return (
    <ScrollView style={s.root} contentContainerStyle={[s.confirm, {
      paddingTop: top + 20, paddingBottom: bottom + 16, paddingLeft: left + 24, paddingRight: right + 24,
    }]}>
      <Text accessibilityRole="header" style={s.title}>Clear your example inputs?</Text>
      <Text style={s.copy}>Your test values, drafts and changes will disappear when you leave this project.</Text>
      <Action label="Keep exploring" primary onPress={() => setLeaving(null)} />
      <Action label={leaving === "connect" ? "Discard and connect" : "Discard and exit"} onPress={() => close(leaving)} />
    </ScrollView>
  );

  return (
    <KeyboardAvoidingView style={[s.root, { paddingTop: top, paddingLeft: left, paddingRight: right }]}
      behavior={Platform.OS === "ios" && (!!selected || view === "chat") ? "padding" : undefined}>
      <View style={[s.fill, { paddingBottom: bottom + 6 }]}
        onLayout={e => setMeasured(Math.round(e.nativeEvent.layout.height))}>
        <View style={s.bar}>
          <Pressable accessibilityRole="button" accessibilityLabel="Exit practice" style={s.link} onPress={() => leave("exit")}>
            <Text style={s.nav}>Exit</Text>
          </Pressable>
          <Text style={s.mode}>Offline demo</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Connect to a workspace" style={s.link} onPress={() => leave("connect")}>
            <Text style={s.nav}>Connect</Text>
          </Pressable>
        </View>
        <View style={s.columns}>
          {(!selected || (wide && !sheet)) && (
            <View style={selected ? s.rail : s.fill}>
              <ContentPane>
                <PracticeProject view={view} setView={page} selected={selected} open={select}
                  prompt={prompt} setPrompt={setPrompt} search={search} setSearch={setSearch} compact={compact} />
              </ContentPane>
            </View>
          )}
          {selected && (
            <ThreadScreen key={selected} id={selected} thread={project[selected]} sheet={sheet}
              update={fields => update(selected, fields)} back={() => select(null)} up={up}
              show={file => { Keyboard.dismiss(); setSheet({ file }); }} />
          )}
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

function ThreadScreen({ id, thread, update, back, sheet, show, up }: {
  id: ThreadId;
  thread: Thread;
  update: (fields: Partial<Thread>) => void;
  back: () => void;
  sheet: Files | null;
  show: (file: ChangedFile | null) => void;
  up: () => void;
}) {
  const c = useColors();
  const s = useStyles();
  const info = sessions[id];
  const { patched } = thread;
  const turns = useMemo(() => practiceTurns(id, patched), [id, patched]);
  const files = useMemo(() => practiceFiles(id, patched), [id, patched]);
  const changed = files.length;
  if (sheet) return (
    <PracticeFiles branch={info.branch} files={files} file={sheet.file} onBack={up} onFile={show} />
  );
  return (
    <View style={s.fill}>
      <View style={s.header}>
        <LiquidView accessibilityLabel="All sessions" borderRadius={22} onPress={back} innerStyle={s.icon}>
          <View style={s.flip}><Icon name="chevronRight" size={22} /></View>
        </LiquidView>
        <View style={s.caption}>
          <Text accessibilityRole="header" numberOfLines={1} style={s.subject}>{info.title}</Text>
          <Text numberOfLines={1} ellipsizeMode="middle" style={s.subtitle}>{practiceProject} · {info.branch}</Text>
        </View>
        <View>
          <LiquidView accessibilityLabel={`Changes, ${changed} ${changed === 1 ? "file" : "files"}`}
            innerStyle={s.icon} onPress={() => show(null)} borderRadius={22}>
            <Svg width={24} height={24} viewBox="0 0 24 24">
              <Path d="M3 7h8M7 3v8M5 21 19 3M15 17h6" stroke={c.content} strokeWidth={1.8} strokeLinecap="round" />
            </Svg>
          </LiquidView>
          <View style={s.badge} pointerEvents="none"><Text style={s.count}>{changed}</Text></View>
        </View>
      </View>
      <ScrollView style={s.fill} contentContainerStyle={s.thread} keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled">
        <Text style={s.explanation}>{info.ticket} · Scripted conversation</Text>
        {turns.map(turn => <TranscriptTurn key={turn.id} turn={turn} onError={() => {}} />)}
        <View style={s.run}>
          <Reproduction key={String(patched)} id={id} thread={thread} update={update} />
          <Action label={patched ? "Undo patch" : info.act}
            onPress={() => { Keyboard.dismiss(); update({ patched: !patched, run: null }); }} />
        </View>
      </ScrollView>
    </View>
  );
}

const useStyles = themedStyles(c => ({
  root: { flex: 1, backgroundColor: c.background },
  fill: { flex: 1, minWidth: 0, minHeight: 0 },
  bar: { flexDirection: "row", alignItems: "center", minHeight: 44, paddingHorizontal: 6 },
  link: { minHeight: 44, minWidth: 60, paddingHorizontal: 10, justifyContent: "center" },
  mode: { flex: 1, textAlign: "center", fontWeight: "500", fontSize: 14, color: c.muted },
  nav: { fontSize: 16, fontWeight: "500", color: c.accent },
  columns: { flex: 1, minHeight: 0, flexDirection: "row" },
  rail: { width: "37%", minWidth: 310, maxWidth: 392, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: c.stroke },
  header: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 5 },
  caption: { flex: 1, gap: 2 },
  subject: { fontSize: 16, lineHeight: 20, fontWeight: "600", color: c.content, letterSpacing: -0.3 },
  subtitle: { fontSize: 13, color: c.muted },
  icon: { height: 44, width: 44, justifyContent: "center", alignItems: "center" },
  flip: { transform: [{ rotate: "180deg" }] },
  badge: { position: "absolute", right: -2, top: -2, minWidth: 18, minHeight: 18, paddingHorizontal: 4, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: c.deletions },
  count: { color: c.inverse, fontWeight: "600", fontSize: 12 },
  thread: { paddingTop: 12, paddingBottom: 18, gap: 16, width: "100%", maxWidth: 820, alignSelf: "center" },
  explanation: { textAlign: "center", color: c.muted, fontSize: 13 },
  run: { paddingHorizontal: 20, gap: 12 },
  confirm: { flexGrow: 1, justifyContent: "center", alignSelf: "center", width: "100%", maxWidth: 510, gap: 15 },
  title: { color: c.content, fontWeight: "600", fontSize: 24, lineHeight: 30 },
  copy: { color: c.content, fontSize: 16, lineHeight: 23 },
}));
