import { expect, it } from "vitest";
import type { Block } from "../../sessions/model/session";
import {
  resolveAnteActivity,
  type AnteActivitySelection,
} from "./anteActivity";

const blocks: Block[] = [
  { id: "user", role: "user", text: "Inspect" },
  {
    id: "call",
    role: "tool",
    text: "Inspect file",
    tool: { status: "in_progress" },
  },
];
const selection: AnteActivitySelection = {
  sessionId: "ante",
  turnId: "user",
  blocks,
};

it("follows the selected live turn, including new steps and settled tool state", () => {
  const updated: Block[] = [
    blocks[0],
    { ...blocks[1], tool: { status: "completed" } },
    { id: "reply", role: "assistant", text: "Done" },
  ];
  expect(
    resolveAnteActivity(selection, { id: "ante", blocks: updated, busy: true }),
  ).toEqual({
    turnId: "user",
    blocks: updated,
    live: true,
  });
  expect(
    resolveAnteActivity(selection, { id: "ante", blocks: updated, busy: false })
      ?.live,
  ).toBe(false);
  expect(
    resolveAnteActivity(selection, {
      id: "ante",
      blocks: [
        ...updated,
        { id: "next", role: "user", text: "Another request" },
      ],
      busy: true,
    })?.live,
  ).toBe(false);
});

it("retains an archived turn without borrowing another turn or Ante's activity", () => {
  expect(
    resolveAnteActivity(selection, {
      id: "ante",
      blocks: [{ id: "new", role: "user", text: "Latest" }],
      busy: true,
    }),
  ).toEqual({
    turnId: "user",
    blocks,
    live: false,
  });
  expect(
    resolveAnteActivity(selection, { id: "another-ante", blocks }),
  ).toBeNull();
  expect(resolveAnteActivity(selection, undefined)).toBeNull();
  expect(resolveAnteActivity(null, { id: "ante", blocks })).toBeNull();
});

it("keeps completion activity separate from the previous reply before any output arrives", () => {
  const notification: Block = {
    id: "notification",
    role: "user",
    text: "Hidden completion prompt",
    internal: true,
    startedAt: 2_000,
    anteSessionCompletion: {
      sessionId: "worker",
      title: "Review",
      status: "completed",
    },
  };
  const session = { id: "ante", blocks: [...blocks, notification], busy: true };
  expect(resolveAnteActivity(selection, session)?.live).toBe(false);
  const completionSelection = {
    sessionId: "ante",
    turnId: notification.id,
    blocks: [notification],
  };
  const step: Block = {
    id: "check-report",
    role: "tool",
    text: "Read the review session",
    tool: { status: "in_progress" },
  };
  const updated = { ...session, blocks: [...session.blocks, step] };
  expect(resolveAnteActivity(completionSelection, updated)).toEqual({
    turnId: notification.id,
    blocks: [notification, step],
    live: true,
  });
});
