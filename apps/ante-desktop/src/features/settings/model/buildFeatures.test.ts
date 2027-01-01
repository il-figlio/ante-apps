import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** What Settings says in each build: with and without phone pairing, with and without dictation. */
beforeEach(() => void vi.resetModules());
afterEach(() => void vi.unstubAllEnvs());

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])("phone pairing %s, dictation %s: shown and found only where it is built in", async (phone, voice) => {
  vi.stubEnv("VITE_PHONE_PAIRING", phone ? "1" : "");
  const { setVoiceBuilt } = await import("../../voice/model/voiceBuilt");
  setVoiceBuilt(voice);
  const settings = await import("./settings");
  const sections = settings.settingsSectionsByGroup().flatMap((group) => group.sections);
  expect(sections.some((section) => section.id === "voice")).toBe(voice);
  expect(sections.some((section) => section.id === "connections")).toBe(phone);
  const found = (query: string) => settings.searchSettings(query, 50).map((result) => result.section);
  for (const word of ["voice", "dictation", "microphone", "whisper", "speech"]) expect(found(word).includes("voice"), word).toBe(voice);
  for (const word of ["phone pairing", "iphone", "pair"]) expect(found(word).includes("connections"), word).toBe(phone);
  // Nor does another section speak of them.
  const said = sections
    .filter((section) => section.id !== "voice" && section.id !== "connections")
    .map((section) => `${section.label} ${section.description} ${section.keywords}`)
    .join("\n");
  expect(said).not.toMatch(/dictat|microphone|\bvoice\b|pair(ing|ed)? .*phone|iphone/i);
});

it("until the build has said whether it has dictation, nothing about it is shown", async () => {
  const settings = await import("./settings");
  expect(settings.settingsSectionAvailable("voice")).toBe(false);
});
