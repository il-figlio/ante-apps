import { beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const loadToolDetail = vi.hoisted(() => vi.fn());
const loadWholeChat = vi.hoisted(() => vi.fn());
const chatToMarkdown = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./sessionStore", () => ({ loadToolDetail, loadWholeChat }));
vi.mock("../model/chatExport", () => ({ chatToMarkdown }));

import type { Session } from "../model/session";
import { exportChatAsMarkdown, stepDetailKey } from "./chatExportApi";

const session = {
  id: "s1",
  title: "Fix the menu",
  blocks: [
    { id: "u", role: "user", text: "Hi" },
    { id: "short", role: "tool", text: "", tool: { detail: "inline" } },
    { id: "long", role: "tool", text: "", tool: { detailOmitted: true } },
    { id: "gone", role: "tool", text: "", tool: { detailOmitted: true } },
    { id: "broken", role: "tool", text: "", tool: { detailOmitted: true } },
    {
      id: "agent",
      role: "tool",
      text: "",
      tool: {},
      agentRun: {
        name: "Review",
        steps: [
          { id: "1", kind: "tool", text: "Read", detailOmitted: true },
          { id: "2", kind: "message", text: "Done" },
        ],
      },
    },
  ],
} as unknown as Session;

beforeEach(() => {
  invoke.mockReset().mockResolvedValue({ path: "/tmp/a.md", bytes: 4 });
  loadWholeChat.mockReset().mockImplementation(async (chat: Session) => chat);
  chatToMarkdown.mockReset().mockReturnValue("text");
  loadToolDetail
    .mockReset()
    .mockImplementation(async (_: string, blockId: string, stepId?: string) => {
      if (blockId === "broken") throw new Error("database is locked");
      return blockId === "gone" ? null : `${blockId}:${stepId ?? ""}`;
    });
});

it("exports the conversation without reading any output", async () => {
  expect(await exportChatAsMarkdown(session, { toolOutput: false })).toEqual({
    path: "/tmp/a.md",
    bytes: 4,
  });
  expect(loadToolDetail).not.toHaveBeenCalled();
  expect(chatToMarkdown).toHaveBeenCalledWith(session, { toolOutput: false });
  expect(invoke).toHaveBeenCalledWith("chat_export_markdown", {
    suggestedName: "Fix the menu",
    markdown: "text",
  });
});

it("fetches the output that was left in storage, and only that", async () => {
  await exportChatAsMarkdown(session, { toolOutput: true });
  const { details, toolOutput } = chatToMarkdown.mock.calls[0][1];
  expect(toolOutput).toBe(true);
  expect(loadToolDetail).toHaveBeenCalledTimes(4);
  // Output that cannot be read leaves its row out of the map, not the chat unsaved.
  expect([...details]).toEqual([
    ["long", "long:"],
    [stepDetailKey("agent", "1"), "agent:1"],
  ]);
});

it("exports the whole chat, with the output of its older messages", async () => {
  const older = { id: "older", role: "tool", text: "", tool: { detailOmitted: true } };
  const whole = { ...session, blocks: [older, ...session.blocks] } as Session;
  loadWholeChat.mockResolvedValue(whole);
  await exportChatAsMarkdown(session, { toolOutput: true });
  const [exported, { details }] = chatToMarkdown.mock.calls[0];
  expect(exported).toBe(whole);
  expect(details.get("older")).toBe("older:");
});

it("says nothing was saved when the dialog is closed", async () => {
  invoke.mockResolvedValue(null);
  expect(await exportChatAsMarkdown(session, { toolOutput: false })).toBeNull();
});
