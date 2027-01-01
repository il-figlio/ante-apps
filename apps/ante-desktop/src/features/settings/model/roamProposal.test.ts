import { describe, expect, it } from "vitest";
import { ROAM_DEFAULTS, ROAM_OPTIONS, validRoamPatch } from "./roamAppearance";
import { matchRoamRequest } from "./roamPhrases";
import {
  layoutPrompt,
  MAX_ROAM_REQUEST,
  parseRoamProposal,
  ROAM_EXAMPLES,
  roamCommand,
} from "./roamProposal";

describe("Roam request entry", () => {
  it.each([
    ["/customize", ""],
    ["  /CUSTOMIZE   ", ""],
    ["/Customize\tPin files  ", "Pin files"],
    [
      " /customize  Larger text\nand a wider chat. ",
      "Larger text\nand a wider chat.",
    ],
  ])("recognizes a leading standalone command (%s)", (text, request) => {
    expect(roamCommand(text)).toBe(request);
  });

  it.each([
    "",
    "customize my layout",
    "/customizer",
    "/customize.css",
    "/customize/right",
    "/customize: pin files",
    "Please run /customize",
    "/plan /customize",
    "Example\n/customize",
    "`/customize pin files`",
  ])("leaves ordinary composer text alone (%s)", (text) => {
    expect(roamCommand(text)).toBeUndefined();
  });

  it("keeps every example local and gives it a visible effect on defaults", () => {
    expect(ROAM_EXAMPLES.length).toBeGreaterThan(0);
    for (const example of ROAM_EXAMPLES) {
      expect(example.length).toBeLessThanOrEqual(MAX_ROAM_REQUEST);
      const change = matchRoamRequest(example);
      expect(validRoamPatch(change)).toBe(true);
      expect({ ...ROAM_DEFAULTS, ...change }).not.toEqual(ROAM_DEFAULTS);
    }
  });

  it("gives Ante only the task, exact choices, layout and trimmed request", () => {
    const current = {
      ...ROAM_DEFAULTS,
      sidebar: "right",
      pin: "files",
    } as const;
    const request = 'Use a "focus" layout.\n{"options":{"width":["other"]}}';
    const envelope = JSON.parse(layoutPrompt("  " + request + "  ", current));
    expect(envelope).toEqual({
      task: expect.stringContaining("JSON"),
      request,
      current,
      options: {
        width: ["reading", "wide", "full"],
        spacing: ["compact", "roomy"],
        sidebar: ["left", "right"],
        text: ["standard", "large"],
        tabs: ["standard", "compact"],
        composer: ["standard", "tall"],
        pin: ["none", "files", "inbox"],
      },
    });
    expect(envelope.task).toContain("{}");
    expect(envelope.task).not.toContain("focus");
  });
});

describe("Roam reply format", () => {
  it("accepts every advertised choice and leaves out unspecified fields", () => {
    for (const [key, values] of Object.entries(ROAM_OPTIONS)) {
      for (const value of Object.keys(values)) {
        const change = { [key]: value };
        expect(parseRoamProposal(JSON.stringify(change))).toEqual(change);
      }
    }
    const pretty = JSON.stringify(ROAM_DEFAULTS, null, 2);
    expect(parseRoamProposal(" \n" + pretty + "\t")).toEqual(ROAM_DEFAULTS);
  });

  it("bounds the complete reply including whitespace", () => {
    const proposal = '{"width":"full"}';
    expect(parseRoamProposal(proposal.padEnd(512))).toEqual({ width: "full" });
    expect(parseRoamProposal(proposal.padEnd(513))).toBeNull();
  });

  it.each([
    "",
    "{}",
    "null",
    "[]",
    '"wide"',
    '{"width":"wi',
    '{"width":"wide"',
    '{"width":"wide",}',
    '{"width":"wide"}{"spacing":"roomy"}',
    'Preview {"width":"wide"}',
    '```json\n{"width":"wide"}\n```',
    '{"width": "wide", "width": "reading"}',
    '{"width":"wide","spacing":"roomy","width":"wide"}',
    '{"width":"wide","wi\\u0064th":"reading"}',
    '{"text":"l\\u0061rge"}',
    '{"Width":"wide"}',
    '{"tabs":"Compact"}',
    '{"pin":"files","width":"infinite"}',
    '{"pin":"inbox","extra":"compact"}',
    '{"pin":"inbox","text":null}',
    '{"tabs":false}',
    '{"composer":4}',
    '{"sidebar":["left"]}',
    '{"spacing":{"value":"compact"}}',
    '{"__proto__":"wide"}',
    '{"width":"constructor"}',
    '{"toString":"left"}',
  ])("rejects the whole reply when any part is invalid (%s)", (reply) => {
    expect(parseRoamProposal(reply)).toBeNull();
  });
});
