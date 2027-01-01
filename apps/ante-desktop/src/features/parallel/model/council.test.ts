import { describe, expect, it } from "vitest";
import {
  councilMemberPrompt,
  councilNoteMarkdown,
  councilNoteTitle,
  councilSessionLink,
  councilSynthesisPrompt,
  parseCouncilSessionLink,
} from "./council";
import type { ParallelGroup } from "./parallelGroup";

const label = (t: { harness: string; model: string }) => `${t.harness}/${t.model}`;

function group(): ParallelGroup {
  return {
    version: 1,
    id: "g1",
    prompt: "Which cache should we use?\nmore detail",
    projectCwd: "/repo",
    harness: "claude",
    model: "opus",
    modelSettings: {},
    runtimeMode: "supervised",
    createdAt: new Date(2026, 10, 11, 9, 30).getTime(),
    status: "synthesized",
    kind: "council",
    council: {
      synthesizer: { harness: "claude", model: "opus", modelSettings: {} },
      worktrees: false,
      synthesis: { sessionId: "s-syn", state: "done", answer: "## Answer\nUse Redis." },
    },
    members: [
      { n: 1, sessionId: "s1", worktreePath: "/repo", branch: "", state: "done", answer: "Redis." },
      {
        n: 2,
        sessionId: "s2",
        worktreePath: "/repo",
        branch: "",
        state: "done",
        harness: "codex",
        model: "gpt-5",
        modelSettings: {},
        answer: "Memcached.",
      },
      {
        n: 3,
        sessionId: "s3",
        worktreePath: "/repo",
        branch: "",
        state: "failed",
        harness: "grok",
        model: "grok-4",
        error: "Not signed in",
      },
    ],
  };
}

describe("council", () => {
  it("frames the member prompt as read-only unless worktrees are on", () => {
    expect(councilMemberPrompt("Q", true)).toContain("read-only");
    expect(councilMemberPrompt("Q", true)).toContain("<request>\nQ\n</request>");
    expect(councilMemberPrompt("Q", false)).not.toContain("read-only");
  });

  it("gives the synthesizer every answer and reports failed members", () => {
    const prompt = councilSynthesisPrompt(group(), label);
    expect(prompt).toContain("3 members answered the same request independently; 2 answered and 1 did not");
    expect(prompt).toContain('<member n="1" label="Member 1 (claude/opus)">\nRedis.\n</member>');
    expect(prompt).toContain('<member n="2" label="Member 2 (codex/gpt-5)">\nMemcached.\n</member>');
    expect(prompt).toContain('<member n="3" label="Member 3 (grok/grok-4)" status="failed">\nNo answer: Not signed in');
    expect(prompt).toContain("## Agreement");
    expect(prompt).toContain("## Disagreement");
    expect(prompt).toContain("## Unique points");
    expect(prompt).toContain("<user_request>\nWhich cache should we use?\nmore detail\n</user_request>");
  });

  it("titles the note <date> <topic> so the file is <date>-<slug>.md", () => {
    expect(councilNoteTitle(group())).toBe("2026-11-11 Which cache should we use?");
  });

  it("writes the synthesis first, then every member answer or failure", () => {
    const note = councilNoteMarkdown(group(), label);
    expect(note.startsWith("# Council: Which cache should we use?\n")).toBe(true);
    expect(note).toContain("- Members: 3 (2 answered, 1 without an answer)");
    expect(note).toContain(
      "- Synthesizer: claude/opus ([synthesis transcript](ante://session/s-syn))",
    );
    expect(note).toContain("- Mode: read-only");
    const synthesis = note.indexOf("## Synthesis\n\n## Answer\nUse Redis.");
    const members = note.indexOf("## Member answers");
    expect(synthesis).toBeGreaterThan(0);
    expect(members).toBeGreaterThan(synthesis);
    expect(note).toContain(
      "### Member 1 (claude/opus)\n\n_[Transcript](ante://session/s1) · Done_\n\nRedis.",
    );
    expect(note).toContain("### Member 2 (codex/gpt-5)");
    expect(note).toContain(
      "### Member 3 (grok/grok-4)\n\n_[Transcript](ante://session/s3) · Failed_\n\n_No answer: Not signed in_",
    );
    // Transcripts are links, never bare ids.
    expect(note).not.toMatch(/Session s\d/);
  });

  it("records a skipped or failed synthesis in the note", () => {
    const skipped = group();
    skipped.council = { ...skipped.council!, synthesis: undefined, skipped: "No member returned an answer" };
    expect(councilNoteMarkdown(skipped, label)).toContain(
      "_Synthesis skipped: No member returned an answer_",
    );
    const failed = group();
    failed.council = {
      ...failed.council!,
      synthesis: { sessionId: "s-syn", state: "failed", error: "Rate limited" },
    };
    expect(councilNoteMarkdown(failed, label)).toContain("_Synthesis failed: Rate limited_");
  });
});

describe("council session links (I-1e)", () => {
  it("round-trips a session id and ignores other URLs", () => {
    expect(parseCouncilSessionLink(councilSessionLink("a b/c"))).toBe("a b/c");
    expect(parseCouncilSessionLink("https://example.com")).toBeNull();
    expect(parseCouncilSessionLink("ante://session/")).toBeNull();
    expect(parseCouncilSessionLink(undefined)).toBeNull();
  });
});
