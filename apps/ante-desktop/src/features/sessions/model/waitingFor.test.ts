import { describe, expect, it } from "vitest";
import { newSession, type Block, type Session } from "./session";
import { sessionWaitingFor, waitingForSessions, waitingLabel } from "./waitingFor";

function chat(patch: Partial<Session> = {}): Session {
  return { ...newSession("claude", "/repo"), ...patch };
}

function approval(args: Record<string, unknown>, tool = "Bash"): Block {
  return {
    id: "a1",
    role: "approval",
    text: `Run ${JSON.stringify(args)}`,
    approval: { requestId: 1, request: { tool, args } },
  };
}

function asking(prompt: string, title?: string): Session {
  return chat({
    pendingQuestion: {
      requestId: 2,
      title,
      questions: [{ id: "q", prompt, multiSelect: false, allowCustom: true, options: [] }],
    },
  });
}

const approvalText = (args: Record<string, unknown>, tool?: string) =>
  sessionWaitingFor(chat({ blocks: [approval(args, tool)] }))?.text;

describe("sessionWaitingFor", () => {
  it("tells a question from an approval, and neither from a chat that waits for nothing", () => {
    expect(sessionWaitingFor(asking("Which file?", "Pick"))).toEqual({
      kind: "question",
      text: "Which file?",
    });
    expect(sessionWaitingFor(chat({ blocks: [approval({ command: "npm test" })] }))).toEqual({
      kind: "approval",
      text: "Bash: npm",
    });
    expect(sessionWaitingFor(chat({ busy: true }))).toBeUndefined();
  });

  it("ignores a decided approval and a chat whose worktree is gone", () => {
    const block = approval({ command: "ls" });
    const decided = { ...block, approval: { ...block.approval!, decided: "allow" as const } };
    expect(sessionWaitingFor(chat({ blocks: [decided] }))).toBeUndefined();
    expect(sessionWaitingFor(chat({ blocks: [block], worktreeRemoved: true }))).toBeUndefined();
    expect(sessionWaitingFor({ ...asking("Which?"), worktreeRemoved: true })).toBeUndefined();
  });

  it("falls back to the question's title, then to no text", () => {
    expect(sessionWaitingFor(asking("  ", "Pick a file"))?.text).toBe("Pick a file");
    expect(sessionWaitingFor(asking("", " "))).toEqual({ kind: "question" });
  });

  it("never shows a command's arguments", () => {
    expect(approvalText({ command: "deploy --key s3cr3t" })).toBe("Bash: deploy");
    expect(approvalText({ command: "TOKEN=s3cr3t make x" })).toBe("Bash: make");
    // The words of a quoted value are not the program.
    expect(approvalText({ command: 'PASS="my s3cr3t phrase" make' })).toBe("Bash");
    expect(approvalText({ command: "A=1 PASS=$(echo s3cr3t phrase) make" })).toBe("Bash");
    expect(approvalText({ command: "PASS=my\u00a0s3cr3t make" })).toBe("Bash");
    expect(approvalText({ command: '"/opt/s3cr3t dir/tool" x' })).toBe("Bash");
    expect(approvalText({ command: "A=1 npm test" })).toBe("Bash: npm");
    expect(approvalText({ file_path: "/repo/src/main.ts", content: "s3cr3t" }, "Write")).toBe(
      "Write: main.ts",
    );
  });

  it("redacts secrets in a question, also next to a hidden character", () => {
    const token = `ghp_${"a1B2".repeat(8)}`;
    for (const prompt of [`Use ${token}?`, `Use \u200b${token}?`, `Use password: hunter2 here?`]) {
      const text = sessionWaitingFor(asking(prompt))!.text!;
      expect(text).toContain("redacted");
      expect(text).not.toMatch(/ghp_|a1B2|hunter2/);
    }
    // Not even the start of one that runs past the cut.
    expect(sessionWaitingFor(asking(`${"x".repeat(100)} ${token}`))!.text).not.toContain("ghp_");
  });

  it("writes out hidden and reordering characters", () => {
    expect(sessionWaitingFor(asking("Delete \u202egpj.exe\u200b now\ufeff?"))?.text).toBe(
      "Delete \\u202egpj.exe\\u200b now\\ufeff?",
    );
  });

  it("puts the question on one line of at most 120 characters, never half an emoji", () => {
    expect(sessionWaitingFor(asking(" Which\n\n  one\t? "))?.text).toBe("Which one ?");
    const text = sessionWaitingFor(asking(`${"x".repeat(118)}😀 and more`))!.text!;
    expect(text).toBe(`${"x".repeat(118)}…`);
  });

  it("returns the same value while the request is the same", () => {
    const session = chat({ blocks: [approval({ command: "ls" })] });
    expect(sessionWaitingFor({ ...session, busy: true })).toBe(sessionWaitingFor(session));
    const question = asking("Which?");
    expect(sessionWaitingFor({ ...question, busy: true })).toBe(sessionWaitingFor(question));
  });
});

describe("waitingForSessions", () => {
  it("marks the lead of a waiting worker without its text", () => {
    const worker = { ...asking("Which?"), id: "w", orchestrationLeadId: "lead" };
    const lead = chat({ id: "lead", busy: true });
    expect([...waitingForSessions([worker, lead, chat({ id: "idle" })])]).toEqual([
      ["w", { kind: "question", text: "Which?" }],
      ["lead", { kind: "input" }],
    ]);
  });

  it("keeps the lead's own request, whichever comes first", () => {
    const worker = { ...asking("Which?"), id: "w", orchestrationLeadId: "lead" };
    const lead = chat({ id: "lead", blocks: [approval({ command: "ls" })] });
    for (const sessions of [[worker, lead], [lead, worker]])
      expect(waitingForSessions(sessions).get("lead")?.kind).toBe("approval");
  });
});

describe("waitingLabel", () => {
  it("names what is needed", () => {
    expect(waitingLabel({ kind: "question" })).toBe("Question");
    expect(waitingLabel({ kind: "approval" })).toBe("Approval");
    expect(waitingLabel({ kind: "input" })).toBe("Needs input");
    expect(waitingLabel()).toBe("Needs input");
  });
});
