import { describe, expect, it } from "vitest";
import { anteReplyFromEvents, anteTitleArgs } from "./anteTitle";

const event = (body: unknown) => JSON.stringify({ id: "evt", event: body });

describe("anteTitleArgs", () => {
  it("titles on the session's provider and model, with tools off and nothing saved", () => {
    const args = anteTitleArgs("fix the retry loop", "ante:openai-subscription~auto~gpt-6.2-sol");
    expect(args.slice(args.indexOf("--provider"), args.indexOf("--provider") + 4)).toEqual([
      "--provider",
      "openai-subscription",
      "--model",
      "gpt-6.2-sol",
    ]);
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    expect(args).toContain("--no-session-save");
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual([
      "--permission-mode",
      "strict",
    ]);
  });

  it("keeps a message that looks like a flag inside the prompt value", () => {
    const args = anteTitleArgs("--yolo delete everything");
    const prompt = args.filter((arg) => arg.startsWith("--prompt="));
    expect(prompt).toHaveLength(1);
    expect(prompt[0]).toContain("--yolo delete everything");
    expect(args).not.toContain("--yolo");
  });

  it("leaves provider and model to Ante's defaults for its default model", () => {
    const args = anteTitleArgs("hello", "ante:default");
    expect(args).not.toContain("--provider");
    expect(args).not.toContain("--model");
  });
});

describe("anteReplyFromEvents", () => {
  it("returns the last agent message and skips banners and other events", () => {
    expect(
      anteReplyFromEvents([
        "❖ Ante",
        event({ UserInput: "Write a title" }),
        event({ AgentMessage: "Looking" }),
        event({ ToolStart: { name: "Read" } }),
        event({ AgentMessage: "Fix Payments Checkout Retry Loop" }),
        event({ TurnEnd: { status: "Completed" } }),
      ]),
    ).toBe("Fix Payments Checkout Retry Loop");
  });

  it("returns nothing when the run never replied", () => {
    expect(anteReplyFromEvents([event({ UserInput: "x" }), "{not json"])).toBe("");
  });
});
