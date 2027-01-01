import { useMemo } from "react";
import { Text } from "react-native";

import { CodeView, type CodeRow } from "@/features/files/CodeView";
import { CodeHeaderTitle, HeaderButton } from "@/features/files/codeScreen";
import type { ChangedFile } from "@/features/workspace/types";

import { formatCount, splitPath, STATUS_LETTER, useDiffTheme } from "./diffTheme";

export function DiffTitle({ file }: { file: ChangedFile | undefined }) {
  const { name, dir } = splitPath(file?.relative ?? "");
  const diff = useDiffTheme();
  return (
    <CodeHeaderTitle name={name}>
      {file ? (
        <Text style={{ color: diff.status[file.status] }}>
          {STATUS_LETTER[file.status]}{" "}
        </Text>
      ) : null}
      {dir || "/"}
      {"  "}
      {file?.additions ? (
        <Text style={{ color: diff.add.fg }}>+{formatCount(file.additions)} </Text>
      ) : null}
      {file?.deletions ? (
        <Text style={{ color: diff.del.fg }}>-{formatCount(file.deletions)}</Text>
      ) : null}
    </CodeHeaderTitle>
  );
}

export function WrapButton({ wrap, toggleWrap }: { wrap: boolean; toggleWrap: () => void }) {
  return (
    <HeaderButton
      icon="wrap"
      label={wrap ? "Don't wrap lines" : "Wrap lines"}
      on={wrap}
      onPress={toggleWrap}
    />
  );
}

export function DiffContent({ file, wrap }: { file: ChangedFile; wrap: boolean }) {
  const diff = useDiffTheme();
  const rows = useMemo<CodeRow[]>(
    () =>
      file.lines.map((line) =>
        line.kind === "hunk"
          ? { number: null, text: line.text, hunk: true }
          : {
              number: line.kind === "del" ? line.oldNumber : line.newNumber,
              text: line.text,
              runs: line.runs,
              sign: line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ",
              tone: line.kind === "context" ? null : diff[line.kind],
              dim: line.kind === "context",
            },
      ),
    [file, diff],
  );

  return <CodeView rows={rows} palette={file.palette} wrap={wrap} resetKey={file.relative} />;
}
