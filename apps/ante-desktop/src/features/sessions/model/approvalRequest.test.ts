import { expect, it } from "vitest";
import { approvalFitsCard, approvalRequestText } from "./approvalRequest";

it("states a shell call as its whole command", () => {
  expect(approvalRequestText({ tool: "Bash", args: { command: "ls\nrm -rf src" } })).toBe("ls\nrm -rf src");
});

it("states every argument, including ones a title never shows", () => {
  const text = approvalRequestText({
    tool: "Bash",
    args: { command: "ls", run_in_background: true, dangerouslyDisableSandbox: true, note: undefined },
  });
  expect(text).toBe("command: ls\nrun_in_background: true\ndangerouslyDisableSandbox: true");
});

it("keeps a line break in a value from looking like another argument", () => {
  expect(approvalRequestText({ tool: "deploy", args: { note: "x\ndry_run: true", target: "prod" } })).toBe(
    "note: x\n  dry_run: true\ntarget: prod",
  );
});

it("writes out characters that hide or reorder text", () => {
  const text = approvalRequestText({ tool: "Bash", args: { command: "ls \u202Etxt.sh\u200B\r rm" } });
  expect(text).toBe("ls \\u202etxt.sh\\u200b\\u000d rm");
});

it("fits a card only when the whole call does", () => {
  expect(approvalFitsCard({ tool: "Bash", args: { command: "npm test" } })).toBe(true);
  expect(approvalFitsCard({ tool: "Bash", args: { command: "a\n".repeat(9) } })).toBe(false);
  const confirmation = {
    mode: "form",
    message: "Confirm access",
    requestedSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] },
  };
  expect(approvalFitsCard({ tool: "mcpElicitation", args: confirmation })).toBe(true);
  expect(approvalFitsCard({ tool: "Write", args: { content: "x".repeat(500) } })).toBe(false);
  expect(approvalFitsCard({ tool: " ", args: { command: "ls" } })).toBe(false);
  expect(approvalFitsCard(undefined)).toBe(false);
});
