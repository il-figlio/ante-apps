import { describe, expect, it } from "vitest";
import { matchRoamRequest } from "./roamPhrases";

describe("local Roam requests", () => {
  it.each([
    [
      "Put the sidebar on the right and give the conversation more space.",
      { sidebar: "right", width: "wide" },
    ],
    ["Reading layout", { width: "reading", text: "large", spacing: "roomy" }],
    [
      "Use a writing layout",
      { width: "reading", spacing: "roomy", composer: "tall" },
    ],
    ["Use code review mode", { width: "wide", tabs: "compact", pin: "files" }],
    ["Wider chats and larger text", { width: "wide", text: "large" }],
    [
      "Move the sidebar left, tighten spacing and shrink the tabs",
      { sidebar: "left", spacing: "compact", tabs: "compact" },
    ],
    ["Make my chat easier to read", { text: "large", spacing: "roomy" }],
    ["Pin files", { pin: "files" }],
    ["Taller composer", { composer: "tall" }],
    [
      "I'd like a taller chat input and bigger fonts please.",
      { composer: "tall", text: "large" },
    ],
    [
      "Can you please move my side bar to the right, and then pin the inbox?",
      { sidebar: "right", pin: "inbox" },
    ],
    [
      "Make the text box taller & pin the file browser to the sidebar",
      { composer: "tall", pin: "files" },
    ],
    [
      "Use a full-width conversation, more room between messages",
      { width: "full", spacing: "roomy" },
    ],
    [
      "Narrow the thread; reset the composer",
      { width: "reading", composer: "standard" },
    ],
    [
      "Set tabs to compact, then set text to normal",
      { tabs: "compact", text: "standard" },
    ],
    [
      "Set chat width to full and remove the pinned shortcut",
      { width: "full", pin: "none" },
    ],
    ["  WIDEN   the chat\n and make the CHAT wider!  ", { width: "wide" }],
  ] as const)("matches all parts of %s", (request, expected) => {
    expect(matchRoamRequest(request)).toEqual(expected);
  });

  it.each([
    "",
    "    ",
    "wider",
    "wider sidebar",
    "make the input wider",
    "put the sidebar on the right or left",
    "move the sidebar left and put the sidebar on the right",
    "tighten spacing and make my chat easier to read",
    "pin files and pin the inbox",
    "pin a file",
    "do not pin files",
    "don't move the sidebar to the right",
    "widen the chat without changing spacing",
    "wider chats, but not the text",
    "add buttons and tighter spacing",
    "taller composer and hide approvals",
    "pin files,",
    "move sidebar right and",
    "add larger text in the code editor",
    "const request = 'wider chats'",
    "make .composer {height:500px}",
    "show me an example of compact tabs",
    "large text".padEnd(401),
  ])("declines ambiguous, conflicting or partial requests (%s)", (request) => {
    expect(matchRoamRequest(request)).toBeNull();
  });
});

describe("requests relative to the saved layout", () => {
  it.each([
    ["Wider chat", "reading", "wide"],
    ["Widen the chat", "wide", "full"],
    ["Give the conversation more room", "full", "full"],
    ["Make the chat wider", "full", "full"],
    ["Make the chat wide", "full", "wide"],
    ["A narrower chat", "full", "wide"],
    ["Narrow the chat", "wide", "reading"],
    ["Narrow the chat", "reading", "reading"],
  ] as const)("%s from %s gives %s", (instruction, width, expected) => {
    expect(matchRoamRequest(instruction, { width, pin: "none" })).toEqual({
      width: expected,
    });
  });
  it.each([
    ["Unpin files", "inbox", "inbox"],
    ["Unpin inbox", "files", "files"],
    ["Unpin files", "files", "none"],
    ["Unpin inbox", "inbox", "none"],
  ] as const)(
    "%s affects only the named shortcut when %s is pinned",
    (instruction, pin, expected) => {
      expect(matchRoamRequest(instruction, { width: "reading", pin })).toEqual({
        pin: expected,
      });
    },
  );
});
