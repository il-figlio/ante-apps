import { memoryWithinBudget, type AnteFile } from "./anteFiles";
import { memoryDate, memoryEntry, memoryLines, withoutLine } from "./anteMemory";

/** Each checkbox shows the exact sentence it adds to this agent's file. */
export const templates = {
  soul: [
    "Lead with the answer.",
    "Explain trade-offs before recommending a change.",
    "Report which checks passed and what remains untested.",
  ],
  memory: [
    "I prefer examples in TypeScript.",
    "I use macOS with zsh.",
    "I prefer dates in YYYY-MM-DD format.",
  ],
};

/** Only a unique, unedited template line can be removed with a checkbox. */
export function templateState(file: AnteFile, text: string, sentence: string) {
  const lines = text.split("\n");
  const matches = file === "soul"
    ? lines.filter((line) => line.trim().replace(/^[-*] +/, "") === sentence)
    : memoryLines(text)
        .filter((fact) => !fact.struck && fact.text === sentence)
        .map((fact) => lines[fact.index]);
  const line = matches[0];
  const original = file === "soul"
    ? line === `- ${sentence}`
    : line?.match(/^- \d{4}-\d{2}-\d{2} · (.*)$/)?.[1] === sentence;
  return {
    checked: matches.length > 0,
    removable: matches.length === 1 && original ? line : undefined,
  };
}

/** Recheck the exact line on every save retry. Keep surrounding Markdown byte for byte. */
export function toggleTemplate(file: AnteFile, sentence: string, remove?: string) {
  return (text: string): string => {
    const state = templateState(file, text, sentence);
    if (remove) {
      if (state.removable !== remove) return text;
      return withoutLine(text, text.split("\n").indexOf(remove));
    }
    if (state.checked) return text;
    const line = file === "soul" ? `- ${sentence}` : memoryEntry(sentence, memoryDate());
    const next = !text || text.endsWith("\n") ? `${text}${line}\n` : `${text}\n${line}`;
    if (file === "memory" && memoryWithinBudget(next).droppedLines)
      throw new Error("Memory is full. Make room before adding this preference.");
    return next;
  };
}
