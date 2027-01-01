import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";

import { CODE_FONT } from "@/features/changes/diffTheme";
import { Icon, type IconName } from "@/ui/Icon";
import { themedStyles, useColors } from "@/ui/theme";
import { sessions, type Thread, type ThreadId } from "./practice";
import { reproduce, trials } from "./reproduce";

type Props = {
  id: ThreadId;
  thread: Thread;
  update: (fields: Partial<Thread>) => void;
};

export function Action({ label, onPress, primary, icon }: {
  label: string; onPress: () => void; primary?: boolean; icon?: IconName;
}) {
  const s = useStyles();
  const c = useColors();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label}
      style={({ pressed }) => [s.action, primary && s.primary, pressed && s.pressed]} onPress={onPress}
    >
      {icon && <Icon name={icon} size={16} color={primary ? c.inverse : c.content} />}
      <Text style={[s.label, primary && s.primaryText]}>{label}</Text>
    </Pressable>
  );
}

export function Reproduction({ id, thread, update }: Props) {
  const s = useStyles();
  const colors = useColors();
  const { sample, label, scenarios } = trials[id];
  const { scenario, input, run, patched } = thread;
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);
  const [failure, setFailure] = useState(false);
  const [busy, setBusy] = useState(false);
  function change(fields: Partial<Thread>) {
    version.current++;
    setFailure(false);
    setBusy(false);
    update({ ...fields, run: null });
  }
  async function start() {
    const stamp = ++version.current;
    setFailure(false);
    setBusy(true);
    try {
      const result = await reproduce(id, patched, scenario, input);
      if (version.current === stamp) update({ run: { input, scenario, patched, result } });
    } catch {
      if (version.current === stamp) setFailure(true);
    } finally {
      if (version.current === stamp) setBusy(false);
    }
  }
  const result = run && run.patched === patched && run.input === input && run.scenario === scenario
    ? run.result : null;
  return (
    <View style={s.section}>
      <Text style={s.head}>{sessions[id].watch}</Text>
      <View style={s.choices}>
        {scenarios.map((name, index) => (
          <Pressable key={name} accessibilityRole="button" accessibilityState={{ selected: index === scenario }}
            accessibilityLabel={name} onPress={() => change({ scenario: index })}
            style={[s.choice, index === scenario && s.selection]}
          >
            <Text style={[s.option, index === scenario && s.selectedText]}>{name}</Text>
          </Pressable>
        ))}
      </View>
      <View style={{ gap: 6 }}>
          <Text style={s.caption}>{label}</Text>
          <TextInput accessibilityLabel={label} style={s.input} placeholder={sample}
            value={input} onChangeText={text => change({ input: text.replace(/[\r\n\u2028\u2029]/g, " ") })}
            autoCorrect={false} autoCapitalize="none" maxLength={160} placeholderTextColor={colors.muted}
            returnKeyType="go" onSubmitEditing={start}
          />
      </View>
      <Action label={patched ? "Run patched code" : "Run original code"} icon="terminal" primary onPress={start} />
      {busy && <Text style={s.muted}>Running locally…</Text>}
      {failure && <Text accessibilityRole="alert" style={s.fail}>The example couldn’t finish. Try again.</Text>}
      {result && <View style={s.paper} accessibilityLiveRegion="polite">
        <View style={s.row}>
          <Icon name={result.ok ? "checkCircle" : "info"} color={result.ok ? colors.additions : colors.deletions} />
          <Text style={[s.result, result.ok ? s.pass : s.fail]}>{result.heading}</Text>
        </View>
        <Text style={s.detail}>{result.detail}</Text>
        {result.trace.map((line, i) => <Text key={i} selectable style={s.code}>{line}</Text>)}
      </View>}
      <Text style={s.muted}>Runs the example on this device with simulated requests. {sessions[id].limit}</Text>
    </View>
  );
}

// Long source lines and generated URLs must wrap even when the token has no spaces.
const wrap = Platform.OS === "web" ? { overflowWrap: "anywhere" as const } : {};

const useStyles = themedStyles(c => ({
  section: { gap: 14 },
  head: { fontSize: 20, fontWeight: "600", color: c.content, letterSpacing: -0.5 },
  paper: { backgroundColor: c.listCard, borderRadius: 14, padding: 14, gap: 10 },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  caption: { fontSize: 15, color: c.content, fontWeight: "600", flexShrink: 1 },
  detail: { ...wrap, minWidth: 0, flexShrink: 1, fontSize: 15, lineHeight: 21, color: c.content },
  muted: { fontSize: 14, lineHeight: 20, color: c.muted, flexShrink: 1 },
  pass: { color: c.additions },
  fail: { color: c.deletions },
  result: { flexShrink: 1, fontWeight: "600", fontSize: 17 },
  code: { ...wrap, minWidth: 0, color: c.content, fontFamily: CODE_FONT, fontSize: 13, lineHeight: 19 },
  action: { minHeight: 44, paddingHorizontal: 15, paddingVertical: 10, flexDirection: "row", gap: 7, backgroundColor: c.surface, alignItems: "center", justifyContent: "center", borderRadius: 22 },
  primary: { backgroundColor: c.inverseSurface },
  label: { flexShrink: 1, textAlign: "center", fontWeight: "600", fontSize: 15, color: c.content },
  primaryText: { color: c.inverse },
  pressed: { opacity: 0.62 },
  choices: { flexDirection: "row", gap: 6, flexWrap: "wrap", alignItems: "center" },
  choice: { minHeight: 44, paddingVertical: 8, paddingHorizontal: 11, justifyContent: "center", backgroundColor: c.surface, borderRadius: 10, flexShrink: 1 },
  selection: { backgroundColor: c.inverseSurface },
  option: { color: c.content, fontSize: 14, fontWeight: "500" },
  selectedText: { color: c.inverse },
  input: { backgroundColor: c.sheet, padding: 12, borderRadius: 12, color: c.content, fontSize: 16, minHeight: 47 },
}));
