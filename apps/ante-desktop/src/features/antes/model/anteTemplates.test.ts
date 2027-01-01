import { expect, it } from "vitest";
import { defaultSoul, MEMORY_MAX_BYTES, MEMORY_MAX_LINES } from "./anteFiles";
import { memoryEntry } from "./anteMemory";
import { templateState, templates, toggleTemplate } from "./anteTemplates";

it.each(["soul", "memory"] as const)("round trips %s notes exactly, including whitespace", (file) => {
  for (const original of ["", "First\nLater", "One  \n\n", "Intro\r\n\r\n", defaultSoul()]) {
    for (const sentence of templates[file]) {
      const add = toggleTemplate(file, sentence);
      const next = add(original);
      expect(next.startsWith(original)).toBe(true);
      expect(add(next)).toBe(next);
      const { checked, removable } = templateState(file, next, sentence);
      expect(checked).toBe(true);
      expect(removable).toBeDefined();
      expect(toggleTemplate(file, sentence, removable)(next)).toBe(original);
    }
  }
});

it.each(["soul", "memory"] as const)("never removes edited, duplicated or reworded %s lines", (file) => {
  const [sentence, other] = templates[file];
  const one = toggleTemplate(file, sentence)("Original\n");
  const line = templateState(file, one, sentence).removable!;
  const two = toggleTemplate(file, other)(one);
  const remove = toggleTemplate(file, sentence, line);
  expect(remove(two)).toBe(toggleTemplate(file, other)("Original\n"));
  for (const changed of [one + line, one.replace(sentence, "User edit"), `* ${sentence}\n`, one.replace(line, line + "  ")]) {
    expect(templateState(file, changed, sentence).removable).toBeUndefined();
    expect(remove(changed)).toBe(changed);
  }
});

it("keeps undated notes, redated entries, expiring facts and historical entries", () => {
  const [sentence] = templates.memory;
  const prior = memoryEntry(sentence, "2026-01-01");
  const remove = toggleTemplate("memory", sentence, prior);
  for (const text of [sentence, memoryEntry(sentence, "2026-01-02"), prior + " · until 2026-06-01"]) {
    expect(remove(text)).toBe(text);
    expect(toggleTemplate("memory", sentence)(text)).toBe(text);
  }
  const historical = `- ~~2026-01-01 · ${sentence}~~ · superseded 2026-02-01\n`;
  expect(templateState("memory", historical, sentence).checked).toBe(false);
  expect(toggleTemplate("memory", sentence)(historical).startsWith(historical)).toBe(true);
});

it("does not push existing memory out of the turn to fit a preference", () => {
  const add = toggleTemplate("memory", templates.memory[0]);
  expect(() => add("Note\n".repeat(MEMORY_MAX_LINES))).toThrow("Memory is full");
  expect(() => add("x".repeat(MEMORY_MAX_BYTES - 1))).toThrow("Memory is full");
});
