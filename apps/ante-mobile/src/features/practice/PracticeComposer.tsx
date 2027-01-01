import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";

import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors, useScheme } from "@/ui/theme";
import {
  BOTTOM_ROW, BUTTON, COLLAPSED, EDGE, INPUT_MAX, INPUT_MIN, INPUT_MIN_COMPACT,
  MARGIN_COLLAPSED, MARGIN_EXPANDED, RADIUS, composerLineHeight, composerStyles,
} from "../sessions/ComposerStyles";

const LIMIT = 300;
const useStyles = themedStyles(composerStyles);

type Props = {
  value: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
  branch: string;
};

/** The example owns its text. Keep one input mounted as the pill opens into a card. */
export function PracticeComposer({ value, onChange, onSubmit, branch }: Props) {
  const styles = useStyles();
  const colors = useColors();
  const scheme = useScheme();
  const { height, fontScale } = useWindowDimensions();
  const [focused, setFocused] = useState(false);
  const [fieldWidth, setFieldWidth] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const expanded = focused || value.length > 0;
  const compact = height < 500 || fontScale > 1.35;
  const disabled = !value.trim() || value.length > LIMIT;
  const submit = () => { if (!disabled) onSubmit(); };
  const oneLine = composerLineHeight(fontScale);
  const fieldHeight = expanded
    ? Math.max(oneLine, compact ? INPUT_MIN_COMPACT : INPUT_MIN, Math.min(contentHeight, compact ? 80 : INPUT_MAX))
    : oneLine;
  const footer = expanded && !compact;

  return (
    <View style={{
      minHeight: COLLAPSED, marginHorizontal: expanded ? MARGIN_EXPANDED : MARGIN_COLLAPSED,
      paddingTop: expanded ? 12 : EDGE - 1, paddingBottom: footer ? 0 : EDGE - 1,
    }}>
      <LiquidView fill row={false} borderRadius={RADIUS} style={StyleSheet.absoluteFill}>
        <View />
      </LiquidView>
      {expanded && (
        <Text numberOfLines={1} style={[styles.context, { marginHorizontal: 18, marginBottom: 4 }]}>
          Relay <Text style={styles.branch}>{branch}</Text>
        </Text>
      )}
      <View style={{ height: fieldHeight, marginLeft: 18, marginRight: footer ? 18 : EDGE + BUTTON + 8 }}>
        <TextInput
          accessibilityLabel="Find an example"
          accessibilityHint="Search the offline examples on this device."
          placeholder={fieldWidth && fieldWidth < 148 * fontScale ? "Find…" : "Find an example…"}
          placeholderTextColor={colors.muted}
          value={value}
          maxLength={LIMIT}
          onChangeText={text => onChange(text.slice(0, LIMIT).replace(/[\uD800-\uDBFF]$/u, ""))}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onLayout={event => setFieldWidth(event.nativeEvent.layout.width)}
          onContentSizeChange={event => setContentHeight(Math.ceil(event.nativeEvent.contentSize.height))}
          multiline
          returnKeyType="search"
          submitBehavior="blurAndSubmit"
          blurOnSubmit
          onSubmitEditing={submit}
          keyboardAppearance={scheme}
          cursorColor={colors.accent}
          selectionColor={colors.accent}
          style={styles.input}
        />
      </View>
      {footer && (
        <View style={{ minHeight: BOTTOM_ROW, justifyContent: "center", marginLeft: 18, marginRight: EDGE + BUTTON + 8 }}>
          <Text style={styles.branch}>Offline · {value.length}/{LIMIT}</Text>
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Find example"
        accessibilityState={{ disabled }}
        disabled={disabled}
        hitSlop={4}
        onPress={submit}
        style={({ pressed }) => [
          styles.round, styles.roundPrimary, { position: "absolute", bottom: EDGE, right: EDGE },
          pressed && styles.pressed, disabled && styles.disabled,
        ]}
      >
        <Icon name="send" size={18} color={colors.inverse} />
      </Pressable>
    </View>
  );
}
