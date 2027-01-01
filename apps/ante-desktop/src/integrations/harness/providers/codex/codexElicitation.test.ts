import { describe, expect, it } from "vitest";
import { codexMcpConfirmation } from "./codexElicitation";

const confirmation = {
  mode: "form",
  serverName: "example",
  message: "Confirm access",
  requestedSchema: {
    type: "object",
    properties: {
      approved: { type: "boolean", title: "Read this source?", default: false },
    },
    required: ["approved"],
    additionalProperties: false,
  },
};

describe("Codex MCP confirmations", () => {
  it.each(["form", "openai/form", "openaiForm"])(
    "supports a Boolean confirmation in %s mode",
    (mode) => {
      expect(codexMcpConfirmation({ ...confirmation, mode })).toEqual({
        title: "example: Confirm access — Read this source?",
        content: { approved: true },
        request: { tool: "mcpElicitation", args: { ...confirmation, mode } },
      });
    },
  );

  it("needs the arguments of an MCP tool call to state it", () => {
    const ask = (_meta: Record<string, unknown>) =>
      codexMcpConfirmation({ ...confirmation, _meta })?.request;
    expect(ask({ codex_approval_kind: "mcp_tool_call" })).toBeUndefined();
    const meta = { codex_approval_kind: "mcp_tool_call", tool_params: { id: 5 } };
    expect(ask(meta)?.args._meta).toEqual(meta);
  });

  it("keeps empty confirmations compatible", () => {
    expect(
      codexMcpConfirmation({
        ...confirmation,
        requestedSchema: { type: "object", properties: {}, required: [] },
      })?.content,
    ).toEqual({});
  });

  it.each([
    { type: "object", properties: {}, required: ["missing"] },
    { type: "object", properties: {}, required: "approved" },
    { type: "object", properties: { approved: { type: "string" } } },
    {
      type: "object",
      properties: { approved: { type: "boolean", const: false } },
    },
    {
      type: "object",
      properties: { approved: { type: "boolean" }, name: { type: "string" } },
    },
    { ...confirmation.requestedSchema, allOf: [{ required: ["missing"] }] },
  ])(
    "does not invent answers for unsupported schemas: %j",
    (requestedSchema) => {
      expect(
        codexMcpConfirmation({ ...confirmation, requestedSchema }),
      ).toBeNull();
    },
  );

  it("does not treat browser authorization as a confirmation", () => {
    expect(codexMcpConfirmation({ ...confirmation, mode: "url" })).toBeNull();
  });
});
